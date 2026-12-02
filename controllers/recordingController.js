const { resolveCloudFrontPlaybackUrl } = require('../utils/cloudFrontMediaSigner');
const Recording = require('../models/Recording');
const Course = require('../models/Course');
const mongoose = require('mongoose');
const s3Service = require('../services/s3Service');
const {
  isCloudinaryConfigured,
  deleteCloudinaryByUrl,
  uploadBufferToCloudinary,
} = require('../config/cloudinary');
const { verifyStudentCourseAccess } = require('../utils/courseAccessHelper');
const { parsePaginationParams, buildPaginationResponse } = require('../utils/pagination');
const { normalizeS3Reference, signS3Reference } = require('../utils/s3MediaSigner');
const { logAdminEvent, logStudentEvent } = require('../services/activityLogService');

const parseDurationInSeconds = (val) => {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return isFinite(val) && val > 0 ? val : 0;
  const str = String(val).trim();
  if (!str) return 0;

  // Handle clock formats like "18:45" or "01:23:45"
  if (str.includes(':')) {
    const parts = str.split(':').map((p) => parseFloat(p.trim()));
    if (parts.some((p) => isNaN(p) || p < 0)) return 0;
    if (parts.length === 2) {
      const [min, sec] = parts;
      return (min * 60) + sec;
    }
    if (parts.length === 3) {
      const [hr, min, sec] = parts;
      return (hr * 3600) + (min * 60) + sec;
    }
  }

  // Handle unit formats like "120 sec", "120s", "2.5 min", "1 hr"
  const secMatch = str.match(/^([\d.]+)\s*(?:s|sec|secs|seconds?)$/i);
  if (secMatch) {
    const s = parseFloat(secMatch[1]);
    return isFinite(s) && s > 0 ? s : 0;
  }
  const minMatch = str.match(/^([\d.]+)\s*(?:m|min|mins|minutes?)$/i);
  if (minMatch) {
    const m = parseFloat(minMatch[1]);
    return isFinite(m) && m > 0 ? m * 60 : 0;
  }
  const hrMatch = str.match(/^([\d.]+)\s*(?:h|hr|hrs|hours?)$/i);
  if (hrMatch) {
    const h = parseFloat(hrMatch[1]);
    return isFinite(h) && h > 0 ? h * 3600 : 0;
  }

  // Numeric fallback (only if valid non-negative)
  const num = parseFloat(str);
  return isFinite(num) && num > 0 ? num : 0;
};

const findCourseByIdOrCustomId = async (id) => {
  if (!id) return null;
  return await Course.findOne({
    $or: [
      { courseId: id },
      { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
    ],
  });
};

/**
 * Helper to compute resolution quality tags and formatted string specs
 */
const calculateResolutionMetrics = (width, height, bytes, format) => {
  let resWidth = Number(width) || 0;
  let resHeight = Number(height) || 0;
  let formattedBytes = Number(bytes) || 0;

  let qualityTag = '';
  let resolutionString = '';

  if (resWidth > 0 && resHeight > 0) {
    if (resHeight >= 2160 || resWidth >= 3840) {
      qualityTag = '4K UHD';
      resolutionString = `${resWidth}x${resHeight} (4K)`;
    } else if (resHeight >= 1440 || resWidth >= 2560) {
      qualityTag = '2K QHD';
      resolutionString = `${resWidth}x${resHeight} (1440p)`;
    } else if (resHeight >= 1080 || resWidth >= 1920) {
      qualityTag = '1080p FHD';
      resolutionString = `${resWidth}x${resHeight} (1080p)`;
    } else if (resHeight >= 720 || resWidth >= 1280) {
      qualityTag = '720p HD';
      resolutionString = `${resWidth}x${resHeight} (720p)`;
    } else if (resHeight >= 480 || resWidth >= 854) {
      qualityTag = '480p SD';
      resolutionString = `${resWidth}x${resHeight} (480p)`;
    } else {
      qualityTag = `${resHeight}p`;
      resolutionString = `${resWidth}x${resHeight}`;
    }
  } else {
    // Standard default metrics fallback if dimensions omitted
    qualityTag = '1080p FHD';
    resolutionString = '1920x1080';
    resWidth = 1920;
    resHeight = 1080;
  }

  let formattedSize = '';
  if (formattedBytes > 0) {
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(formattedBytes) / Math.log(k));
    formattedSize = parseFloat((formattedBytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  } else {
    formattedSize = '';
  }

  return {
    width: resWidth,
    height: resHeight,
    bytes: formattedBytes,
    format: (format || 'mp4').toLowerCase(),
    resolution: resolutionString,
    qualityTag,
    fileSize: formattedSize,
  };
};

/**
 * Helper to sanitize video URLs: rejects restricted GCP storage links (storage.googleapis.com),
 * dummy/sample placeholder URLs, and returns clean, public HTTPS URLs (e.g. Cloudinary secure_url) or empty string.
 */
const sanitizeVideoUrl = (url) => {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();

  // Reject restricted Google Cloud Storage links, private drive links, or dummy/sample placeholder URLs
  if (
    trimmed.includes('storage.googleapis.com') ||
    trimmed.includes('storage.cloud.google.com') ||
    trimmed.includes('drive.google.com') ||
    trimmed.includes('sample-videos.com') ||
    trimmed.includes('example.com')
  ) {
    return '';
  }

  return trimmed;
};

/**
 * Extract public file URL (e.g., Cloudinary secure_url) from multer request object
 */
const extractFileUrl = (f) => {
  if (!f) return '';
  let candidate = '';
  if (f.secure_url && f.secure_url.startsWith('http')) candidate = f.secure_url;
  else if (f.url && f.url.startsWith('http')) candidate = f.url;
  else if (f.path && f.path.startsWith('http')) candidate = f.path;
  else candidate = f.secure_url || f.url || f.path || '';

  return sanitizeVideoUrl(candidate);
};

/**
 * Format a Recording document for dashboard consumption with normalized fields
 */
const formatRecordingDocument = async (rec) => {
  const course = rec.courseId;
  let courseName = rec.courseName || '';
  let moduleName = rec.moduleName || '';
  let lessonTitle = rec.lessonTitle || '';
  let customCourseId = '';
  let thumbnail = '';
  let category = '';

  if (course && typeof course === 'object') {
    if (!courseName) courseName = course.courseTitle || course.title || '';
    customCourseId = course.courseId || '';
    thumbnail = course.thumbnail || '';
    category = course.category || '';

    if (Array.isArray(course.modules) && rec.moduleId) {
      const moduleObj = course.modules.id
        ? course.modules.id(rec.moduleId)
        : course.modules.find((m) => m._id && m._id.toString() === rec.moduleId.toString());
      if (moduleObj) {
        if (!moduleName) moduleName = moduleObj.moduleName;
        if (rec.lessonId) {
          const lessonObj = moduleObj.lessons && moduleObj.lessons.id
            ? moduleObj.lessons.id(rec.lessonId)
            : (moduleObj.lessons || []).find((l) => l._id && l._id.toString() === rec.lessonId.toString());
          if (lessonObj && !lessonTitle) {
            lessonTitle = lessonObj.lessonTitle;
          }
        }
      }
    }
  }

  const streamUrl = (rec.streamUrl || rec.liveClassUrl || '').trim();
  // Ensure recordedVideoUrl is strictly clean public URL or empty string "" if pending
  const storedVideoUrl = sanitizeVideoUrl(rec.recordedVideoUrl || rec.recordingFileUrl || '');
  const recS3Key = (rec.s3Key || '').toLowerCase();
  const inferredMime = recS3Key.endsWith('.mp4') || rec.format === 'mp4'
    ? 'video/mp4'
    : (recS3Key.endsWith('.mov') || rec.format === 'mov'
      ? 'video/quicktime'
      : (recS3Key.endsWith('.webm') || rec.format === 'webm' ? 'video/webm' : 'video/mp4'));
  const s3RefCandidate = (rec.storageProvider === 's3' && rec.s3Key)
    ? { storageProvider: 's3', s3Key: rec.s3Key, contentType: inferredMime }
    : storedVideoUrl;
  const s3VideoReference = normalizeS3Reference(s3RefCandidate);
  const signedResult = s3VideoReference
    ? await signS3Reference(s3VideoReference, s3VideoReference.contentType || inferredMime)
    : null;
  // Never hand out a direct S3 link for playback; route it through CloudFront instead.
  const recordedVideoUrl = signedResult?.url ||
    (/amazonaws\.com\//i.test(storedVideoUrl) ? resolveCloudFrontPlaybackUrl(storedVideoUrl) : storedVideoUrl);

  // Calculate resolution and quality metrics
  const metrics = calculateResolutionMetrics(
    rec.width,
    rec.height,
    rec.bytes,
    rec.format
  );

  const resolvedS3Key = rec.s3Key || s3VideoReference?.s3Key || s3Service.getS3KeyFromUrl(storedVideoUrl) || '';
  const storageProvider = rec.storageProvider || (resolvedS3Key ? 's3' : (storedVideoUrl.includes('cloudinary.com') ? 'cloudinary' : ''));

  return {
    _id: rec._id,
    courseName,
    moduleName,
    lessonTitle,
    streamUrl,
    recordedVideoUrl, // "" if pending / signed S3 URL or Cloudinary URL
    recordingFileUrl: recordedVideoUrl,
    videoUrl: recordedVideoUrl,
    url: recordedVideoUrl,
    secure_url: recordedVideoUrl,
    secureUrl: recordedVideoUrl,
    fileUrl: recordedVideoUrl,
    mediaUrl: recordedVideoUrl,
    s3Key: resolvedS3Key,
    key: resolvedS3Key,
    public_id: resolvedS3Key || (rec._id ? rec._id.toString() : ''),
    storageProvider,
    status: rec.status || 'pending',
    duration: rec.duration || '',
    videoDuration: parseDurationInSeconds(rec.duration),
    width: metrics.width,
    height: metrics.height,
    bytes: metrics.bytes,
    videoBytes: metrics.bytes,
    size: metrics.bytes,
    format: metrics.format,
    resolution: rec.resolution || metrics.resolution,
    qualityTag: rec.qualityTag || metrics.qualityTag,
    fileSize: metrics.fileSize,
    // Hierarchical metadata if present
    courseId: course && course._id ? course._id : rec.courseId || null,
    customCourseId,
    thumbnail,
    category,
    moduleId: rec.moduleId || null,
    lessonId: rec.lessonId || null,
    liveClassUrl: streamUrl,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
};

/**
 * @desc    Create a new recording session entry when a lesson with "Record" flag is created
 * @route   POST /api/recordings
 * @route   POST /api/courses/:courseId/modules/:moduleId/lessons/:lessonId/recordings
 * @access  Private/Admin
 */
exports.createRecording = async (req, res) => {
  try {
    const {
      courseName,
      moduleName,
      lessonTitle,
      streamUrl,
      liveClassUrl,
      courseId: bodyCourseId,
      moduleId: bodyModuleId,
      lessonId: bodyLessonId,
      duration,
      status,
      width,
      height,
      bytes,
      format,
    } = req.body;

    const paramCourseId = req.params.courseId || bodyCourseId;
    const paramModuleId = req.params.moduleId || bodyModuleId;
    const paramLessonId = req.params.lessonId || bodyLessonId;

    const resolvedStreamUrl = (streamUrl || liveClassUrl || '').trim();
    // Validate recorded video URL if provided in body or file; default to "" if pending
    const uploadedFile = req.file || (Array.isArray(req.files) ? req.files[0] : (req.uploadedFiles ? req.uploadedFiles[0] : null));
    const initialRecordedVideoUrl = sanitizeVideoUrl(
      extractFileUrl(uploadedFile) || req.body.recordedVideoUrl || req.body.recordingFileUrl || req.body.videoUrl || req.body.secure_url || ''
    );
    const initialS3Key = req.body.s3Key || req.body.key || (uploadedFile?.s3Key) || (uploadedFile?.key) || s3Service.getS3KeyFromUrl(initialRecordedVideoUrl) || '';
    const initialStorageProvider = req.body.storageProvider || (uploadedFile?.storageProvider) || (initialS3Key ? 's3' : (initialRecordedVideoUrl.includes('cloudinary.com') ? 'cloudinary' : ''));

    let resolvedCourseName = (courseName || '').trim();
    let resolvedModuleName = (moduleName || '').trim();
    let resolvedLessonTitle = (lessonTitle || '').trim();
    let courseDoc = null;

    if (paramCourseId) {
      courseDoc = await findCourseByIdOrCustomId(paramCourseId);
      if (courseDoc) {
        if (!resolvedCourseName) resolvedCourseName = courseDoc.courseTitle;
        if (paramModuleId && mongoose.Types.ObjectId.isValid(paramModuleId)) {
          const moduleItem = courseDoc.modules.id(paramModuleId);
          if (moduleItem) {
            if (!resolvedModuleName) resolvedModuleName = moduleItem.moduleName;
            if (paramLessonId && mongoose.Types.ObjectId.isValid(paramLessonId)) {
              const lessonItem = moduleItem.lessons.id(paramLessonId);
              if (lessonItem) {
                if (!resolvedLessonTitle) resolvedLessonTitle = lessonItem.lessonTitle;
              }
            }
          }
        }
      }
    }

    const metrics = calculateResolutionMetrics(width, height, bytes, format);

    const recording = new Recording({
      courseName: resolvedCourseName,
      moduleName: resolvedModuleName,
      lessonTitle: resolvedLessonTitle,
      streamUrl: resolvedStreamUrl,
      liveClassUrl: resolvedStreamUrl,
      recordedVideoUrl: initialRecordedVideoUrl,
      recordingFileUrl: initialRecordedVideoUrl,
      s3Key: initialS3Key,
      storageProvider: initialStorageProvider,
      duration: (duration || '').trim(),
      status: status || 'pending',
      width: metrics.width,
      height: metrics.height,
      bytes: metrics.bytes,
      format: metrics.format,
      resolution: metrics.resolution,
      qualityTag: metrics.qualityTag,
      courseId: courseDoc ? courseDoc._id : (mongoose.Types.ObjectId.isValid(paramCourseId) ? paramCourseId : undefined),
      moduleId: mongoose.Types.ObjectId.isValid(paramModuleId) ? paramModuleId : undefined,
      lessonId: mongoose.Types.ObjectId.isValid(paramLessonId) ? paramLessonId : undefined,
    });

    await recording.save();

    void logAdminEvent(req, {
      actionType: 'live_class_created',
      category: 'live_class',
      title: 'Live class session created',
      description: `Scheduled/created live class "${recording.lessonTitle || 'Live session'}"${recording.courseName ? ` in ${recording.courseName}` : ''}`,
      metadata: {
        recordingId: String(recording._id),
        lessonTitle: recording.lessonTitle || '',
        courseName: recording.courseName || '',
        status: recording.status || 'pending',
      },
    });

    const formattedRecording = await formatRecordingDocument(recording);
    const activeVideoUrl = formattedRecording.recordedVideoUrl || initialRecordedVideoUrl;
    const finalKey = recording.s3Key || formattedRecording.s3Key || '';
    const publicId = finalKey || (recording._id ? recording._id.toString() : '');

    return res.status(201).json({
      success: true,
      message: 'Recording session created successfully',
      secure_url: activeVideoUrl,
      secureUrl: activeVideoUrl,
      url: activeVideoUrl,
      videoUrl: activeVideoUrl,
      fileUrl: activeVideoUrl,
      mediaUrl: activeVideoUrl,
      recordedVideoUrl: activeVideoUrl,
      recordingFileUrl: activeVideoUrl,
      public_id: publicId,
      key: finalKey,
      s3Key: finalKey,
      storageProvider: recording.storageProvider || 's3',
      data: formattedRecording,
    });
  } catch (error) {
    console.error('Create Recording Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create recording session',
      error: error.message,
    });
  }
};

/**
 * @desc    Fetch all recording documents to populate the Live Records dashboard view
 * @route   GET /api/recordings
 * @route   GET /api/live-records
 * @access  Public
 */
exports.getRecordings = async (req, res) => {
  try {
    const { parsePaginationParams, buildPaginationResponse } = require('../utils/pagination');

    let page, limit, skip;
    try {
      const parsed = parsePaginationParams(req.query, { defaultLimit: 20, maxLimit: 100 });
      page = parsed.page;
      limit = parsed.limit;
      skip = parsed.skip;
    } catch (pagErr) {
      return res.status(pagErr.statusCode || 400).json({
        success: false,
        message: pagErr.message,
      });
    }

    const filter = {};
    const query = req ? (req.query || {}) : {};
    if (query.status && query.status.toLowerCase() !== 'all') {
      filter.status = new RegExp(`^${query.status.trim()}$`, 'i');
    }
    if (query.courseId && mongoose.Types.ObjectId.isValid(query.courseId)) {
      filter.courseId = query.courseId;
    }
    if (query.search && typeof query.search === 'string' && query.search.trim()) {
      const searchStr = query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(searchStr, 'i');
      filter.$or = [
        { lessonTitle: searchRegex },
        { courseName: searchRegex },
        { moduleName: searchRegex },
      ];
    }

    // Add student authorization filter
    const isStaff = ['admin', 'superadmin'].includes((req.user?.role || '').toLowerCase());
    if (req.user && !isStaff) {
      // ── Multi-course: use all enrolled course IDs ─────────────────────────
      const { getStudentEnrolledCourseIds } = require('../utils/courseAccessHelper');
      // Build a temporary student-shaped object from JWT claims
      const enrolledSource = {
        courseIds: Array.isArray(req.user.courseIds) ? req.user.courseIds : [],
        courseId: req.user.courseId || '',
        courseRef: req.user.courseRef || null,
        course: req.user.course || '',
      };
      const { rawIds, objectIds } = getStudentEnrolledCourseIds(enrolledSource);
      const studentCourseTitle = req.user.course;

      if (rawIds.length === 0 && objectIds.length === 0 && !studentCourseTitle) {
        return res.status(200).json({
          success: true,
          message: 'Registered course could not be loaded or is not assigned to student profile.',
          data: [],
          recordings: [],
          count: 0,
          pagination: buildPaginationResponse(0, page, limit),
        });
      }

      const courseOrFilter = [];
      if (objectIds.length > 0) courseOrFilter.push({ courseId: { $in: objectIds } });
      if (rawIds.length > 0) {
        courseOrFilter.push({ courseId: { $in: rawIds } });
        const moreObjIds = rawIds
          .filter(id => mongoose.Types.ObjectId.isValid(id))
          .map(id => new mongoose.Types.ObjectId(id));
        if (moreObjIds.length > 0) courseOrFilter.push({ courseId: { $in: moreObjIds } });
      }
      if (studentCourseTitle) courseOrFilter.push({ courseName: studentCourseTitle });

      if (courseOrFilter.length > 0) {
        filter.$and = filter.$or ? [{ $or: filter.$or }, { $or: courseOrFilter }] : courseOrFilter;
        delete filter.$or;
      } else {
        return res.status(200).json({
          success: true,
          count: 0,
          data: [],
          recordings: [],
          pagination: buildPaginationResponse(0, page, limit),
        });
      }
    }

    const [total, recordings] = await Promise.all([
      Recording.countDocuments(filter),
      Recording.find(filter)
        .select('_id courseId moduleId lessonId courseName moduleName lessonTitle streamUrl recordedVideoUrl liveClassUrl recordingFileUrl duration status width height bytes format resolution qualityTag s3Key storageProvider createdAt updatedAt')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const formattedList = await Promise.all(recordings.map((rec) => formatRecordingDocument(rec)));
    const pagination = buildPaginationResponse(total, page, limit);

    return res.status(200).json({
      success: true,
      data: formattedList,
      pagination,
      count: formattedList.length,
      total: pagination.total,
      page: pagination.page,
      limit: pagination.limit,
      totalPages: pagination.totalPages,
    });
  } catch (error) {
    console.error('Get Recordings Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch recording documents',
      error: error.message,
    });
  }
};

/**
 * @desc    Fetch a single recording document by ID
 * @route   GET /api/recordings/:id
 * @access  Public
 */
exports.getRecordingById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid recording ID format' });
    }

    const query = Recording.findById(id);
    const recording = (query && typeof query.populate === 'function')
      ? await query.populate('courseId', 'courseId courseTitle thumbnail category modules')
      : await query;
    if (!recording) {
      return res.status(404).json({ success: false, message: 'Recording document not found' });
    }

    // Add student authorization filter
    if (req.user && req.user.role === 'student') {
      const Student = require('../models/Student');
      const student = await Student.findOne({ userId: req.user.id }) || await Student.findById(req.user.id);
      
      if (!student) {
        return res.status(403).json({ success: false, message: 'Student profile not found.' });
      }
      if (student.accountStatus !== 'Approved' && student.status !== 'Active') {
        return res.status(403).json({ success: false, message: 'Account is not active or approved.' });
      }
      
      const recordingCourseId = recording.courseId && typeof recording.courseId === 'object' 
        ? recording.courseId._id.toString() 
        : (recording.courseId || '').toString();
      
      const hasAccess = await verifyStudentCourseAccess(req.user, recordingCourseId);
      if (!hasAccess) {
        return res.status(403).json({ success: false, message: 'You are not authorized to access this live class.' });
      }

      void logStudentEvent(req, {
        actorId: String(student._id),
        actorName: student.name || student.email || 'Student',
        actorEmail: student.email || '',
        actionType: 'live_class_viewed',
        category: 'live_class',
        title: 'Live class watched',
        description: `${student.name || student.email || 'Student'} watched "${recording.lessonTitle || 'Live class'}"${recording.courseName ? ` in ${recording.courseName}` : ''}`,
        dedupeWindowMs: 120000,
        dedupeKey: String(recording._id),
        metadata: {
          recordingId: String(recording._id),
          lessonTitle: recording.lessonTitle || '',
          courseName: recording.courseName || '',
        },
      });
    }

    return res.status(200).json({
      success: true,
      data: await formatRecordingDocument(recording),
    });
  } catch (error) {
    console.error('Get Recording By ID Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch recording document',
      error: error.message,
    });
  }
};

/**
 * @desc    Update real-time recording status lifecycle ('recording', 'paused', 'stopped', 'idle', 'pending', 'recorded')
 * @route   PATCH /api/recordings/:id/status
 * @access  Private/Admin
 */
exports.updateRecordingStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, recordingStatus } = req.body;
    const targetStatus = (status || recordingStatus || '').toLowerCase();

    const validStatuses = ['pending', 'idle', 'recording', 'paused', 'stopped', 'recorded', 'completed'];
    if (!targetStatus || !validStatuses.includes(targetStatus)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${validStatuses.join(', ')}`,
      });
    }

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid recording ID format' });
    }

    const recording = await Recording.findById(id);
    if (!recording) {
      return res.status(404).json({ success: false, message: 'Recording document not found' });
    }

    recording.status = targetStatus;
    await recording.save();

    const popQuery = Recording.findById(id);
    const populatedRec = (popQuery && typeof popQuery.populate === 'function')
      ? await popQuery.populate('courseId', 'courseId courseTitle thumbnail category modules')
      : (await popQuery || recording);

    return res.status(200).json({
      success: true,
      message: `Recording status updated to '${targetStatus}'`,
      data: await formatRecordingDocument(populatedRec),
    });
  } catch (error) {
    console.error('Update Recording Status Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update recording status',
      error: error.message,
    });
  }
};

/**
 * @desc    Upload recorded video file blob to Cloudinary & update recording URL + status + specs
 * @route   POST /api/recordings/:id/upload
 * @access  Private/Admin
 */
exports.uploadRecordingVideo = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid recording ID format' });
    }

    const recording = await Recording.findById(id);
    if (!recording) {
      return res.status(404).json({ success: false, message: 'Recording document not found' });
    }

    const uploadedFile = req.file || (Array.isArray(req.files) ? req.files[0] : (req.uploadedFiles ? req.uploadedFiles[0] : null));
    const s3KeyFromBody = (req.body?.s3Key || req.body?.key || '').trim();
    let directUrl = sanitizeVideoUrl(req.body?.secure_url || req.body?.videoUrl || req.body?.url || req.body?.recordedVideoUrl || req.body?.recordingFileUrl || '');
    if (!directUrl && s3KeyFromBody) {
      directUrl = s3Service.getS3Url(s3KeyFromBody);
    }

    if (!uploadedFile && !directUrl) {
      return res.status(400).json({
        success: false,
        message: 'A non-empty video file upload, video URL, or s3Key is required',
      });
    }

    if (uploadedFile) {
      const fileSize = Number(uploadedFile.size || (uploadedFile.buffer ? uploadedFile.buffer.length : 0)) || 0;
      if (fileSize <= 0) {
        return res.status(400).json({
          success: false,
          message: 'The uploaded video file is empty (0 bytes). Upload aborted to prevent corrupt records.',
        });
      }
    }

    let secureUrl = '';
    let uploaded = {};

    if (uploadedFile) {
      if (s3Service.isS3Configured()) {
        uploaded = await s3Service.uploadFile(uploadedFile, 'videos', {
          originalname: uploadedFile.originalname || `recording-${id}.mp4`,
          mimetype: uploadedFile.mimetype || 'video/mp4',
        });
        secureUrl = sanitizeVideoUrl(uploaded.secure_url || uploaded.url);
      } else if (isCloudinaryConfigured()) {
        uploaded = await uploadBufferToCloudinary(
          uploadedFile,
          'live_records',
          { resource_type: 'video' }
        );
        secureUrl = sanitizeVideoUrl(uploaded.secure_url);
      } else {
        throw new Error('Neither AWS S3 nor Cloudinary is configured for recording storage.');
      }
    } else {
      secureUrl = directUrl;
      const key = s3KeyFromBody || req.body?.s3Key || req.body?.key || s3Service.getS3KeyFromUrl(directUrl) || '';
      uploaded = {
        secure_url: directUrl,
        url: directUrl,
        s3Key: key,
        key: key,
        storageProvider: req.body?.storageProvider || (key ? 's3' : (directUrl.includes('cloudinary.com') ? 'cloudinary' : '')),
      };
    }

    if (!secureUrl) {
      throw new Error('Storage service did not return a valid HTTPS media URL.');
    }
    
    // Save to req for potential cleanup in catch block
    req.uploadedSecureUrl = secureUrl;

    const resolvedKey = uploaded.s3Key || uploaded.key || s3Service.getS3KeyFromUrl(secureUrl) || '';
    const activeStorageProvider = uploaded.storageProvider || (resolvedKey ? 's3' : (secureUrl.includes('cloudinary.com') ? 'cloudinary' : ''));

    // Extract image/video dimensions & specs if present
    const width = Number(uploaded.width || req.body.width) || 1920;
    const height = Number(uploaded.height || req.body.height) || 1080;
    const bytes = Number(
      uploaded.bytes ||
      uploaded.fileSize ||
      uploaded.size ||
      req.body.bytes ||
      req.body.fileSize ||
      req.body.size ||
      (uploadedFile?.size) ||
      (uploadedFile?.buffer ? uploadedFile.buffer.length : 0)
    ) || 0;
    const format = (uploaded.format || req.body.format || 'mp4').toLowerCase();

    const metrics = calculateResolutionMetrics(width, height, bytes, format);

    recording.recordedVideoUrl = secureUrl;
    recording.recordingFileUrl = secureUrl;
    recording.s3Key = resolvedKey;
    recording.storageProvider = activeStorageProvider;
    recording.status = req.body.status || 'stopped';
    recording.width = metrics.width;
    recording.height = metrics.height;
    recording.bytes = metrics.bytes;
    recording.format = metrics.format;
    recording.resolution = metrics.resolution;
    recording.qualityTag = metrics.qualityTag;

    const durationInput = req.body.duration !== undefined ? req.body.duration : req.body.videoDuration;
    if (durationInput) {
      recording.duration = String(durationInput).trim();
    }

    await recording.save();

    // A file uploaded through this endpoint did not go through multipart upload,
    // so start its seek-safe iOS MP4 here (multipart uploads already do this).
    if (uploadedFile && activeStorageProvider === 's3' && resolvedKey) {
      try {
        const { startIosRendition } = require('../services/iosMp4MediaConvertService');
        startIosRendition(resolvedKey);
      } catch (convErr) {
        console.warn('[Recording] Could not start iOS MP4 conversion:', convErr.message);
      }
    }

    // If attached to a Course lesson, sync the recorded URL into the lesson videoUrl/videoParts
    if (recording.courseId && recording.moduleId && recording.lessonId) {
      try {
        const course = await Course.findById(recording.courseId);
        if (course) {
          const moduleItem = course.modules.id(recording.moduleId);
          if (moduleItem) {
            const lessonItem = moduleItem.lessons.id(recording.lessonId);
            if (lessonItem) {
              if (!lessonItem.videoUrl) lessonItem.videoUrl = secureUrl;
              const s3Reference = normalizeS3Reference(uploaded);
              const partBytes = metrics.bytes || 0;
              const partDur = parseDurationInSeconds(recording.duration);
              const videoPart = s3Reference || {
                title: `${lessonItem.lessonTitle} - Recorded Video`,
                url: secureUrl,
                secure_url: secureUrl,
              };
              const existingPart = lessonItem.videoParts.find((part) => (
                (s3Reference && part.s3Key === s3Reference.s3Key) || part.url === secureUrl
              ));
              if (!existingPart) {
                lessonItem.videoParts.push({
                  ...videoPart,
                  title: videoPart.title || `${lessonItem.lessonTitle} - Recorded Video`,
                  bytes: partBytes,
                  fileSize: partBytes,
                  size: partBytes,
                  duration: partDur,
                  videoDuration: partDur,
                });
              } else {
                if (partBytes > 0) {
                  existingPart.bytes = partBytes;
                  existingPart.fileSize = partBytes;
                  existingPart.size = partBytes;
                }
                if (partDur > 0) {
                  existingPart.duration = partDur;
                  existingPart.videoDuration = partDur;
                }
              }
              if (!lessonItem.videoBytes && partBytes > 0) {
                lessonItem.videoBytes = partBytes;
              }
              if (!lessonItem.videoDuration && partDur > 0) {
                lessonItem.videoDuration = partDur;
              }
              if ((!lessonItem.durationOrPages || lessonItem.durationOrPages === '0 sec') && partDur > 0) {
                lessonItem.durationOrPages = `${Math.round(partDur)} sec`;
              }
              await course.save();
            }
          }
        }
      } catch (err) {
        console.warn('Syncing course lesson video URL failed:', err.message);
      }
    }

    const query = Recording.findById(id);
    const populatedRec = (query && typeof query.populate === 'function')
      ? await query.populate('courseId', 'courseId courseTitle thumbnail category modules')
      : (await query || recording);
    const formattedRecording = await formatRecordingDocument(populatedRec || recording);

    const activeVideoUrl = formattedRecording.recordedVideoUrl || secureUrl;
    const finalKey = recording.s3Key || resolvedKey;
    const publicId = finalKey || uploaded.public_id || (recording._id ? recording._id.toString() : id);

    return res.status(200).json({
      success: true,
      message: 'Recording uploaded successfully',
      secure_url: activeVideoUrl,
      secureUrl: activeVideoUrl,
      url: activeVideoUrl,
      videoUrl: activeVideoUrl,
      fileUrl: activeVideoUrl,
      mediaUrl: activeVideoUrl,
      recordedVideoUrl: activeVideoUrl,
      recordingFileUrl: activeVideoUrl,
      public_id: publicId,
      key: finalKey,
      s3Key: finalKey,
      storageProvider: activeStorageProvider,
      bytes: metrics.bytes,
      data: formattedRecording,
    });
  } catch (error) {
    if (req.uploadedSecureUrl) {
      if (req.uploadedSecureUrl.includes('cloudinary.com')) {
        deleteCloudinaryByUrl(req.uploadedSecureUrl).catch(err => console.error('Failed to cleanup recording video on save failure:', err));
      } else if (s3Service.isS3Configured()) {
        s3Service.deleteFile(req.uploadedSecureUrl).catch(err => console.error('Failed to cleanup S3 recording video:', err));
      }
    }
    console.error('========== UPLOAD RECORDING VIDEO ERROR ==========');
    console.error('MESSAGE:', error?.message);
    console.error('STACK:', error?.stack);
    console.error('==================================================');
    return res.status(500).json({
      success: false,
      message: 'Failed to upload recorded video',
      error: error.message,
    });
  }
};

/**
 * @desc    Delete recording document from DB and remove corresponding video asset from storage
 * @route   DELETE /api/recordings/:id
 * @access  Private/Admin
 */
exports.deleteRecording = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || typeof id !== 'string') {
      return res.status(400).json({ success: false, message: 'Invalid recording ID format' });
    }

    const trimmedId = id.trim();
    const isObjectId = mongoose.Types.ObjectId.isValid(trimmedId);
    let recording = null;

    if (isObjectId) {
      // 1. Try lookup by MongoDB _id first
      recording = await Recording.findById(trimmedId);
    }

    // 2. If not found (or not an ObjectId), attempt fallback lookup by s3Key
    if (!recording) {
      recording = await Recording.findOne({ s3Key: trimmedId });
    }

    // 3. If document does not exist, return documented 404
    if (!recording) {
      return res.status(404).json({ success: false, message: 'Recording document not found' });
    }

    // 4. Clean up storage asset before removing database record
    const targetAsset = recording.s3Key || recording.recordedVideoUrl || recording.recordingFileUrl || '';
    const isS3Storage = recording.storageProvider === 's3' || (recording.s3Key && recording.s3Key.length > 0) || (typeof targetAsset === 'string' && targetAsset.includes('amazonaws.com'));

    if (isS3Storage && s3Service.isS3Configured() && targetAsset) {
      try {
        await s3Service.deleteFile(targetAsset);
      } catch (s3Err) {
        // If the S3 error indicates the object is already gone (404 / NoSuchKey), proceed with DB deletion
        const isNotFound = s3Err.name === 'NoSuchKey' || s3Err.name === 'NotFound' || s3Err.$metadata?.httpStatusCode === 404;
        if (!isNotFound) {
          console.error('[Delete Recording] S3 asset deletion failed:', s3Err.message);
          return res.status(500).json({
            success: false,
            message: 'Failed to delete S3 video asset. Recording document was not removed.',
            error: s3Err.message,
          });
        }
      }
    } else if (targetAsset && (recording.storageProvider === 'cloudinary' || (typeof targetAsset === 'string' && targetAsset.includes('cloudinary.com')))) {
      try {
        await deleteCloudinaryByUrl(targetAsset);
      } catch (cloudErr) {
        console.warn('[Delete Recording] Cloudinary cleanup warning:', cloudErr.message);
      }
    }

    // 5. Only remove MongoDB record after storage cleanup succeeds or is confirmed non-existent
    await Recording.findByIdAndDelete(recording._id);

    void logAdminEvent(req, {
      actionType: 'live_class_deleted',
      category: 'live_class',
      title: 'Live class deleted',
      description: `Deleted live recording "${recording.lessonTitle || recording._id}"`,
      metadata: {
        recordingId: String(recording._id),
        lessonTitle: recording.lessonTitle || '',
        courseName: recording.courseName || '',
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Recording deleted successfully',
      data: {
        deletedId: recording._id.toString(),
        s3Key: recording.s3Key || '',
        storageProvider: recording.storageProvider || '',
      },
    });
  } catch (error) {
    console.error('Delete Recording Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete recording document',
      error: error.message,
    });
  }
};

// Backward-compatibility export aliases for legacy route files (courseRoutes.js, adminCourseRoutes.js)
exports.getLiveRecords = exports.getRecordings;
exports.uploadRecording = exports.createRecording;
exports.getLiveRecordById = exports.getRecordingById;
exports.formatRecordingDocument = formatRecordingDocument;
exports.calculateResolutionMetrics = calculateResolutionMetrics;
exports.parseDurationInSeconds = parseDurationInSeconds;

module.exports = {
  createRecording: exports.createRecording,
  getRecordings: exports.getRecordings,
  getRecordingById: exports.getRecordingById,
  updateRecordingStatus: exports.updateRecordingStatus,
  uploadRecordingVideo: exports.uploadRecordingVideo,
  deleteRecording: exports.deleteRecording,
  getLiveRecords: exports.getRecordings,
  uploadRecording: exports.createRecording,
  getLiveRecordById: exports.getRecordingById,
  formatRecordingDocument,
  calculateResolutionMetrics,
  parseDurationInSeconds,
  ...exports,
};
