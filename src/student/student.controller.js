const mongoose = require('mongoose');
const Exam = require('../../models/Exam');
const TestResult = require('../common/models/testResult.model');
const Student = require('../../models/Student');
const User = require('../../models/User');
const { verifyStudentCourseAccess, verifyStudentCourseAccessAny } = require('../../utils/courseAccessHelper');
const {
  getStudentCandidateIds,
  getStudentExamAttemptMap,
  computeExamAttemptMetrics
} = require('../../utils/examAttemptHelper');
const { parsePaginationParams, buildPaginationResponse } = require('../../utils/pagination');
const { sanitizeQuestionForStudent, resolveNegativeMark, evaluateSubmittedAnswers } = require('./normalExamRules');
const {
  expandLegacyCourseFiltersForExamArrays,
  getExamAssignedCourseIds,
  buildStudentPublishedExamClause,
} = require('../../utils/examCourseAssignment');
const { resolveProfileImageUrl } = require('../../utils/s3MediaSigner');
const { signImageForViewer } = require('../../utils/mediaImageProxy');
const { signQuestionMediaLinks, resolveQuestionNumber } = require('../../utils/examQuestionFormats');
try { require('../../models/Course'); } catch (e) {}

/**
 * Helper to resolve courseName and moduleName for an exam object (populated or plain).
 */
async function resolveCourseAndModuleNames(exam) {
  if (!exam) return { courseName: null, moduleName: null, canonicalCourseId: null };
  let courseName = exam.courseName || null;
  let moduleName = exam.moduleName || null;
  let canonicalCourseId = null;

  if (exam.courseId) {
    if (typeof exam.courseId === 'object') {
      canonicalCourseId = exam.courseId._id ? exam.courseId._id.toString() : null;
      if (!courseName) {
        courseName = exam.courseId.courseTitle || exam.courseId.title || null;
      }
      if (!moduleName && exam.moduleId && Array.isArray(exam.courseId.modules)) {
        const modObj = exam.courseId.modules.find(
          (m) => m && ((m._id && m._id.toString() === exam.moduleId.toString()) || m.moduleName === exam.moduleId)
        );
        if (modObj) {
          moduleName = modObj.moduleName || null;
        }
      }
    } else if (typeof exam.courseId === 'string') {
      try {
        const isObjId = mongoose.Types.ObjectId.isValid(exam.courseId);
        const CourseModel = mongoose.models.Course || require('../../models/Course');
        const foundCourse = await CourseModel.findOne({
          $or: [
            ...(isObjId ? [{ _id: exam.courseId }] : []),
            { courseId: exam.courseId },
            { courseTitle: exam.courseId },
            { title: exam.courseId }
          ]
        }).lean();

        if (foundCourse) {
          canonicalCourseId = foundCourse._id.toString();
          if (!courseName) courseName = foundCourse.courseTitle || foundCourse.title || null;
          if (!moduleName && exam.moduleId && Array.isArray(foundCourse.modules)) {
            const modObj = foundCourse.modules.find(
              (m) => m && ((m._id && m._id.toString() === exam.moduleId.toString()) || m.moduleName === exam.moduleId)
            );
            if (modObj) {
              moduleName = modObj.moduleName || null;
            }
          }
        }
      } catch (err) {
        // Optional lookup error handled gracefully
      }
    }
  }

  return { courseName, moduleName, canonicalCourseId };
}

/**
 * Batch-resolve courseName and moduleName for a list of exams in ONE query.
 * Eliminates the N+1 per-exam resolveCourseAndModuleNames pattern.
 * @param {Array} exams - lean exam documents
 * @returns {Map<string, Object>} courseMap keyed by courseId string
 */
async function batchResolveCourseNames(exams) {
  const courseIdsToFetch = new Set();
  for (const exam of exams) {
    if (exam.courseId && typeof exam.courseId === 'string') {
      const raw = exam.courseId.trim();
      if (raw && raw !== 'null' && raw !== 'undefined') courseIdsToFetch.add(raw);
    }
  }

  const courseMap = new Map();
  if (courseIdsToFetch.size === 0) return courseMap;

  try {
    const CourseModel = mongoose.models.Course || require('../../models/Course');
    const ids = [...courseIdsToFetch];
    const objIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
    const foundCourses = await CourseModel.find({
      $or: [
        ...(objIds.length > 0 ? [{ _id: { $in: objIds } }] : []),
        { courseId: { $in: ids } },
        { courseTitle: { $in: ids } },
        { title: { $in: ids } }
      ]
    }).select('courseId courseTitle title name modules').lean();

    for (const fc of foundCourses) {
      if (fc._id) courseMap.set(fc._id.toString(), fc);
      if (fc.courseId) courseMap.set(fc.courseId, fc);
      if (fc.courseTitle) courseMap.set(fc.courseTitle, fc);
      if (fc.title) courseMap.set(fc.title, fc);
    }
  } catch (err) {
    // Batch course lookup failed gracefully
  }

  return courseMap;
}

function getQuestionCorrectOption(question) {
  if (!question) return null;
  const rawCorrectAnswer = question.correctOption ?? question.correctAnswer ?? null;
  if (rawCorrectAnswer === null || rawCorrectAnswer === undefined || rawCorrectAnswer === '') return null;
  return normalizeOptionKey(rawCorrectAnswer, question.options) || rawCorrectAnswer.toString().toUpperCase();
}

async function formatQuestionWithAnswerKey(question, viewer = { role: 'student' }) {
  const correctOption = getQuestionCorrectOption(question);
  const correctOptionText = question && question.options && correctOption
    ? (question.options[correctOption] || null)
    : null;

  const {
    approved,
    isExtracted,
    needsReview,
    reviewReasons,
    extractionConfidence,
    uncertainFields,
    ...publicQuestionFields
  } = (question && typeof question === 'object' ? question : {});

  const effectiveViewer = viewer || { role: 'student' };
  const signedQuestion = await signQuestionMediaLinks(
    {
      ...publicQuestionFields,
      questionType: publicQuestionFields.questionType || 'standard_mcq',
      questionData: publicQuestionFields.questionData || null,
      imageCaption: publicQuestionFields.imageCaption || null,
      optionImages: publicQuestionFields.optionImages || null,
    },
    (url) => signImageForViewer(url, effectiveViewer)
  );

  return {
    ...signedQuestion,
    correctOption,
    correctAnswer: correctOption,
    correctOptionText,
    correctAnswerText: correctOptionText
  };
}

/**
 * GET /api/student/profile (or /api/student/me)
 * Fetch authenticated student's profile details.
 */
async function getStudentProfile(req, res) {
  try {
    const studentId = req.user && (req.user.id || req.user.userId);
    if (!studentId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Student ID not found in session/token.'
      });
    }

    const email = req.user.email;
    const isObjectId = mongoose.Types.ObjectId.isValid(studentId);

    // 1. Look up Student record first
    let studentDoc = null;
    if (isObjectId) {
      studentDoc = await Student.findOne({
        $or: [
          { _id: new mongoose.Types.ObjectId(studentId) },
          { userId: new mongoose.Types.ObjectId(studentId) },
          ...(email ? [{ email: email.toLowerCase().trim() }] : [])
        ]
      }).lean();
    } else if (email) {
      studentDoc = await Student.findOne({ email: email.toLowerCase().trim() }).lean();
    }

    // 2. Look up User record to ensure all fresh user fields are present
    let userDoc = null;
    if (isObjectId) {
      userDoc = await User.findById(studentId).select('-password').lean();
    }
    if (!userDoc && email) {
      userDoc = await User.findOne({ email: email.toLowerCase().trim() }).select('-password').lean();
    }

    if (!studentDoc && !userDoc) {
      return res.status(404).json({
        success: false,
        message: 'Student profile not found.'
      });
    }

    // Determine canonical ID
    const profileId = (studentDoc && studentDoc._id ? studentDoc._id.toString() : null) ||
                      (userDoc && userDoc._id ? userDoc._id.toString() : studentId);

    const name = (studentDoc && studentDoc.name) || (userDoc && userDoc.name) || (req.user && req.user.name) || '';
    const studentEmail = (studentDoc && studentDoc.email) || (userDoc && userDoc.email) || (req.user && req.user.email) || '';
    const contactNumber = (studentDoc && (studentDoc.contactNumber || studentDoc.phone)) ||
                          (userDoc && (userDoc.contactNumber || userDoc.phone)) || '';
    const dateOfBirth = (studentDoc && studentDoc.dateOfBirth) || (userDoc && userDoc.dateOfBirth) || '';
    const qualification = (studentDoc && studentDoc.qualification) || (userDoc && userDoc.qualification) || '';
    const collegeName = (studentDoc && studentDoc.collegeName) || (userDoc && userDoc.collegeName) || '';
    const course = (studentDoc && studentDoc.course) || 'General';
    const subscription = (studentDoc && studentDoc.subscription) || 'Free';
    const status = (studentDoc && studentDoc.status) || 'Active';
    const profileImage = (studentDoc && (studentDoc.profileImage || studentDoc.avatar)) || '';

    const courseRef = (studentDoc && studentDoc.courseRef) || (userDoc && userDoc.courseRef) || req.user?.courseRef || null;
    const courseId = (studentDoc && studentDoc.courseId) || (userDoc && userDoc.courseId) || req.user?.courseId || (courseRef ? courseRef.toString() : '');

    // ── Multi-course: collect all enrolled course IDs ────────────────────────
    const seenIds = new Set();
    const registeredCourseIds = [];
    const addRCId = (id) => {
      const s = String(id || '').trim();
      if (!s || seenIds.has(s)) return;
      seenIds.add(s);
      registeredCourseIds.push(s);
    };
    if (studentDoc) {
      if (Array.isArray(studentDoc.courseIds)) studentDoc.courseIds.forEach(addRCId);
      if (studentDoc.courseId) addRCId(studentDoc.courseId);
      if (studentDoc.courseRef) addRCId(String(studentDoc.courseRef));
    }
    if (userDoc) {
      if (Array.isArray(userDoc.courseIds)) userDoc.courseIds.forEach(addRCId);
      if (userDoc.courseId) addRCId(userDoc.courseId);
    }
    if (Array.isArray(req.user?.courseIds)) req.user.courseIds.forEach(addRCId);
    if (courseId) addRCId(courseId);

    const resolvedSubscriptionStatus = (studentDoc && (studentDoc.subscriptionStatus || studentDoc.subscription)) ||
                                       (userDoc && (userDoc.subscriptionStatus || userDoc.subscription)) ||
                                       subscription || 'Active';

    const profileData = {
      _id: profileId,
      id: profileId,
      name,
      email: studentEmail,
      phone: contactNumber,
      contactNumber,
      // Legacy single-course fields (backward compatibility)
      registeredCourseId: courseId,
      courseId,
      courseRef: courseRef ? courseRef.toString() : null,
      // Multi-course fields
      courseIds: registeredCourseIds,
      registeredCourseIds: registeredCourseIds,
      course,
      subscription,
      subscriptionStatus: resolvedSubscriptionStatus,
      status,
      dateOfBirth,
      qualification,
      collegeName,
      college_name: collegeName,
      college: collegeName,
      profileImage
    };

    return res.status(200).json({
      success: true,
      message: 'Student profile fetched successfully',
      ...profileData,
      data: profileData,
      profile: profileData,
      user: profileData
    });
  } catch (error) {
    console.error('Error fetching student profile:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch student profile.',
      error: error.message
    });
  }
}

function normalizeTestType(input) {
  if (!input || typeof input !== 'string') return 'grand_mock';
  const clean = input.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (clean === 'course_test' || clean === 'course' || clean.includes('course')) {
    return 'course_test';
  }
  if (clean === 'grand_mock' || clean === 'mock' || clean.includes('grand') || clean.includes('mock')) {
    return 'grand_mock';
  }
  return 'grand_mock';
}

function buildExamHistoryMetadata(exam, resolved = {}, extra = {}) {
  const assignedCourseIds = getExamAssignedCourseIds(exam).filter(
    (cid) => cid && String(cid).trim().toLowerCase() !== 'unani'
  );
  const rawTestType = String(exam?.testType || '').trim();
  const canonicalCourseId = resolved.canonicalCourseId || assignedCourseIds[0] || '';
  const courseName = resolved.courseName || exam?.courseName || '';
  const moduleName = resolved.moduleName || exam?.moduleName || '';
  const hasAcademicCourse =
    assignedCourseIds.length > 0 ||
    Boolean(courseName && String(courseName).trim()) ||
    Boolean(canonicalCourseId);

  const rawLower = rawTestType.toLowerCase();
  const isExplicitGrandMock =
    rawLower === 'grand_mock' || rawLower === 'grand mock' || rawLower.includes('grand');
  let normalizedType = rawTestType ? normalizeTestType(rawTestType) : '';
  if (!normalizedType || (!isExplicitGrandMock && hasAcademicCourse)) {
    normalizedType = hasAcademicCourse ? 'course_test' : (normalizedType || 'grand_mock');
  }
  const isCourseTest = normalizedType === 'course_test';

  return {
    normalizedType,
    isCourseTest,
    courseName,
    moduleName,
    metadata: {
      examId: exam?._id ? String(exam._id) : '',
      examTitle: exam?.title || '',
      testType: normalizedType,
      examType: isCourseTest ? 'Course Test' : 'Grand Mock Test',
      ...(canonicalCourseId ? { courseId: String(canonicalCourseId) } : {}),
      ...(assignedCourseIds.length > 0 ? { courseIds: assignedCourseIds.map(String) } : {}),
      ...(courseName ? { courseName: String(courseName) } : {}),
      ...(exam?.moduleId ? { moduleId: String(exam.moduleId) } : {}),
      ...(moduleName ? { moduleName: String(moduleName) } : {}),
      ...extra,
    },
  };
}

function isPublishedForStudents(exam) {
  const status = exam?.status === undefined || exam?.status === null || String(exam.status).trim() === ''
    ? 'published'
    : String(exam.status).trim().toLowerCase();
  return status === 'published';
}

async function verifyStudentExamEligibility(req, res) {
  const role = (req.user?.role || '').toLowerCase().trim();
  if (role !== 'student') return true;

  const candidateIds = await getStudentCandidateIds(req.user);
  let student = null;
  if (req.user?.studentId && mongoose.Types.ObjectId.isValid(req.user.studentId)) {
    student = await Student.findById(req.user.studentId).lean();
  }
  if (!student && candidateIds.length) {
    student = await Student.findOne({ $or: [
      { _id: { $in: candidateIds } },
      { userId: { $in: candidateIds } },
    ] }).lean();
  }
  if (!student && req.user?.email) {
    student = await Student.findOne({ email: req.user.email.toLowerCase().trim() }).lean();
  }
  if (!student) {
    res.status(403).json({ success: false, message: 'Student profile not found.' });
    return false;
  }
  const activeStatuses = ['approved', 'active'];
  const accountStatus = String(student.accountStatus || '').trim().toLowerCase();
  const studentStatus = String(student.status || '').trim().toLowerCase();
  if (!(activeStatuses.includes(accountStatus) || activeStatuses.includes(studentStatus) || student.isApproved === true)) {
    res.status(403).json({ success: false, message: 'Account is not active or approved.' });
    return false;
  }
  return true;
}

function applyPublishedExamFilter(filter) {
  filter.$and = [...(filter.$and || []), buildStudentPublishedExamClause()];
}

/**
 * GET /api/student/exams
 * Fetch all available exams for student, annotating each with attempt status and previous score.
 */
async function getAvailableExams(req, res) {
  try {
    const isStaff = ['admin', 'superadmin'].includes((req.user?.role || '').toLowerCase());
    const studentId = req.user && (req.user.studentId || req.user.id);
    if (!studentId && !isStaff) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Student ID not found in session/token.'
      });
    }

        // Fetch student to get courseId
    const isObjectId = mongoose.Types.ObjectId.isValid(studentId);
    let studentDoc = null;
    if (isObjectId) {
      studentDoc = await Student.findOne({
        $or: [
          { _id: new mongoose.Types.ObjectId(studentId) },
          { userId: new mongoose.Types.ObjectId(studentId) }
        ]
      });
    }
    if (!studentDoc) {
      studentDoc = await User.findById(studentId);
    }

    if (!studentDoc && !isStaff) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    const filter = {};
    const reqQuery = req ? (req.query || {}) : {};
    const queryType = reqQuery.testType || reqQuery.type;

    const isExplicitGrandMock = queryType && normalizeTestType(queryType) === 'grand_mock';
    const isExplicitCourseTest = queryType && normalizeTestType(queryType) === 'course_test';

    const targetCourseId = reqQuery.courseId ? String(reqQuery.courseId).trim() : null;

    if (isExplicitGrandMock) {
      filter.testType = { $ne: 'course_test' };
      filter.$or = [
        { testType: 'grand_mock' },
        { testType: { $regex: /^(grand[-_ ]?mock|mock)$/i } },
        { testType: { $exists: false } },
        { testType: null },
        { testType: '' }
      ];
    } else if (isExplicitCourseTest) {
      filter.testType = 'course_test';
    }

    if (targetCourseId && !isExplicitGrandMock) {
      if (!isStaff && studentDoc) {
        const hasAccess = await verifyStudentCourseAccess(req.user, targetCourseId);
        if (!hasAccess) {
          return res.status(403).json({
            success: false,
            message: 'You are not authorized to access exams for this course.'
          });
        }
      }

      filter.testType = 'course_test';
      const CourseModel = mongoose.models.Course || require('../../models/Course');
      let targetCourseDoc = null;
      if (mongoose.Types.ObjectId.isValid(targetCourseId)) {
        targetCourseDoc = await CourseModel.findById(targetCourseId).lean();
      }
      if (!targetCourseDoc) {
        targetCourseDoc = await CourseModel.findOne({ courseId: targetCourseId }).lean();
      }

      const specificCourseOr = [{ courseId: targetCourseId }];
      if (mongoose.Types.ObjectId.isValid(targetCourseId)) {
        specificCourseOr.push({ courseId: new mongoose.Types.ObjectId(targetCourseId) });
      }
      if (targetCourseDoc) {
        if (targetCourseDoc._id) {
          specificCourseOr.push({ courseId: targetCourseDoc._id });
          specificCourseOr.push({ courseId: targetCourseDoc._id.toString() });
        }
        if (targetCourseDoc.courseId) {
          specificCourseOr.push({ courseId: targetCourseDoc.courseId });
        }
      }
      filter.$or = expandLegacyCourseFiltersForExamArrays(specificCourseOr);
    } else {
      if (!isStaff && studentDoc && !isExplicitGrandMock) {
        // ── Multi-course: collect all enrolled course IDs ──────────────────────
        const { getStudentEnrolledCourseIds } = require('../../utils/courseAccessHelper');
        const { rawIds, objectIds } = getStudentEnrolledCourseIds(studentDoc);

        // Also pull from req.user (JWT claims) for redundancy
        const jwtCourses = getStudentEnrolledCourseIds(req.user).rawIds;
        jwtCourses.forEach((id) => { if (!rawIds.includes(id)) rawIds.push(id); });

        // Batch-resolve all enrolled courses from DB to get every identifier form
        const CourseModel = mongoose.models.Course || require('../../models/Course');
        const courseOrConditions = [];
        if (objectIds.length > 0) {
          courseOrConditions.push({ _id: { $in: objectIds } });
        }
        if (rawIds.length > 0) {
          courseOrConditions.push({ courseId: { $in: rawIds } });
          const moreObjIds = rawIds
            .filter(id => mongoose.Types.ObjectId.isValid(id))
            .map(id => new mongoose.Types.ObjectId(id));
          if (moreObjIds.length > 0) {
            courseOrConditions.push({ _id: { $in: moreObjIds } });
          }
        }
        // Also add course title
        const studentCourseTitle = studentDoc.course || studentDoc.preferredCourse || req.user?.course;
        if (studentCourseTitle) {
          courseOrConditions.push({ courseTitle: studentCourseTitle });
          courseOrConditions.push({ title: studentCourseTitle });
        }

        const courseOrFilter = [];

        if (courseOrConditions.length > 0) {
          const enrolledCourseDocs = await CourseModel.find({ $or: courseOrConditions })
            .select('_id courseId courseTitle')
            .lean();

          for (const cd of enrolledCourseDocs) {
            if (cd._id) {
              courseOrFilter.push({ courseId: cd._id });
              courseOrFilter.push({ courseId: cd._id.toString() });
            }
            if (cd.courseId) courseOrFilter.push({ courseId: cd.courseId });
            if (cd.courseTitle) courseOrFilter.push({ courseName: cd.courseTitle });
          }
        }

        // Add raw string IDs directly (for exams that store courseId as custom string)
        for (const rawId of rawIds) {
          courseOrFilter.push({ courseId: rawId });
        }
        if (studentCourseTitle) {
          courseOrFilter.push({ courseName: studentCourseTitle });
        }

        if (courseOrFilter.length > 0) {
          // Deduplicate
          const seen = new Set();
          const uniqueFilter = courseOrFilter.filter(f => {
            const k = JSON.stringify(f);
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });

          const expandedCourseFilters = expandLegacyCourseFiltersForExamArrays(uniqueFilter);
          if (isExplicitCourseTest) {
            filter.$or = expandedCourseFilters;
          } else {
            // Allow enrolled course exams OR grand mocks
            filter.$or = [
              ...expandedCourseFilters.map(c => ({ ...c, testType: 'course_test' })),
              { testType: 'grand_mock' },
              { testType: { $regex: /^(grand[-_ ]?mock|mock)$/i } },
              { testType: { $exists: false } },
              { testType: null },
              { testType: '' }
            ];
          }
        } else {
          if (isExplicitCourseTest) {
            return res.status(200).json({ success: true, count: 0, data: [] });
          } else {
            filter.testType = { $ne: 'course_test' };
          }
        }
      }
    }

    // Student discovery is server-side restricted to Published exams. Legacy
    // documents without status retain the former published behavior.
    applyPublishedExamFilter(filter);

    // ── Pagination ──
    let page, limit, skip;
    try {
      ({ page, limit, skip } = parsePaginationParams(reqQuery, { defaultLimit: 20 }));
    } catch (pErr) {
      return res.status(pErr.statusCode || 400).json({ success: false, message: pErr.message });
    }

    // 1. Run count + paginated find concurrently
    const [total, exams] = await Promise.all([
      Exam.countDocuments(filter),
      Exam.find(filter)
        .select('-questions')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    // 2. Resolve candidate IDs + attempt map + batch course names concurrently
    const candidateIds = await getStudentCandidateIds(req.user);
    const [attemptMap, courseMap] = await Promise.all([
      getStudentExamAttemptMap(candidateIds, exams.map((e) => e._id)),
      batchResolveCourseNames(exams)
    ]);

    // 3. Combine exams with authoritative student attempt status (NO per-exam DB calls)
    const formattedExams = exams.map((exam) => {
      let courseName = exam.courseName || null;
      let moduleName = exam.moduleName || null;
      let canonicalCourseId = null;

      if (exam.courseId && typeof exam.courseId === 'string') {
        const foundCourse = courseMap.get(exam.courseId.trim());
        if (foundCourse) {
          canonicalCourseId = foundCourse._id ? foundCourse._id.toString() : null;
          if (!courseName) courseName = foundCourse.courseTitle || foundCourse.title || null;
          if (!moduleName && exam.moduleId && Array.isArray(foundCourse.modules)) {
            const modObj = foundCourse.modules.find(
              (m) => m && ((m._id && m._id.toString() === exam.moduleId.toString()) || m.moduleName === exam.moduleId)
            );
            if (modObj) moduleName = modObj.moduleName || null;
          }
        }
      }

      const examIdStr = exam._id.toString();
      const resultsForExam = attemptMap.get(examIdStr) || [];
      const metrics = computeExamAttemptMetrics(exam, resultsForExam);

      return {
        ...exam,
        courseId: canonicalCourseId || exam.courseId,
        courseName,
        moduleName,
        negativeMark: exam.negativeMark !== undefined && exam.negativeMark !== null
          ? exam.negativeMark
          : (exam.negativeMarkPenalty ?? 0),
        status: exam.status || 'Published',
        attemptStatus: metrics.attemptStatus,
        hasAttempted: metrics.hasAttempted,
        isCompleted: metrics.isCompleted,
        totalAttempts: metrics.totalAttempts,
        attempts: metrics.attempts,
        total_attempts: metrics.totalAttempts,
        canReattempt: metrics.canReattempt,
        isReattemptEligible: metrics.isReattemptEligible,
        allowReattempt: metrics.allowReattempt,
        reattemptEligible: metrics.reattemptEligible,
        maxAttempts: metrics.maxAttempts,
        attemptsRemaining: metrics.attemptsRemaining,
        hasInProgressAttempt: metrics.hasInProgressAttempt,
        inProgressAttemptId: metrics.inProgressAttemptId,
        latestScore: metrics.latestScore,
        bestScore: metrics.bestScore,
        previousScore: metrics.previousScore,
        score: metrics.score,
        totalMarks: metrics.totalMarks,
        lastAttemptedAt: metrics.lastAttemptedAt,
        submittedAt: metrics.submittedAt,
        resultId: metrics.resultId,
        latestResultId: metrics.latestResultId,
        bestResultId: metrics.bestResultId,
        latestAttempt: metrics.latestAttempt,
        bestAttempt: metrics.bestAttempt,
      };
    });

    const pagination = buildPaginationResponse(total, page, limit);

    return res.status(200).json({
      success: true,
      count: formattedExams.length,
      data: formattedExams,
      pagination
    });
  } catch (error) {
    console.error('Error fetching student available exams:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch available exams.',
      error: error.message
    });
  }
}

/**
 * GET /api/student/exams/:id/start
 * Fetch exam details for starting a test.
 * CRITICAL ANTI-CHEAT: Strips the `correctOption` field from all questions before sending to client.
 * Also records an "In Progress" attempt state if no completed attempt exists yet.
 */
async function startExam(req, res) {
  try {
    const { id } = req.params;

    if (!(await verifyStudentExamEligibility(req, res))) return;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Exam ID format.'
      });
    }

    const exam = await Exam.findById(id).lean();

    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Grand Mock Exam not found.'
      });
    }

    if (!isPublishedForStudents(exam)) {
      return res.status(404).json({ success: false, message: 'Grand Mock Exam not found.' });
    }

    if (normalizeTestType(exam.testType) === 'course_test') {
      const assignedCourseIds = getExamAssignedCourseIds(exam);
      if (assignedCourseIds.length === 0) {
        return res.status(404).json({ success: false, message: 'Course Test not found.' });
      }
      const hasAccess = await verifyStudentCourseAccessAny(req.user, assignedCourseIds);
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to access this exam.'
        });
      }
    }

    // Record 'In Progress' attempt or reattempt for student
    let currentAttemptNumber = 1;
    let studentTotalCompletedAttempts = 0;
    let isReattempt = false;

    if (req.user) {
      try {
        const candidateIds = await getStudentCandidateIds(req.user);
        if (candidateIds.length > 0) {
          const completedCount = await TestResult.countDocuments({
            studentId: { $in: candidateIds },
            examId: exam._id,
            status: { $in: ['Completed', 'Attempted'] }
          });
          studentTotalCompletedAttempts = completedCount;
          isReattempt = completedCount > 0;

          // Enforce maxAttempts if configured on the exam
          const maxAttempts = Number(exam.maxAttempts || exam.attemptLimit) || 0;
          if (maxAttempts > 0 && completedCount >= maxAttempts) {
            return res.status(403).json({
              success: false,
              message: `Maximum attempts (${maxAttempts}) reached for this exam.`
            });
          }

          let existingInProgress = await TestResult.findOne({
            studentId: { $in: candidateIds },
            examId: exam._id,
            status: 'In Progress'
          }).sort({ createdAt: -1 });

          const isExplicitReattempt = req.query?.reattempt === 'true' ||
            req.query?.isReattempt === 'true' ||
            req.body?.isReattempt === true ||
            req.body?.reattempt === true;

          const durationMs = ((Number(exam.durationMinutes) || 60) + 15) * 60 * 1000;
          const isStale = existingInProgress &&
            (Date.now() - new Date(existingInProgress.createdAt || existingInProgress.updatedAt || 0).getTime() > durationMs);

          if (existingInProgress && (isExplicitReattempt || isStale)) {
            try {
              await TestResult.findByIdAndUpdate(existingInProgress._id, {
                $set: { status: 'Abandoned', updatedAt: new Date() }
              });
            } catch (e) {}
            existingInProgress = null;
          }

          if (!existingInProgress) {
            const primaryStudentId = (req.user.id && mongoose.Types.ObjectId.isValid(req.user.id))
              ? new mongoose.Types.ObjectId(req.user.id)
              : candidateIds[0];

            const totalQ = exam.totalQuestions || (Array.isArray(exam.questions) ? exam.questions.length : 0);
            const marksPerQ = exam.marksPerQuestion || 1;
            currentAttemptNumber = completedCount + 1;

            existingInProgress = await TestResult.create({
              studentId: primaryStudentId,
              examId: exam._id,
              attemptNumber: currentAttemptNumber,
              score: 0,
              totalMarks: totalQ * marksPerQ,
              totalAttempted: 0,
              totalCorrect: 0,
              totalWrong: 0,
              unansweredQuestions: totalQ,
              positiveMarks: 0,
              negativeMarks: 0,
              maximumScore: totalQ * marksPerQ,
              percentage: 0,
              status: 'In Progress',
              answers: []
            });
          } else {
            currentAttemptNumber = existingInProgress.attemptNumber || (completedCount + 1);
          }
        }
      } catch (trackErr) {
        console.warn('Failed to record In Progress state during startExam:', trackErr.message);
      }
    }

    const { courseName, moduleName, canonicalCourseId } = await resolveCourseAndModuleNames(exam);

    // Sanitize questions to prevent cheating - completely remove `correctOption` and resolve image presigned URLs
    const viewer = req.user || { role: 'student' };
    const sanitizedQuestions = await Promise.all((exam.questions || []).map(async (q) => {
      const sanitized = sanitizeQuestionForStudent(q);
      if (!sanitized.questionType) sanitized.questionType = 'standard_mcq';
      return signQuestionMediaLinks(sanitized, (url) => signImageForViewer(url, viewer));
    }));

    try {
      const { logStudentEvent } = require('../../services/activityLogService');
      const actorId = req.user?.studentId || req.user?.id || null;
      const historyInfo = buildExamHistoryMetadata(
        exam,
        { courseName, moduleName, canonicalCourseId },
        { attemptNumber: currentAttemptNumber }
      );
      void logStudentEvent(req, {
        actorId: actorId ? String(actorId) : null,
        actorName: req.user?.name || req.user?.email || '',
        actorEmail: req.user?.email || '',
        actionType: 'exam_started',
        category: 'exam',
        title: historyInfo.isCourseTest ? 'Course Test started' : 'Grand Mock Test started',
        description: `Started "${exam.title || 'Mock Exam'}"${historyInfo.courseName ? ` (${historyInfo.courseName})` : ''} — Attempt #${currentAttemptNumber}`,
        dedupeWindowMs: 30000,
        dedupeKey: `${String(exam._id)}:${currentAttemptNumber}`,
        metadata: historyInfo.metadata,
      });
    } catch (_) {}

    return res.status(200).json({
      success: true,
      data: {
        ...exam,
        courseId: canonicalCourseId || exam.courseId,
        courseName,
        moduleName,
        negativeMark: resolveNegativeMark(exam),
        attemptNumber: currentAttemptNumber,
        totalAttempts: studentTotalCompletedAttempts,
        isReattempt,
        canReattempt: isReattempt || (Number(exam.maxAttempts || exam.attemptLimit || 0) === 0 || studentTotalCompletedAttempts < Number(exam.maxAttempts || exam.attemptLimit || 0)),
        isReattemptEligible: isReattempt || (Number(exam.maxAttempts || exam.attemptLimit || 0) === 0 || studentTotalCompletedAttempts < Number(exam.maxAttempts || exam.attemptLimit || 0)),
        maxAttempts: Number(exam.maxAttempts || exam.attemptLimit || 0) > 0 ? Number(exam.maxAttempts || exam.attemptLimit || 0) : null,
        attemptsRemaining: Number(exam.maxAttempts || exam.attemptLimit || 0) > 0 ? Math.max(0, Number(exam.maxAttempts || exam.attemptLimit || 0) - studentTotalCompletedAttempts) : null,
        questions: sanitizedQuestions
      }
    });
  } catch (error) {
    console.error('Error starting exam:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to start exam.',
      error: error.message
    });
  }
}

/**
 * Helper function to normalize any option representation (letter, option string, index, or option text)
 * into a canonical option key: 'A', 'B', 'C', or 'D'.
 * Returns null if unattempted, empty, or invalid.
 */
function normalizeOptionKey(rawOption, questionOptions) {
  if (rawOption === null || rawOption === undefined) {
    return null;
  }

  // Convert to string and trim whitespace
  let str = String(rawOption).trim();
  if (str === '' || str.toLowerCase() === 'null' || str.toLowerCase() === 'undefined') {
    return null;
  }

  const uppercaseStr = str.toUpperCase();

  // 1. Direct single letter check ('A', 'B', 'C', 'D')
  if (['A', 'B', 'C', 'D'].includes(uppercaseStr)) {
    return uppercaseStr;
  }

  // 2. Prefix pattern match (e.g., "Option A", "Option_A", "OPT A", "Opt. A", "A)", "A.", "A - ...", "Answer: A")
  const prefixMatch = uppercaseStr.match(/^(?:OPTION|OPT|ANSWER)?[\s._:-]*([A-D])(?:\)|\.|\s|-|$)/i);
  if (prefixMatch && ['A', 'B', 'C', 'D'].includes(prefixMatch[1].toUpperCase())) {
    return prefixMatch[1].toUpperCase();
  }

  // 3. Numeric index matching (0 -> A, 1 -> B, 2 -> C, 3 -> D)
  if (/^\d+$/.test(str)) {
    const num = parseInt(str, 10);
    if (num === 0) return 'A';
    if (num === 1) return 'B';
    if (num === 2) return 'C';
    if (num === 3) return 'D';
  }

  // 4. Option text matching against questionOptions { A, B, C, D }
  if (questionOptions && typeof questionOptions === 'object') {
    const cleanInput = str.toLowerCase();

    for (const key of ['A', 'B', 'C', 'D']) {
      const optionText = questionOptions[key];
      if (optionText && typeof optionText === 'string') {
        const cleanOptionText = optionText.trim().toLowerCase();

        // Exact option text match
        if (cleanInput === cleanOptionText) {
          return key;
        }

        // Match if input stripped of prefix ("A) ", "A. ") matches option text
        const strippedInput = cleanInput.replace(/^(?:option|opt)?[\s._:-]*[a-d][\).\s_-]*/i, '').trim();
        if (strippedInput && strippedInput === cleanOptionText) {
          return key;
        }

        // Match if option text stripped of prefix matches input
        const strippedOptionText = cleanOptionText.replace(/^(?:option|opt)?[\s._:-]*[a-d][\).\s_-]*/i, '').trim();
        if (strippedOptionText && (cleanInput === strippedOptionText || strippedInput === strippedOptionText)) {
          return key;
        }
      }
    }
  }

  return null;
}

/**
 * POST /api/student/exams/:id/submit
 * Submits student's answers, evaluates against the database with robust answer verification and negative marking calculation,
 * computes final score, and saves TestResult.
 * Payload: { answers: [{ questionId: "...", selectedOption: "A" }] }
 */
async function submitExam(req, res) {
  try {
    const { id } = req.params;
    const studentId = req.user && req.user.id;

    if (!studentId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Student ID not found in session/token.'
      });
    }

    if (!(await verifyStudentExamEligibility(req, res))) return;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Exam ID format.'
      });
    }

    // 1. Fetch original exam with answer keys from database
    // Lean keeps absent legacy negativeMark fields absent so penalty fallback
    // to negativeMarkPenalty can distinguish them from an intentional zero.
    const exam = await Exam.findById(id).lean();
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found.'
      });
    }

    if (!isPublishedForStudents(exam)) {
      return res.status(404).json({ success: false, message: 'Exam not found.' });
    }

    if (normalizeTestType(exam.testType) === 'course_test') {
      const assignedCourseIds = getExamAssignedCourseIds(exam);
      if (assignedCourseIds.length === 0) {
        return res.status(404).json({ success: false, message: 'Course Test not found.' });
      }
      const hasAccess = await verifyStudentCourseAccessAny(req.user, assignedCourseIds);
      if (!hasAccess) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to access this exam.'
        });
      }
    }

    const candidateIds = await getStudentCandidateIds(req.user);
    if (candidateIds.length === 0) {
      return res.status(401).json({ success: false, message: 'Student identity could not be resolved.' });
    }

    const previousAttempts = await TestResult.find({
      studentId: { $in: candidateIds },
      examId: exam._id,
    }).sort({ createdAt: -1 });

    const completedAttempts = previousAttempts.filter((result) => ['Completed', 'Attempted'].includes(result.status));
    const completedCount = completedAttempts.length;

    // Enforce maxAttempts if configured
    const maxAttempts = Number(exam.maxAttempts || exam.attemptLimit) || 0;
    const existingInProgress = previousAttempts.find((result) => result.status === 'In Progress');

    if (maxAttempts > 0 && completedCount >= maxAttempts && !existingInProgress) {
      return res.status(403).json({
        success: false,
        message: `Maximum attempts (${maxAttempts}) reached for this exam.`
      });
    }

    // Idempotency guard: if rapidly submitted duplicate request within 4 seconds and no in-progress attempt
    if (!existingInProgress && completedAttempts.length > 0) {
      const mostRecent = completedAttempts[0];
      const timeSinceSubmit = Date.now() - new Date(mostRecent.updatedAt || mostRecent.createdAt).getTime();
      if (timeSinceSubmit < 4000) {
        const MARKS_CORRECT = Number(exam.marksPerQuestion) || 1;
        const MARKS_PENALTY = resolveNegativeMark(exam);
        const bestScore = completedAttempts.reduce((max, r) => (r.score > max ? r.score : max), mostRecent.score);
        return res.status(200).json({
          success: true,
          message: 'Exam already submitted.',
          data: {
            _id:                  mostRecent._id,
            studentId:            mostRecent.studentId,
            examId:               mostRecent.examId,
            marksPerQuestion:     MARKS_CORRECT,
            negativeMark:         MARKS_PENALTY,
            negativeMarkPenalty:  MARKS_PENALTY,
            totalQuestions:       mostRecent.totalAttempted + (mostRecent.unansweredQuestions || 0),
            attemptedQuestions:   mostRecent.totalAttempted,
            correctAnswers:       mostRecent.totalCorrect,
            wrongAnswers:         mostRecent.totalWrong,
            unansweredQuestions:  mostRecent.unansweredQuestions,
            positiveMarks:        mostRecent.positiveMarks,
            negativeMarks:        mostRecent.negativeMarks,
            finalScore:           mostRecent.score,
            maximumScore:         mostRecent.maximumScore,
            percentage:           mostRecent.percentage,
            score:                mostRecent.score,
            totalMarks:           mostRecent.totalMarks,
            totalAttempted:       mostRecent.totalAttempted,
            totalCorrect:         mostRecent.totalCorrect,
            totalWrong:           mostRecent.totalWrong,
            status:               mostRecent.status,
            attemptStatus:        'completed',
            hasAttempted:         true,
            isCompleted:          true,
            attemptNumber:        mostRecent.attemptNumber || completedCount,
            totalAttempts:        completedCount,
            attempts:             completedCount,
            latestScore:          mostRecent.score,
            bestScore:            bestScore,
            answers:              await Promise.all((mostRecent.answers || []).map((ans) => signQuestionMediaLinks(ans, (url) => signImageForViewer(url, req.user || { role: 'student' })))),
            examInfo: {
              ...exam,
              questions: await Promise.all((exam.questions || []).map((q) => formatQuestionWithAnswerKey(q, req.user)))
            },
            createdAt:            mostRecent.createdAt
          }
        });
      }
    }

    let targetAttempt = existingInProgress;
    const primaryStudentId = (req.user.id && mongoose.Types.ObjectId.isValid(req.user.id))
      ? new mongoose.Types.ObjectId(req.user.id)
      : candidateIds[0];

    if (!targetAttempt) {
      const totalQ = exam.totalQuestions || (Array.isArray(exam.questions) ? exam.questions.length : 0);
      const marksPerQ = exam.marksPerQuestion || 1;
      targetAttempt = await TestResult.create({
        studentId: primaryStudentId,
        examId: exam._id,
        attemptNumber: completedCount + 1,
        score: 0,
        totalMarks: totalQ * marksPerQ,
        totalAttempted: 0,
        totalCorrect: 0,
        totalWrong: 0,
        unansweredQuestions: totalQ,
        positiveMarks: 0,
        negativeMarks: 0,
        maximumScore: totalQ * marksPerQ,
        percentage: 0,
        status: 'In Progress',
        answers: []
      });
    }

    // Use exactly the stored exam rules. Unanswered entries remain zero marks.
    const MARKS_CORRECT = Number(exam.marksPerQuestion) || 1;
    const MARKS_PENALTY = resolveNegativeMark(exam);
    let scoring;
    try {
      scoring = evaluateSubmittedAnswers(
        exam.questions || [],
        req.body?.answers,
        MARKS_CORRECT,
        MARKS_PENALTY,
        normalizeOptionKey
      );
    } catch (validationError) {
      return res.status(validationError.statusCode || 400).json({
        success: false,
        message: validationError.message,
      });
    }
    const {
      answers: processedAnswers,
      totalQuestions,
      totalAttempted,
      totalCorrect,
      totalWrong,
      unansweredQuestions,
      positiveMarks,
      negativeMarks,
      maximumScore,
      totalMarks,
      score: finalScore,
      percentage,
    } = scoring;

    // Update the in-progress attempt to Completed; each reattempt remains its own unique document
    const attemptNum = targetAttempt.attemptNumber || (completedCount + 1);
    const testResult = await TestResult.findOneAndUpdate(
      { _id: targetAttempt._id, status: 'In Progress' },
      { $set: {
        studentId: targetAttempt.studentId || primaryStudentId,
        attemptNumber: attemptNum,
        score: finalScore,
        totalMarks,
        totalAttempted,
        totalCorrect,
        totalWrong,
        unansweredQuestions,
        positiveMarks,
        negativeMarks,
        maximumScore,
        percentage,
        status: 'Completed',
        answers: processedAnswers,
      } },
      { new: true, runValidators: true }
    );
    if (!testResult) {
      const alreadyCompleted = await TestResult.findById(targetAttempt._id).lean();
      if (alreadyCompleted && ['Completed', 'Attempted'].includes(alreadyCompleted.status)) {
        return res.status(200).json({
          success: true,
          message: 'Exam already submitted.',
          data: {
            ...alreadyCompleted,
            attemptNumber: alreadyCompleted.attemptNumber || attemptNum,
            totalAttempts: completedCount || 1,
            attempts: completedCount || 1,
            latestScore: alreadyCompleted.score,
            bestScore: alreadyCompleted.score
          }
        });
      }
      return res.status(409).json({ success: false, message: 'This exam has already been submitted.' });
    }

    // Fetch all completed attempts for student to calculate latestScore and bestScore
    const completedQuery = TestResult.find({
      studentId: { $in: candidateIds },
      examId: exam._id,
      status: { $in: ['Completed', 'Attempted'] }
    }).sort({ createdAt: -1 });
    const allCompletedForExam = (completedQuery && typeof completedQuery.lean === 'function')
      ? await completedQuery.lean()
      : ((await completedQuery) || []);

    const studentTotalAttempts = allCompletedForExam.length;
    const latestScore = allCompletedForExam[0]?.score ?? finalScore;
    const bestScore = allCompletedForExam.reduce((max, r) => (r.score > max ? r.score : max), finalScore);

    try {
      const { logStudentEvent } = require('../../services/activityLogService');
      const actorId = studentId || req.user?.studentId || req.user?.id || null;
      const resolvedCourse = await resolveCourseAndModuleNames(exam);
      const historyInfo = buildExamHistoryMetadata(
        exam,
        resolvedCourse,
        {
          score: finalScore,
          totalMarks,
          percentage,
          attemptNumber: testResult.attemptNumber || studentTotalAttempts,
        }
      );
      void logStudentEvent(req, {
        actorId: actorId ? String(actorId) : null,
        actorName: req.user?.name || req.user?.email || '',
        actorEmail: req.user?.email || '',
        actionType: 'exam_submitted',
        category: 'exam',
        title: historyInfo.isCourseTest ? 'Course Test submitted' : 'Grand Mock Test submitted',
        description: `Submitted "${exam.title || 'Mock Exam'}"${historyInfo.courseName ? ` (${historyInfo.courseName})` : ''} — Score: ${finalScore}/${totalMarks} (${percentage}%)`,
        metadata: historyInfo.metadata,
      });
    } catch (_) {}

    return res.status(201).json({
      success: true,
      message: 'Exam submitted and evaluated successfully.',
      data: {
        _id:                  testResult._id,
        studentId:            testResult.studentId,
        examId:               testResult.examId,
        // ── Exam Rules Applied ─────────────────────────────────────
        marksPerQuestion:     MARKS_CORRECT,
        negativeMark:         MARKS_PENALTY,
        negativeMarkPenalty:  MARKS_PENALTY,
        // ── Scoring Breakdown ──────────────────────────────────────
        totalQuestions:       totalQuestions,
        attemptedQuestions:   totalAttempted,
        correctAnswers:       totalCorrect,
        wrongAnswers:         totalWrong,
        unansweredQuestions:  unansweredQuestions,
        // ── Marks ─────────────────────────────────────────────────
        positiveMarks:        Math.round(positiveMarks * 100) / 100,
        negativeMarks:        Math.round(negativeMarks * 100) / 100,
        finalScore:           finalScore,
        maximumScore:         maximumScore,
        percentage:           percentage,
        // ── Legacy Fields (preserved for backwards compatibility) ──
        score:                finalScore,
        totalMarks:           totalMarks,
        totalAttempted:       totalAttempted,
        totalCorrect:         totalCorrect,
        totalWrong:           totalWrong,
        // ── Attempt & Reattempt Metadata ──────────────────────────
        attemptNumber:        testResult.attemptNumber || studentTotalAttempts,
        totalAttempts:        studentTotalAttempts,
        attempts:             studentTotalAttempts,
        latestScore:          latestScore,
        bestScore:            bestScore,
        // ──────────────────────────────────────────────────────────
        status:               testResult.status,
        attemptStatus:        'completed',
        hasAttempted:         true,
        isCompleted:          true,
        answers:              await Promise.all((processedAnswers || []).map((ans) => signQuestionMediaLinks(ans, (url) => signImageForViewer(url, req.user || { role: 'student' })))),
        examInfo: {
          ...exam,
          questions: await Promise.all((exam.questions || []).map((q) => formatQuestionWithAnswerKey(q, req.user)))
        },
        createdAt:            testResult.createdAt
      }
    });
  } catch (error) {
    console.error('Error submitting exam:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit exam.',
      error: error.message
    });
  }
}

/**
 * GET /api/student/results
 * Fetches all past test results for the authenticated student.
 */
async function getStudentResults(req, res) {
  try {
    const candidateIds = await getStudentCandidateIds(req.user);
    const role = (req.user?.role || '').toLowerCase().trim();
    const maskedStudentId = req.user?.studentId || req.user?.id || req.user?.userId ? '<present>' : '<none>';
    const isApproved = req.user?.isApproved !== undefined ? req.user.isApproved : true;

    if (!candidateIds || candidateIds.length === 0) {
      console.warn('[STUDENT RESULTS DEBUG]', {
        route: req.originalUrl || req.url,
        authenticated: !!req.user,
        role: role,
        studentId: maskedStudentId,
        approved: isApproved,
        resultCount: 0,
        '403Reason': 'Unauthorized: candidate student IDs could not be resolved',
      });
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: Student ID not found in session/token.'
      });
    }

    const reqQuery = req ? (req.query || {}) : {};
    const filterType = reqQuery.testType || reqQuery.type;
    let matchingExamIds = null;
    if (filterType && filterType.trim()) {
      const targetType = normalizeTestType(filterType);
      const query = targetType === 'grand_mock'
        ? {
            testType: { $ne: 'course_test' },
            $or: [
              { testType: 'grand_mock' },
              { testType: { $regex: /^(grand[-_ ]?mock|mock)$/i } },
              { testType: { $exists: false } },
              { testType: null },
              { testType: '' }
            ]
          }
        : { testType: 'course_test' };
      const matchingExams = await Exam.find(query).select('_id').lean();
      matchingExamIds = matchingExams.map(e => e._id.toString());
    }

    // ── Pagination ──
    let page, limit, skip;
    try {
      ({ page, limit, skip } = parsePaginationParams(reqQuery, { defaultLimit: 20 }));
    } catch (pErr) {
      return res.status(pErr.statusCode || 400).json({ success: false, message: pErr.message });
    }

    const resultFilter = {
      studentId: { $in: candidateIds },
      status: { $in: ['Completed', 'Attempted'] },
    };
    if (matchingExamIds !== null) {
      resultFilter.examId = { $in: matchingExamIds.map(id => new mongoose.Types.ObjectId(id)) };
    }

    // Run count + paginated find concurrently
    const [totalResults, results] = await Promise.all([
      TestResult.countDocuments(resultFilter),
      TestResult.find(resultFilter)
        .populate('examId', 'title status testType courseId moduleId courseName moduleName marksPerQuestion negativeMark negativeMarkPenalty durationMinutes totalQuestions questions courses courseIds assignedCourses assignedCourseIds')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    // Batch resolve course access, completion status, ownership, and course names
    const candidateIdSet = new Set(candidateIds.map((cid) => cid.toString()));
    const courseAccessResults = await Promise.all(
      results.map(async (r) => {
        if (!r || !r.examId) return false;
        if (!['Completed', 'Attempted'].includes(r.status)) return false;
        if (r.studentId) {
          const rStuId = r.studentId._id ? r.studentId._id.toString() : r.studentId.toString();
          if (!candidateIdSet.has(rStuId)) return false;
        }
        const exam = r.examId;
        if (!isPublishedForStudents(exam)) return false;
        if (normalizeTestType(exam.testType) === 'course_test') {
          const assignedCourseIds = getExamAssignedCourseIds(exam);
          if (assignedCourseIds.length > 0) {
            return verifyStudentCourseAccessAny(req.user, assignedCourseIds);
          }
          if (exam.courseId) {
            return verifyStudentCourseAccess(req.user, exam.courseId);
          }
          return false;
        }
        return true; // Grand mock results are global
      })
    );
    const validResults = results.filter((_, i) => courseAccessResults[i]);

    // Batch resolve course names for all exam metadata
    const examsForBatch = validResults.map(r => r.examId).filter(Boolean);
    const courseMap = await batchResolveCourseNames(examsForBatch);

    const viewer = req.user || { role: 'student' };
    const formattedResults = await Promise.all(validResults.map(async (result) => {
      const exam = result.examId;
      const questionMap = new Map();
      if (exam && Array.isArray(exam.questions)) {
        exam.questions.forEach((q, index) => {
          if (q._id) {
            questionMap.set(q._id.toString(), q);
          }
          questionMap.set(index.toString(), q);
          questionMap.set((index + 1).toString(), q);
        });
      }

      const storedAnswers = result.answers || [];
      const formattedAnswers = await Promise.all(exam && Array.isArray(exam.questions)
        ? exam.questions.map(async (question, index) => {
          const qIdStr = question._id ? question._id.toString() : '';
          const matchedById = qIdStr
            ? storedAnswers.find((item) => item.questionId && item.questionId.toString() === qIdStr)
            : null;
          const idxCandidate = storedAnswers[index];
          const matchedByIdx = (!matchedById && idxCandidate && (!qIdStr || !idxCandidate.questionId))
            ? idxCandidate
            : null;
          const ans = matchedById || matchedByIdx || {};
          const correctOpt = ans.correctOption || ans.correctAnswer || getQuestionCorrectOption(question);
          const selectedOption = ans.selectedOption !== undefined ? ans.selectedOption : null;
          const questionNumber = resolveQuestionNumber(
            question.questionNumber !== undefined && question.questionNumber !== null ? question : ans,
            index
          );
          const baseEntry = {
            questionId: question._id || ans.questionId || null,
            questionNumber,
            questionType: ans.questionType || question.questionType || 'standard_mcq',
            questionText: ans.questionText || question.questionText || '',
            questionData: ans.questionData || question.questionData || null,
            passage: ans.passage !== undefined ? ans.passage : (question.passage || null),
            imageUrl: ans.imageUrl || question.imageUrl || null,
            imageCaption: ans.imageCaption || question.imageCaption || null,
            optionImages: ans.optionImages || question.optionImages || null,
            tableData: ans.tableData !== undefined ? ans.tableData : (question.tableData || null),
            options: ans.options || question.options || {},
            selectedOption,
            selectedAnswer: ans.selectedAnswer !== undefined ? ans.selectedAnswer : selectedOption,
            selectedOptionText: ans.selectedOptionText || (selectedOption ? (ans.options || question.options)?.[selectedOption] : null) || null,
            correctOption: correctOpt || null,
            correctAnswer: ans.correctAnswer || correctOpt || null,
            correctOptionText: ans.correctOptionText || (correctOpt ? (ans.options || question.options)?.[correctOpt] : null) || null,
            isCorrect: ans.isCorrect ?? (selectedOption !== null && selectedOption === correctOpt),
            status: ans.status || (selectedOption == null ? 'unanswered' : (selectedOption === correctOpt ? 'correct' : 'wrong'))
          };
          return signQuestionMediaLinks(baseEntry, (url) => signImageForViewer(url, viewer));
        })
        : storedAnswers.map(async (ans, index) => {
          let correctOpt = ans.correctOption || ans.correctAnswer || null;
          let targetQ = null;
          if (ans.questionId) {
            targetQ = questionMap.get(ans.questionId.toString());
            if (!correctOpt && targetQ) {
              correctOpt = getQuestionCorrectOption(targetQ);
            }
          }
          const questionNumber = resolveQuestionNumber(
            targetQ && targetQ.questionNumber !== undefined && targetQ.questionNumber !== null ? targetQ : ans,
            index
          );
          const baseEntry = {
            questionId: ans.questionId,
            questionNumber,
            questionType: ans.questionType || targetQ?.questionType || 'standard_mcq',
            questionText: ans.questionText || targetQ?.questionText || '',
            questionData: ans.questionData || targetQ?.questionData || null,
            passage: ans.passage !== undefined ? ans.passage : (targetQ?.passage || null),
            imageUrl: ans.imageUrl || targetQ?.imageUrl || null,
            imageCaption: ans.imageCaption || targetQ?.imageCaption || null,
            optionImages: ans.optionImages || targetQ?.optionImages || null,
            tableData: ans.tableData !== undefined ? ans.tableData : (targetQ?.tableData || null),
            options: ans.options || targetQ?.options || {},
            selectedOption: ans.selectedOption !== undefined ? ans.selectedOption : null,
            selectedAnswer: ans.selectedAnswer !== undefined ? ans.selectedAnswer : (ans.selectedOption !== undefined ? ans.selectedOption : null),
            selectedOptionText: ans.selectedOptionText || (ans.options && ans.selectedOption ? ans.options[ans.selectedOption] : null) || (targetQ && targetQ.options && ans.selectedOption ? targetQ.options[ans.selectedOption] : null),
            correctOption: correctOpt || null,
            correctAnswer: ans.correctAnswer || correctOpt || null,
            correctOptionText: ans.correctOptionText || (ans.options && correctOpt ? ans.options[correctOpt] : null) || (targetQ && targetQ.options && correctOpt ? (targetQ.options[correctOpt] || null) : null),
            isCorrect: ans.isCorrect,
            status: ans.status || (ans.selectedOption == null ? 'unanswered' : (ans.isCorrect ? 'correct' : 'wrong'))
          };
          return signQuestionMediaLinks(baseEntry, (url) => signImageForViewer(url, viewer));
        }));

      let examMetadata = exam;
      if (exam) {
        // Resolve from batch map instead of N+1 query
        let resolvedCourseName = exam.courseName || null;
        let resolvedModuleName = exam.moduleName || null;
        if (exam.courseId && typeof exam.courseId === 'string') {
          const fc = courseMap.get(exam.courseId.trim());
          if (fc) {
            if (!resolvedCourseName) resolvedCourseName = fc.courseTitle || fc.title || null;
            if (!resolvedModuleName && exam.moduleId && Array.isArray(fc.modules)) {
              const modObj = fc.modules.find(
                (m) => m && ((m._id && m._id.toString() === exam.moduleId.toString()) || m.moduleName === exam.moduleId)
              );
              if (modObj) resolvedModuleName = modObj.moduleName || null;
            }
          }
        }
        if (exam.questions) {
          const { questions, ...restExam } = exam;
          examMetadata = {
            ...restExam,
            courseName: resolvedCourseName,
            moduleName: resolvedModuleName
          };
        } else {
          examMetadata = {
            ...exam,
            courseName: resolvedCourseName,
            moduleName: resolvedModuleName
          };
        }
        const formattedQuestions = await Promise.all((exam.questions || []).map((q) => formatQuestionWithAnswerKey(q, viewer)));

        examMetadata = {
          ...exam,
          courseName: resolvedCourseName,
          moduleName: resolvedModuleName,
          questions: formattedQuestions
        };
      }

      return {
        ...result,
        attemptNumber: result.attemptNumber || 1,
        attempts: result.attemptNumber || 1,
        examId: examMetadata,
        answers: formattedAnswers
      };
    }));

    const pagination = buildPaginationResponse(totalResults, page, limit);

    console.log('[STUDENT RESULTS DEBUG]', {
      route: req.originalUrl || req.url,
      authenticated: true,
      role: role,
      studentId: maskedStudentId,
      approved: isApproved,
      resultCount: formattedResults.length,
      '403Reason': 'none (success)',
    });

    return res.status(200).json({
      success: true,
      count: formattedResults.length,
      data: formattedResults,
      pagination
    });
  } catch (error) {
    console.error('Error fetching student test results:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch test results.',
      error: error.message
    });
  }
}


/**
 * GET /api/student/exams/:id/eligibility
 * GET /api/student/exams/:id/reattempt-eligibility
 * Checks whether the authenticated student is eligible to attempt or reattempt an exam.
 */
async function checkReattemptEligibility(req, res) {
  try {
    const examId = req.params.id || req.params.examId;
    if (!examId || !mongoose.Types.ObjectId.isValid(examId)) {
      return res.status(400).json({
        success: false,
        eligible: false,
        message: 'Invalid Exam ID format.',
        reason: 'Invalid Exam ID format.',
      });
    }

    if (!(await verifyStudentExamEligibility(req, res))) return;

    const exam = await Exam.findById(examId).lean();
    if (!exam) {
      return res.status(404).json({
        success: false,
        eligible: false,
        message: 'Exam not found.',
        reason: 'Exam not found.',
      });
    }

    const isGrandMock = normalizeTestType(exam.testType) === 'grand_mock';
    if (!isGrandMock && exam.courseId) {
      const hasCourseAccess = await verifyStudentCourseAccessAny(req.user, exam);
      if (!hasCourseAccess) {
        return res.status(403).json({
          success: false,
          eligible: false,
          message: 'You are not enrolled in the course for this test.',
          reason: 'Course access not permitted.',
        });
      }
    }

    const candidateIds = await getStudentCandidateIds(req.user);
    const completedAttempts = await TestResult.find({
      studentId: { $in: candidateIds },
      examId: exam._id,
      status: { $in: ['Completed', 'Attempted'] },
    }).sort({ attemptNumber: -1, createdAt: -1 }).lean();

    const inProgressAttempt = await TestResult.findOne({
      studentId: { $in: candidateIds },
      examId: exam._id,
      status: 'In Progress',
    }).lean();

    const totalAttempts = completedAttempts.length;
    const isReattempt = totalAttempts > 0;
    const maxAttempts = Number(exam.maxAttempts || exam.attemptLimit) || 0;

    if (maxAttempts > 0 && totalAttempts >= maxAttempts) {
      return res.status(200).json({
        success: true,
        eligible: false,
        isReattempt,
        totalAttempts,
        maxAttempts,
        attemptsRemaining: 0,
        hasInProgressAttempt: !!inProgressAttempt,
        inProgressAttemptId: inProgressAttempt?._id || null,
        latestScore: completedAttempts[0]?.score ?? null,
        bestScore: completedAttempts.length > 0 ? Math.max(...completedAttempts.map(r => (typeof r.score === 'number' ? r.score : 0))) : null,
        message: `Maximum attempts (${maxAttempts}) reached for this exam.`,
        reason: `Maximum attempts (${maxAttempts}) reached for this exam.`,
      });
    }

    const attemptsRemaining = maxAttempts > 0 ? Math.max(0, maxAttempts - totalAttempts) : null;
    const latestScore = completedAttempts[0]?.score ?? null;
    const bestScore = completedAttempts.length > 0 ? Math.max(...completedAttempts.map(r => (typeof r.score === 'number' ? r.score : 0))) : null;

    return res.status(200).json({
      success: true,
      eligible: true,
      isReattempt,
      totalAttempts,
      maxAttempts: maxAttempts > 0 ? maxAttempts : null,
      attemptsRemaining,
      hasInProgressAttempt: !!inProgressAttempt,
      inProgressAttemptId: inProgressAttempt?._id || null,
      latestScore,
      bestScore,
      message: isReattempt ? 'Eligible for reattempt.' : 'Eligible for first attempt.',
      reason: null,
    });
  } catch (error) {
    console.error('Error checking reattempt eligibility:', error);
    return res.status(500).json({
      success: false,
      eligible: false,
      message: 'Failed to check exam eligibility.',
      reason: error.message,
    });
  }
}

module.exports = {
  getStudentProfile,
  getAvailableExams,
  startExam,
  submitExam,
  getStudentResults,
  checkReattemptEligibility
};
