const mongoose = require('mongoose');
const Course = require('../models/Course');
const { countCourseMediaRefs, collectLessonS3Keys } = require('../utils/courseMediaRefHelper');
const {
  MODULE_ACCESS_STATES,
  parseIstUnlockAt,
  formatIstIso,
  resolveEffectiveModuleAccess,
} = require('../utils/moduleAccessHelper');

const BULK_ACCESS_MODES = new Set(['all_unlocked', 'unlock_m1_only', 'scheduled_drip']);

async function findCourseByParam(id) {
  if (!id) return null;
  if (mongoose.Types.ObjectId.isValid(id)) {
    const byId = await Course.findById(id);
    if (byId) return byId;
  }
  return await Course.findOne({ courseId: id });
}

function cloneSubdocPlain(doc) {
  const obj = typeof doc?.toObject === 'function' ? doc.toObject() : { ...(doc || {}) };
  delete obj._id;
  delete obj.id;
  delete obj.createdAt;
  delete obj.updatedAt;
  return obj;
}

function cloneResourceInPlace(res) {
  return cloneSubdocPlain(res);
}

function cloneLessonInPlace(lesson) {
  const obj = cloneSubdocPlain(lesson);
  obj.videoParts = Array.isArray(lesson.videoParts) ? lesson.videoParts.map(cloneResourceInPlace) : [];
  obj.pdfNotes = Array.isArray(lesson.pdfNotes) ? lesson.pdfNotes.map(cloneResourceInPlace) : [];
  obj.assignments = Array.isArray(lesson.assignments) ? lesson.assignments.map(cloneResourceInPlace) : [];
  obj.attachments = Array.isArray(lesson.attachments) ? lesson.attachments.map(cloneResourceInPlace) : [];
  return obj;
}

// 1. GET /api/admin/courses/:sourceCourseId/batch-template
exports.getBatchTemplate = async (req, res) => {
  try {
    const source = await findCourseByParam(req.params.sourceCourseId);
    if (!source) {
      return res.status(404).json({ success: false, message: 'Source course not found.' });
    }

    const modules = (source.modules || []).map((mod) => {
      const lessons = (mod.lessons || []).map((les) => {
        const hasMedia = collectLessonS3Keys(les).length > 0 || Boolean(les.videoUrl || les.fileUrl || les.documentUrl || les.pdfUrl);
        return {
          lessonId: String(les._id),
          title: les.lessonTitle || '',
          type: les.lessonType || 'Recorded Video',
          durationOrPages: les.durationOrPages || '',
          mediaRefBadge: hasMedia ? 'Reused media' : null,
        };
      });

      return {
        moduleId: String(mod._id),
        title: mod.moduleName || '',
        lessonCount: lessons.length,
        defaultAccessState: MODULE_ACCESS_STATES.has(mod.accessState) ? mod.accessState : 'unlocked',
        defaultUnlockAt: mod.unlockAt ? formatIstIso(mod.unlockAt) : null,
        lessons,
      };
    });

    const lessonCount = modules.reduce((acc, m) => acc + m.lessonCount, 0);

    return res.status(200).json({
      success: true,
      data: {
        sourceCourseId: String(source._id),
        customCourseId: source.courseId || null,
        title: source.courseTitle || '',
        instructor: source.instructor || '',
        category: source.category || 'Homeopathy',
        moduleCount: modules.length,
        lessonCount,
        defaultPrice: Number(source.price ?? 0),
        defaultDuration: source.duration || '',
        modules,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 2. POST /api/admin/courses/:sourceCourseId/clone & POST /api/admin/batches
exports.cloneCourseAsBatch = async (req, res) => {
  const sourceId = req.params.sourceCourseId || req.body?.sourceCourseId;
  if (!sourceId) {
    return res.status(400).json({ success: false, message: 'sourceCourseId is required.' });
  }

  let session = null;
  let usingTransaction = false;
  try {
    const source = await findCourseByParam(sourceId);
    if (!source) {
      return res.status(404).json({ success: false, message: 'Source course not found.' });
    }

    const body = req.body || {};
    const courseTitle = String(body.courseTitle ?? body.title ?? `${source.courseTitle} - Copy`).trim();
    if (!courseTitle) {
      return res.status(400).json({ success: false, message: 'courseTitle is required.' });
    }
    const batchTag = String(body.batchTag ?? '').trim();

    const parseOptionalDate = (value, fieldName) => {
      if (value === undefined || value === null || value === '') return null;
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        const err = new Error(`${fieldName} must be a valid date.`);
        err.statusCode = 400;
        throw err;
      }
      return date;
    };
    const batchStartDate = parseOptionalDate(body.batchStartDate, 'batchStartDate');
    const batchEndDate = parseOptionalDate(body.batchEndDate, 'batchEndDate');
    if (batchStartDate && batchEndDate && batchEndDate < batchStartDate) {
      return res.status(400).json({ success: false, message: 'batchEndDate must be on or after batchStartDate.' });
    }

    const price = body.price !== undefined ? Number(body.price) : Number(source.price ?? 0);
    if (!Number.isFinite(price) || price < 0) {
      return res.status(400).json({ success: false, message: 'price must be a non-negative number.' });
    }

    const duration = body.duration !== undefined ? String(body.duration).trim() : (source.duration || '');
    const isDraft = true;
    const bulkAccessMode = body.bulkAccessMode ? String(body.bulkAccessMode).trim() : 'all_unlocked';
    if (!BULK_ACCESS_MODES.has(bulkAccessMode)) {
      return res.status(400).json({
        success: false,
        message: `Invalid bulkAccessMode '${bulkAccessMode}'. Must be all_unlocked, unlock_m1_only, or scheduled_drip.`,
      });
    }

    // Build module override map keyed by source moduleId or index
    const overridesById = new Map();
    if (Array.isArray(body.modules)) {
      for (const ov of body.modules) {
        if (ov && ov.moduleId) {
          overridesById.set(String(ov.moduleId), ov);
        }
      }
    }

    const now = new Date();
    const clonedModules = [];
    const sourceModules = Array.isArray(source.modules) ? source.modules : [];

    for (let idx = 0; idx < sourceModules.length; idx++) {
      const srcMod = sourceModules[idx];
      const modIdStr = String(srcMod._id);
      const ov = overridesById.get(modIdStr) || (Array.isArray(body.modules) ? body.modules[idx] : null);

      let accessState;
      let unlockAt = null;

      if (ov && ov.accessState) {
        accessState = String(ov.accessState).trim();
        if (!MODULE_ACCESS_STATES.has(accessState)) {
          return res.status(400).json({
            success: false,
            message: `Module '${srcMod.moduleName}' has invalid accessState '${accessState}'.`,
          });
        }
        if (accessState === 'scheduled') {
          unlockAt = parseIstUnlockAt(ov.unlockAt);
          if (!unlockAt) {
            return res.status(400).json({
              success: false,
              message: `Module '${srcMod.moduleName}' is scheduled and requires a valid ISO/IST unlockAt timestamp.`,
            });
          }
        }
      } else if (bulkAccessMode === 'unlock_m1_only') {
        accessState = idx === 0 ? 'unlocked' : 'locked';
      } else if (bulkAccessMode === 'scheduled_drip') {
        accessState = idx === 0 ? 'unlocked' : 'scheduled';
        if (accessState === 'scheduled') {
          const dripDays = idx * 7;
          unlockAt = new Date(now.getTime() + dripDays * 24 * 60 * 60 * 1000);
        }
      } else {
        accessState = 'unlocked';
      }

      const clonedLessons = (srcMod.lessons || []).map(cloneLessonInPlace);
      clonedModules.push({
        moduleName: ov?.title ? String(ov.title).trim() : srcMod.moduleName,
        accessState,
        unlockAt,
        lessons: clonedLessons,
      });
    }

    const mediaRefCount = countCourseMediaRefs(source);
    const clonedThumbMedia = source.thumbnailMedia ? cloneResourceInPlace(source.thumbnailMedia) : null;

    const batchPayload = {
      courseTitle,
      shortDescription: body.shortDescription !== undefined ? String(body.shortDescription).trim() : (source.shortDescription || ''),
      duration,
      instructor: body.instructor !== undefined ? String(body.instructor).trim() : (source.instructor || 'White Coat Academy'),
      price,
      status: isDraft ? 'Draft' : 'Published',
      isDraft,
      category: body.category !== undefined ? String(body.category).trim() : (source.category || 'Homeopathy'),
      thumbnail: source._doc?.thumbnail || source.thumbnail || '',
      thumbnailMedia: clonedThumbMedia,
      bannerUrl: source._doc?.bannerUrl || source.bannerUrl || '',
      courseBanner: source._doc?.courseBanner || source.courseBanner || '',
      modules: clonedModules,
      enrolledStudents: [],
      sourceCourseId: source._id,
      clonedFromCourseId: source._id,
      batchTag,
      batchStartDate,
      batchEndDate,
      bulkAccessMode,
      mediaRefCount,
    };

    try {
      if (mongoose.connection?.readyState === 1 && typeof mongoose.startSession === 'function') {
        session = await mongoose.startSession();
        session.startTransaction();
        usingTransaction = true;
      }
    } catch (_) {
      usingTransaction = false;
      if (session) {
        try { await session.endSession(); } catch (__) {}
        session = null;
      }
    }

    const newBatch = new Course(batchPayload);
    try {
      await newBatch.save(usingTransaction && session ? { session } : undefined);
      if (usingTransaction && session) {
        await session.commitTransaction();
      }
    } catch (txErr) {
      if (usingTransaction && session) {
        try { await session.abortTransaction(); } catch (__) {}
      }
      throw txErr;
    } finally {
      if (session) {
        try { await session.endSession(); } catch (__) {}
      }
    }

    return res.status(201).json({
      success: true,
      message: isDraft ? 'Batch saved as draft successfully.' : 'Batch created and published successfully.',
      data: {
        batchId: String(newBatch._id),
        courseId: String(newBatch._id),
        customCourseId: newBatch.courseId || null,
        title: newBatch.courseTitle,
        batchTag: newBatch.batchTag,
        batchStartDate: newBatch.batchStartDate,
        batchEndDate: newBatch.batchEndDate,
        status: newBatch.status,
        isDraft: newBatch.isDraft,
        sourceCourseId: String(source._id),
        clonedFromCourseId: String(source._id),
        bulkAccessMode: newBatch.bulkAccessMode,
        mediaRefCount: newBatch.mediaRefCount,
        moduleCount: newBatch.modules.length,
        lessonCount: newBatch.modules.reduce((acc, m) => acc + (m.lessons?.length || 0), 0),
        openUrl: `/admin/courses/${newBatch._id}`,
      },
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

// 3. PATCH /api/admin/courses/:courseId/publish
exports.publishCourseBatch = async (req, res) => {
  try {
    const course = await findCourseByParam(req.params.courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }

    const body = req.body || {};
    const nextDraft = body.isDraft !== undefined
      ? Boolean(body.isDraft)
      : (body.publish !== undefined ? !Boolean(body.publish) : false);

    course.isDraft = nextDraft;
    course.status = nextDraft ? 'Draft' : 'Published';
    await course.save();

    return res.status(200).json({
      success: true,
      message: nextDraft ? 'Course moved to Draft.' : 'Course published successfully.',
      data: {
        courseId: String(course._id),
        status: course.status,
        isDraft: course.isDraft,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 4. PATCH /api/admin/courses/:courseId/modules/:moduleId/access
exports.updateModuleAccess = async (req, res) => {
  try {
    const course = await findCourseByParam(req.params.courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }

    const mod = course.modules.id(req.params.moduleId);
    if (!mod) {
      return res.status(404).json({ success: false, message: 'Module not found.' });
    }

    const accessState = String(req.body?.accessState || '').trim();
    if (!MODULE_ACCESS_STATES.has(accessState)) {
      return res.status(400).json({
        success: false,
        message: `Invalid accessState '${accessState}'. Must be unlocked, locked, or scheduled.`,
      });
    }

    let unlockAt = null;
    if (accessState === 'scheduled') {
      unlockAt = parseIstUnlockAt(req.body?.unlockAt);
      if (!unlockAt) {
        return res.status(400).json({
          success: false,
          message: 'Scheduled module requires a valid ISO/IST unlockAt timestamp.',
        });
      }
    }

    mod.accessState = accessState;
    mod.unlockAt = unlockAt;
    await course.save();

    return res.status(200).json({
      success: true,
      message: 'Module access updated successfully.',
      data: {
        courseId: String(course._id),
        moduleId: String(mod._id),
        accessState: mod.accessState,
        unlockAt: mod.unlockAt ? formatIstIso(mod.unlockAt) : null,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 5. PATCH /api/admin/courses/:courseId/modules/:moduleId/lessons/:lessonId/access
exports.updateLessonAccess = async (req, res) => {
  try {
    const course = await findCourseByParam(req.params.courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }

    const mod = course.modules.id(req.params.moduleId);
    if (!mod) {
      return res.status(404).json({ success: false, message: 'Module not found.' });
    }

    const lesson = mod.lessons.id(req.params.lessonId);
    if (!lesson) {
      return res.status(404).json({ success: false, message: 'Lesson not found.' });
    }

    let accessState = req.body?.accessState !== undefined
      ? String(req.body.accessState).trim()
      : (req.body?.isLocked === true ? 'locked' : (req.body?.isLocked === false ? 'unlocked' : ''));

    if (!MODULE_ACCESS_STATES.has(accessState)) {
      return res.status(400).json({
        success: false,
        message: `Invalid accessState '${accessState}'. Must be unlocked, locked, or scheduled.`,
      });
    }

    let unlockAt = null;
    if (accessState === 'scheduled') {
      unlockAt = parseIstUnlockAt(req.body?.unlockAt);
      if (!unlockAt) {
        return res.status(400).json({
          success: false,
          message: 'Scheduled lesson requires a valid ISO/IST unlockAt timestamp.',
        });
      }
    }

    const eff = resolveEffectiveModuleAccess({ accessState, unlockAt }, new Date());
    lesson.accessState = accessState;
    lesson.unlockAt = unlockAt;
    lesson.isLocked = eff.isLocked;
    await course.save();

    return res.status(200).json({
      success: true,
      message: 'Lesson access updated successfully.',
      data: {
        courseId: String(course._id),
        moduleId: String(mod._id),
        lessonId: String(lesson._id),
        accessState: lesson.accessState,
        isLocked: lesson.isLocked,
        unlockAt: lesson.unlockAt ? formatIstIso(lesson.unlockAt) : null,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

module.exports.parseIstUnlockAt = parseIstUnlockAt;
module.exports.formatIstIso = formatIstIso;
module.exports.resolveEffectiveModuleAccess = resolveEffectiveModuleAccess;
