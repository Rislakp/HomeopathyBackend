const { isIosRenditionKey, getOriginalKeyCandidates } = require('../utils/iosRendition');
const {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const { s3Client, bucket, region, isS3Configured } = require('../config/s3');
const Course = require('../models/Course');
const Recording = require('../models/Recording');
const DemoVideo = require('../models/DemoVideo');
const Lesson = require('../models/Lesson.model');
const Student = require('../models/Student');
const { resolveStudentLessonVideoAccess } = require('../utils/studentLessonVideoAccess');
const { getS3Url, getS3KeyFromUrl } = require('../services/s3Service');
const { verifyStudentCourseAccess } = require('../utils/courseAccessHelper');
const { normalizeS3Reference, encodeSignedUrl, resolveMediaRecord, getVerifiedS3KeyForLegacyAsset, signS3Reference } = require('../utils/s3MediaSigner');
const { isCloudFrontConfigured, signCloudFrontPlaybackUrl, resolveCloudFrontPlaybackUrl } = require('../utils/cloudFrontMediaSigner');

const PART_URL_TTL_SECONDS = 900;
const MEDIA_URL_TTL_SECONDS = parseInt(process.env.S3_SIGNED_URL_EXPIRES_IN || process.env.S3_MEDIA_URL_TTL_SECONDS, 10) || 21600;
const SINGLE_UPLOAD_URL_TTL_SECONDS = 900;
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
const PDF_MAX_BYTES = 250 * 1024 * 1024;
const DOCUMENT_MAX_BYTES = 100 * 1024 * 1024;
const VIDEO_MAX_BYTES = 2 * 1024 * 1024 * 1024 * 1024;

const MEDIA_RULES = {
  image: {
    prefix: 'images',
    maxBytes: IMAGE_MAX_BYTES,
    extensions: {
      'application/pdf': new Set(['pdf']),
      'image/jpeg': new Set(['jpg', 'jpeg']),
      'image/png': new Set(['png']),
      'image/webp': new Set(['webp']),
      'image/gif': new Set(['gif']),
    },
    types: new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
  },
  pdf: {
    prefix: 'pdfs',
    maxBytes: PDF_MAX_BYTES,
    extensions: { 'application/pdf': new Set(['pdf']) },
    types: new Set(['application/pdf']),
  },
  document: {
    prefix: 'documents',
    maxBytes: DOCUMENT_MAX_BYTES,
    extensions: {
      'application/msword': new Set(['doc']),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': new Set(['docx']),
      'application/vnd.ms-powerpoint': new Set(['ppt']),
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': new Set(['pptx']),
      'application/vnd.ms-excel': new Set(['xls', 'csv']),
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': new Set(['xlsx']),
      'text/plain': new Set(['txt', 'csv']),
      'text/csv': new Set(['csv']),
      'application/zip': new Set(['zip']),
      'application/x-zip-compressed': new Set(['zip']),
      'application/vnd.rar': new Set(['rar']),
      'application/x-rar-compressed': new Set(['rar']),
      'application/x-rar': new Set(['rar']),
      'application/octet-stream': new Set(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'csv', 'zip', 'rar']),
    },
    types: new Set([
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/plain',
      'text/csv',
      'application/zip',
      'application/x-zip-compressed',
      'application/vnd.rar',
      'application/x-rar-compressed',
      'application/x-rar',
      'application/octet-stream',
    ]),
  },
};

const normalizeMediaType = (val) => {
  if (typeof val !== 'string') return '';
  const clean = val.toLowerCase().trim();
  if (clean === 'image' || clean === 'images') return 'image';
  if (clean === 'pdf' || clean === 'pdfs') return 'pdf';
  if (['document', 'documents', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'csv', 'zip', 'rar', 'attachment', 'attachments'].includes(clean)) return 'document';
  return clean;
};

const log = (action, fields = {}) => console.info(`[S3 multipart] ${action}`, fields);
const fail = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });
const cleanFileName = (name) => name.trim().replace(/^.*[\\/]/, '').normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9._-]+/g, '-')
  .replace(/-{2,}/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 160);
const validVideoKey = (key) => typeof key === 'string' && /^videos\/\d{13}-(?:[0-9a-f-]{36}-)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(key);
const validStoredKey = (key, prefix) => typeof key === 'string' && key.startsWith(`${prefix}/`) && key.length <= 1024 && !key.includes('..') && !key.includes('//') && !/[\\\r\n]/.test(key);
const validUploadId = (id) => typeof id === 'string' && id.length >= 1 && id.length <= 1024 && !/[\r\n]/.test(id);
const safeFileName = (value) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\r\n]/.test(value)) return null;
  const fileName = cleanFileName(value);
  return fileName && fileName !== '.' && fileName !== '..' ? fileName : null;
};
const validSize = (value, maxBytes) => Number.isSafeInteger(value) && value > 0 && value <= maxBytes;
const makeReference = ({ key, fileName, contentType, fileSize, duration, uploadStatus = 'uploaded', hlsConversionStatus, hlsOutputPrefix, hlsMasterUrl }) => {
  const resolvedSize = Number(fileSize) || 0;
  const numDuration = (duration !== undefined && duration !== null && !isNaN(duration) && Number(duration) > 0)
    ? Number(duration)
    : undefined;

  const isVideo = contentType?.startsWith('video/');
  const isPdf = contentType === 'application/pdf';
  const isDoc = (key && (key.startsWith('documents/') || key.startsWith('attachments/'))) || (!isVideo && !isPdf && !contentType?.startsWith('image/'));

  return {
    title: fileName,
    url: '',
    secure_url: '',
    secureUrl: '',
    fileUrl: '',
    documentUrl: '',
    path: '',
    storageProvider: 's3',
    s3Key: key,
    resourceType: isVideo ? 'video' : (isPdf ? 'pdf' : (isDoc ? 'document' : 'image')),
    resource_type: isVideo ? 'video' : (isPdf ? 'raw' : (isDoc ? 'raw' : 'image')),
    fileName,
    originalFileName: fileName,
    contentType,
    mimetype: contentType,
    fileSize: resolvedSize,
    size: resolvedSize,
    bytes: resolvedSize,
    ...(numDuration !== undefined ? { duration: numDuration, videoDuration: numDuration } : {}),
    uploadStatus,
    ...(hlsConversionStatus ? { hlsConversionStatus } : {}),
    ...(hlsOutputPrefix ? { hlsOutputPrefix } : {}),
    ...(hlsMasterUrl ? { hlsMasterUrl } : {}),
  };
};
const handleS3Error = (res, error, action) => {
  const status = Number(error.$metadata?.httpStatusCode) || 0;
  const code = error.name || error.Code || 'S3Error';
  const isSingleObject = ['object-presign', 'object-complete', 'media-access'].includes(action);
  const operationType = isSingleObject ? 'object' : 'multipart';

  console.error(`[S3 ${operationType}] ${action} failed:`, {
    action,
    code,
    status,
    hasCredentials: Boolean(
      process.env.AWS_ACCESS_KEY_ID ||
      process.env.S3_ACCESS_KEY ||
      process.env.AWS_KEY
    ),
  });

  if (code === 'CredentialsProviderError' || code === 'NoCredentials' || error.message?.includes('Could not load credentials')) {
    return fail(
      res,
      503,
      'S3 upload service is not configured',
      'CredentialsProviderError'
    );
  }
  if (status === 404 || ['NoSuchUpload', 'NotFound', 'NoSuchBucket', 'NoSuchKey'].includes(code)) {
    return fail(res, 404, isSingleObject ? 'S3 resource or bucket was not found.' : 'Multipart upload was not found.', code);
  }
  if (status === 403 || ['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch'].includes(code)) {
    return fail(res, 502, 'S3 denied the operation. Check AWS credentials, region, and bucket permissions.', code);
  }
  if (['EntityTooSmall', 'InvalidPart', 'InvalidPartOrder', 'MalformedXML'].includes(code)) {
    return fail(res, 400, 'S3 rejected the upload completion data.', code);
  }
  return fail(
    res,
    status >= 400 && status < 500 ? status : 502,
    isSingleObject ? 'S3 media request failed.' : 'S3 multipart operation failed.',
    code,
  );
};


const initiateMultipartUpload = async (req, res) => {
  const fileName = req.body?.fileName;
  const contentType = req.body?.contentType;
  const safeName = safeFileName(fileName);
  if (!safeName) return fail(res, 400, 'A valid fileName is required.');
  if (typeof contentType !== 'string' || !/^video\/[a-z0-9][a-z0-9.+-]{0,126}$/i.test(contentType)) return fail(res, 400, 'contentType must be a valid video MIME type.');
  if (contentType.toLowerCase() === 'video/webm' || safeName.toLowerCase().endsWith('.webm')) {
    return fail(res, 400, 'WEBM format is not supported for iOS/Safari playback. Please upload MP4 with H.264 video and AAC audio.');
  }
  if (req.body?.fileSize !== undefined && !validSize(req.body.fileSize, VIDEO_MAX_BYTES)) return fail(res, 400, 'fileSize must be a positive safe integer no greater than 2 TiB.');
  const key = `videos/${Date.now()}-${randomUUID()}-${safeName}`;
  try {
    const result = await s3Client.send(new CreateMultipartUploadCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000',
    }));
    if (!result.UploadId) throw new Error('S3 did not return an upload ID');
    log('initiated', { key, userId: req.user?.id });
    return res.status(201).json({
      success: true,
      uploadId: result.UploadId,
      key,
      media: makeReference({ key, fileName: safeName, contentType, fileSize: req.body?.fileSize || 0, uploadStatus: 'pending' }),
    });
  } catch (error) { return handleS3Error(res, error, 'initiate'); }
};

const partUrl = async (req, res) => {
  const { uploadId, key, partNumber } = req.body || {};
  const part = Number(partNumber);
  if (!validVideoKey(key)) return fail(res, 400, 'Invalid S3 video key.');
  if (!validUploadId(uploadId)) return fail(res, 400, 'Invalid multipart uploadId.');
  if (!Number.isInteger(part) || part < 1 || part > 10000 || String(partNumber).trim() !== String(part)) return fail(res, 400, 'partNumber must be an integer from 1 to 10000.');
  try {
    const rawUrl = await getSignedUrl(s3Client, new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: part }), { expiresIn: PART_URL_TTL_SECONDS });
    const url = encodeSignedUrl(rawUrl);
    log('part URL issued', { key, partNumber: part, userId: req.user?.id });
    return res.json({ success: true, url, partNumber: part, expiresIn: PART_URL_TTL_SECONDS });
  } catch (error) { return handleS3Error(res, error, 'part-url'); }
};

const completeMultipartUpload = async (req, res) => {
  const { uploadId, key, parts } = req.body || {};
  if (!validVideoKey(key)) return fail(res, 400, 'Invalid S3 video key.');
  if (!validUploadId(uploadId)) return fail(res, 400, 'Invalid multipart uploadId.');
  if (req.body?.fileName !== undefined && !safeFileName(req.body.fileName)) return fail(res, 400, 'Invalid fileName.');
  if (req.body?.contentType !== undefined && (typeof req.body.contentType !== 'string' || !/^video\/[a-z0-9][a-z0-9.+-]{0,126}$/i.test(req.body.contentType))) return fail(res, 400, 'Invalid video contentType.');
  if (req.body?.fileSize !== undefined && !validSize(req.body.fileSize, VIDEO_MAX_BYTES)) return fail(res, 400, 'Invalid fileSize.');
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 10000) return fail(res, 400, 'parts must contain between 1 and 10000 uploaded parts.');
  const normalized = [];
  const seen = new Set();
  for (const item of parts) {
    const partNumber = Number(item?.partNumber);
    const etag = item?.etag ?? item?.ETag;
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000 || !Number.isInteger(Number(item?.partNumber)) || typeof etag !== 'string' || !/^"?[\da-fA-F-]{16,128}"?$/.test(etag)) return fail(res, 400, 'Each part requires a valid partNumber and ETag.');
    if (seen.has(partNumber)) return fail(res, 400, 'Part numbers must be unique.');
    seen.add(partNumber);
    normalized.push({ PartNumber: partNumber, ETag: etag.startsWith('"') ? etag : `"${etag}"` });
  }
  normalized.sort((a, b) => a.PartNumber - b.PartNumber);
  try {
    const result = await s3Client.send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: normalized } }));
    const objectMetadata = await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (req.body?.fileSize !== undefined && objectMetadata.ContentLength !== req.body.fileSize) {
      console.error('[S3 multipart] completed object size did not match the declared size', { key, expected: req.body.fileSize, actual: objectMetadata.ContentLength });
      return fail(res, 400, 'Uploaded video size does not match fileSize.');
    }
    if (req.body?.contentType && String(objectMetadata.ContentType || '').toLowerCase() !== req.body.contentType.toLowerCase()) {
      console.error('[S3 multipart] completed object content type did not match the declared type', { key, expected: req.body.contentType, actual: objectMetadata.ContentType });
      return fail(res, 400, 'Uploaded video content type does not match contentType.');
    }
    log('completed', { key, partCount: normalized.length, userId: req.user?.id });
    const s3Url = getS3Url(key);
    let linkedRecording = null;
    if (req.body?.recordingId && mongoose.Types.ObjectId.isValid(req.body.recordingId)) {
      try {
        const recording = await Recording.findById(req.body.recordingId);
        if (recording) {
          recording.s3Key = key;
          recording.storageProvider = 's3';
          recording.recordedVideoUrl = s3Url;
          recording.recordingFileUrl = s3Url;
          recording.status = 'stopped';
          if (objectMetadata.ContentLength) {
            recording.bytes = objectMetadata.ContentLength;
          }
          if (req.body?.duration) {
            recording.duration = String(req.body.duration).trim();
          } else if (req.body?.videoDuration) {
            recording.duration = `${Math.round(req.body.videoDuration)} sec`;
          }
          await recording.save();
          linkedRecording = recording;
        }
      } catch (recErr) {
        console.warn('[S3 multipart] Failed to link recording to completed upload:', recErr.message);
      }
    }

    const durationVal = req.body?.duration !== undefined ? req.body.duration : req.body?.videoDuration;

    // HLS conversion is off by default: students get the seek-safe 720p _ios.mp4 instead.
    // Set HLS_AUTO_CONVERT=true to also build HLS for new uploads.
    const hlsAutoConvert = process.env.HLS_AUTO_CONVERT === 'true';
    let hlsData = null;
    if (hlsAutoConvert && (key.toLowerCase().endsWith('.mp4') || key.toLowerCase().endsWith('.webm') || key.toLowerCase().endsWith('.mov'))) {
      try {
        const { enqueueHlsConversion } = require('../services/mediaConvertService');
        hlsData = enqueueHlsConversion(key, {
          userMetadata: {
            s3Key: key,
            recordingId: req.body?.recordingId || '',
          },
        });
      } catch (hlsErr) {
        console.warn('[S3 multipart] Could not enqueue MediaConvert HLS conversion:', hlsErr.message);
      }
    }

    // Also trigger background iOS M4V conversion for uploaded videos
    if (key.toLowerCase().endsWith('.mp4') || key.toLowerCase().endsWith('.webm') || key.toLowerCase().endsWith('.mov')) {
      try {
        const { startIosRendition } = require('../services/iosMp4MediaConvertService');
        startIosRendition(key);
      } catch (convErr) {
        console.warn('[S3 multipart] Could not enqueue background M4V conversion:', convErr.message);
      }
    }

    const hlsStatus = hlsData?.status || (hlsAutoConvert ? 'PENDING' : 'NONE');
    const hlsOutputPrefix = hlsData?.hlsOutputPrefix || '';
    const hlsMasterUrl = hlsData?.hlsMasterUrl || '';

    return res.json({
      success: true,
      key,
      s3Key: key,
      storageProvider: 's3',
      location: result.Location,
      secure_url: s3Url,
      url: s3Url,
      etag: result.ETag,
      recording: linkedRecording,
      hlsConversionStatus: hlsStatus,
      hlsOutputPrefix,
      hlsMasterUrl,
      media: makeReference({
        key,
        fileName: safeFileName(req.body?.fileName) || key.split('/').pop(),
        contentType: objectMetadata.ContentType || req.body?.contentType || 'application/octet-stream',
        fileSize: objectMetadata.ContentLength || 0,
        duration: durationVal,
        hlsConversionStatus: hlsStatus,
        hlsOutputPrefix,
        hlsMasterUrl,
      }),
    });
  } catch (error) { return handleS3Error(res, error, 'complete'); }
};

const abortMultipartUpload = async (req, res) => {
  const { uploadId, key } = req.body || {};
  if (!validVideoKey(key)) return fail(res, 400, 'Invalid S3 video key.');
  if (!validUploadId(uploadId)) return fail(res, 400, 'Invalid multipart uploadId.');
  try {
    await s3Client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
    log('aborted', { key, userId: req.user?.id });
    return res.json({ success: true, key });
  } catch (error) { return handleS3Error(res, error, 'abort'); }
};

const initiateObjectUpload = async (req, res) => {
  const { contentType, fileSize } = req.body || {};
  const mediaType = normalizeMediaType(req.body?.mediaType);
  const rule = MEDIA_RULES[mediaType];
  const fileName = safeFileName(req.body?.fileName);
  if (!rule) return fail(res, 400, 'mediaType must be image, pdf, or document.');
  if (!fileName) return fail(res, 400, 'A valid fileName is required.');
  if (typeof contentType !== 'string' || !rule.types.has(contentType.toLowerCase())) {
    return fail(res, 400, `contentType is not supported for ${mediaType} uploads.`);
  }
  const extension = fileName.includes('.') ? fileName.split('.').pop().toLowerCase() : '';
  if (!rule.extensions[contentType.toLowerCase()]?.has(extension)) return fail(res, 400, 'File extension does not match contentType.');
  if (!validSize(fileSize, rule.maxBytes)) {
    return fail(res, 400, `fileSize must be between 1 byte and ${rule.maxBytes} bytes for ${mediaType} uploads.`);
  }

  const s3Ready = isS3Configured();
  const key = `${rule.prefix}/${Date.now()}-${randomUUID()}-${fileName}`;

  console.info('[S3 PRESIGN]', {
    'bucket configured': Boolean(bucket),
    'region configured': Boolean(region),
    'credentials configured': s3Ready,
    'requested key': key,
    'requested content type': contentType.toLowerCase(),
    'generated presigned URL': false,
  });

  if (!s3Ready) {
    console.error('[S3 PRESIGN] S3 upload service is not configured (missing credentials or bucket)');
    return fail(res, 503, 'S3 upload service is not configured', 'S3NotConfigured');
  }

  try {
    const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType.toLowerCase(), ContentLength: fileSize });
    const rawUrl = await getSignedUrl(s3Client, command, { expiresIn: SINGLE_UPLOAD_URL_TTL_SECONDS });
    const url = encodeSignedUrl(rawUrl);
    const media = makeReference({ key, fileName, contentType: contentType.toLowerCase(), fileSize, uploadStatus: 'pending' });
    console.info('[S3 PRESIGN]', {
      'bucket configured': Boolean(bucket),
      'region configured': Boolean(region),
      'credentials configured': true,
      'requested key': key,
      'requested content type': contentType.toLowerCase(),
      'generated presigned URL': Boolean(url),
    });
    console.info('[S3 media] upload URL issued', { mediaType, key, fileSize, userId: req.user?.id });
    return res.status(200).json({
      success: true,
      url,
      uploadUrl: url,
      presignedUrl: url,
      method: 'PUT',
      headers: { 'Content-Type': contentType.toLowerCase() },
      expiresIn: SINGLE_UPLOAD_URL_TTL_SECONDS,
      key,
      s3Key: key,
      media,
    });
  } catch (error) {
    console.info('[S3 PRESIGN]', {
      'bucket configured': Boolean(bucket),
      'region configured': Boolean(region),
      'credentials configured': s3Ready,
      'requested key': key,
      'requested content type': contentType.toLowerCase(),
      'generated presigned URL': false,
    });
    return handleS3Error(res, error, 'object-presign');
  }
};

const completeObjectUpload = async (req, res) => {
  const { key, fileName, contentType, fileSize } = req.body || {};
  const mediaType = normalizeMediaType(req.body?.mediaType);
  const rule = MEDIA_RULES[mediaType];
  if (!rule) return fail(res, 400, 'mediaType must be image, pdf, or document.');
  if (!validStoredKey(key, rule.prefix)) return fail(res, 400, 'Invalid S3 object key.');
  const safeName = safeFileName(fileName);
  if (!safeName || typeof contentType !== 'string' || !rule.types.has(contentType.toLowerCase())) return fail(res, 400, 'Valid fileName and contentType are required.');
  const extension = safeName.includes('.') ? safeName.split('.').pop().toLowerCase() : '';
  if (!rule.extensions[contentType.toLowerCase()]?.has(extension)) return fail(res, 400, 'File extension does not match contentType.');
  if (!validSize(fileSize, rule.maxBytes)) return fail(res, 400, 'Invalid fileSize.');
  try {
    const result = await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (result.ContentLength !== fileSize || String(result.ContentType || '').toLowerCase() !== contentType.toLowerCase()) {
      return fail(res, 400, 'Uploaded object size or content type does not match the initiation request.');
    }
    const media = makeReference({ key, fileName: safeName, contentType: contentType.toLowerCase(), fileSize, uploadStatus: 'uploaded' });
    console.info('[S3 media] upload verified', { mediaType, key, fileSize, userId: req.user?.id });
    // A short-lived signed link so the admin screen can show the file right away.
    // The stored reference (media) keeps url '' and the key; never save previewUrl.
    let previewUrl = '';
    try {
      const signed = await signS3Reference(media, contentType.toLowerCase());
      previewUrl = signed?.url || '';
    } catch (_) { previewUrl = ''; }
    return res.json({ success: true, key, media, previewUrl });
  } catch (error) {
    return handleS3Error(res, error, 'object-complete');
  }
};

const findStudentForMedia = async (user) => {
  if (user.studentId && mongoose.Types.ObjectId.isValid(user.studentId)) {
    const student = await Student.findById(user.studentId);
    if (student) return student;
  }
  const userId = user.id || user.userId;
  if (userId && mongoose.Types.ObjectId.isValid(userId)) {
    const student = await Student.findOne({ userId }) || await Student.findById(userId);
    if (student) return student;
  }
  return user.email ? Student.findOne({ email: user.email.toLowerCase() }) : null;
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const courseContainsMediaKey = (course, key) => {
  if (!course || !key) return false;
  const targetKey = String(key).trim();
  const getProp = (obj, prop) => {
    if (!obj) return undefined;
    if (typeof obj.get === 'function') {
      const val = obj.get(prop);
      if (val !== undefined) return val;
    }
    if (obj._doc && obj._doc[prop] !== undefined) return obj._doc[prop];
    return obj[prop];
  };

  const thumbObj = getProp(course, 'thumbnailMedia') || course.thumbnailMedia;
  const thumbKey = getProp(thumbObj, 's3Key') || getProp(thumbObj, 'key') || getS3KeyFromUrl(getProp(thumbObj, 'url'));
  if (thumbKey === targetKey) return true;
  if (getS3KeyFromUrl(getProp(course, 'thumbnail')) === targetKey) return true;
  if (getS3KeyFromUrl(getProp(course, 'bannerUrl')) === targetKey) return true;
  if (getS3KeyFromUrl(getProp(course, 'courseBanner')) === targetKey) return true;

  const modules = getProp(course, 'modules') || course.modules || [];
  const decodedTarget = (() => {
    try { return decodeURIComponent(targetKey); } catch (_) { return targetKey; }
  })();
  const targetBaseName = decodedTarget.split('/').pop().trim().toLowerCase();
  const verifiedLegacyKey = typeof getVerifiedS3KeyForLegacyAsset === 'function' ? getVerifiedS3KeyForLegacyAsset(targetKey) : null;

  for (const moduleItem of modules) {
    const lessons = getProp(moduleItem, 'lessons') || moduleItem.lessons || [];
    for (const lesson of lessons) {
      if (
        getProp(lesson, 'videoS3Key') === targetKey ||
        getProp(lesson, 's3Key') === targetKey ||
        getProp(lesson, 'm4vS3Key') === targetKey ||
        getProp(lesson, 'mp4S3Key') === targetKey
      ) return true;
      if (getS3KeyFromUrl(getProp(lesson, 'videoUrl')) === targetKey) return true;
      if (normalizeS3Reference(getProp(lesson, 'videoUrl'))?.s3Key === targetKey) return true;
      if (getS3KeyFromUrl(getProp(lesson, 'fileUrl')) === targetKey) return true;
      if (getS3KeyFromUrl(getProp(lesson, 'pdfUrl')) === targetKey) return true;
      if (getS3KeyFromUrl(getProp(lesson, 'documentUrl')) === targetKey) return true;
      if (getS3KeyFromUrl(getProp(lesson, 'url')) === targetKey) return true;
      if (getS3KeyFromUrl(getProp(lesson, 'path')) === targetKey) return true;
      const lessonVideoUrl = getProp(lesson, 'videoUrl');
      if (typeof lessonVideoUrl === 'string' && (lessonVideoUrl.includes(targetKey) || lessonVideoUrl.includes(decodedTarget))) return true;

      for (const collection of ['videoParts', 'pdfNotes', 'assignments', 'attachments']) {
        const list = getProp(lesson, collection) || lesson[collection] || [];
        for (const item of list) {
          const itemKey = getProp(item, 's3Key') ||
            getProp(item, 'm4vS3Key') ||
            getProp(item, 'mp4S3Key') ||
            getProp(item, 'key') ||
            getS3KeyFromUrl(getProp(item, 'url')) ||
            getS3KeyFromUrl(getProp(item, 'secure_url')) ||
            getS3KeyFromUrl(getProp(item, 'secureUrl')) ||
            getS3KeyFromUrl(getProp(item, 'fileUrl')) ||
            getS3KeyFromUrl(getProp(item, 'documentUrl')) ||
            getS3KeyFromUrl(getProp(item, 'path'));
          if (itemKey === targetKey || (verifiedLegacyKey && itemKey === verifiedLegacyKey)) return true;
          const itemUrl = getProp(item, 'url') || getProp(item, 'secure_url') || getProp(item, 'secureUrl');
          if (typeof itemUrl === 'string') {
            if (itemUrl.includes(targetKey) || itemUrl.includes(decodedTarget)) return true;
            try {
              if (decodeURIComponent(itemUrl).includes(decodedTarget)) return true;
            } catch (_) {}
          }
          const itemTitle = String(getProp(item, 'title') || getProp(item, 'fileName') || getProp(item, 'originalFileName') || '').trim().toLowerCase();
          if (targetBaseName && (itemTitle === targetBaseName || itemTitle === targetBaseName.replace(/\s*\(\d+\)\s*/g, ' ').replace(/\s+/g, ' ').trim())) return true;
        }
      }
    }
  }
  for (const origKey of getOriginalKeyCandidates(targetKey)) {
    if (courseContainsMediaKey(course, origKey)) return true;
  }
  return false;
};

const courseContainsS3Key = courseContainsMediaKey;

const getMediaAccessUrl = async (req, res) => {
  const courseId = req.query?.courseId || req.body?.courseId;
  const rawKey = req.query?.s3Key || req.query?.key || req.body?.s3Key || req.body?.key;
  if (typeof rawKey !== 'string' || !rawKey.trim()) return fail(res, 400, 's3Key is required.');

  // Student playback uses only video keys verified inside an enrolled course lesson.
  if ((req.user?.role || '').toLowerCase() === 'student' && /^(?:videos|live_records)\//i.test(String(rawKey).trim())) {
    try {
      const cleanStudentKey = getS3KeyFromUrl(rawKey.trim()) || rawKey.trim();
      const access = await resolveStudentLessonVideoAccess({ user: req.user, courseId, s3Key: cleanStudentKey });
      if (access.status !== 200) return fail(res, access.status, access.error);
      const { key, lesson, course: accessCourse, student: accessStudent } = access;
      try {
        const { logStudentEvent } = require('../services/activityLogService');
        const isLiveRecord = /^live_records\//i.test(String(key));
        const studentName =
          accessStudent?.name || accessStudent?.fullName || accessStudent?.email || req.user?.name || req.user?.email || 'Student';
        const courseTitle = accessCourse?.courseTitle || accessCourse?.title || '';
        const lessonTitle = lesson?.lessonTitle || lesson?.title || (isLiveRecord ? 'Live Class Recording' : 'Lesson Video');
        void logStudentEvent(req, {
          actorId: accessStudent?._id ? String(accessStudent._id) : String(req.user?.studentId || req.user?.id || ''),
          actorName: studentName,
          actorEmail: accessStudent?.email || req.user?.email || '',
          actionType: isLiveRecord ? 'live_class_viewed' : 'lesson_viewed',
          category: isLiveRecord ? 'live_class' : 'lesson_view',
          title: isLiveRecord ? 'Live recording watched' : 'Lesson viewed',
          description: courseTitle
            ? `${studentName} opened ${lessonTitle} in ${courseTitle}`
            : `${studentName} opened ${lessonTitle}`,
          dedupeWindowMs: 120000,
          dedupeKey: `${key}`,
          metadata: {
            s3Key: key,
            courseId: accessCourse?._id ? String(accessCourse._id) : '',
            courseName: courseTitle,
            lessonId: lesson?._id ? String(lesson._id) : '',
            lessonTitle,
          },
        });
      } catch (_) {}

      // Prefer the seek-safe _ios.mp4; while it is being made, report that instead
      // of handing out the original (which can freeze on seek or time out).
      const { getIosPlaybackState, PROCESSING_MESSAGE, RETRY_AFTER_SECONDS } = require('../utils/iosPlaybackState');
      const iosState = await getIosPlaybackState(key);
      if (iosState.state === 'ready') {
        return res.json({
          success: true,
          url: resolveCloudFrontPlaybackUrl(iosState.renditionKey, { expiresIn: MEDIA_URL_TTL_SECONDS }),
          s3Key: key,
          key,
          renditionKey: iosState.renditionKey,
          expiresIn: MEDIA_URL_TTL_SECONDS,
          playbackType: 'mp4',
          deliveryProvider: 'cloudfront',
        });
      }
      if (iosState.state === 'processing') {
        return res.json({
          success: true,
          url: '',
          s3Key: key,
          key,
          playbackType: 'processing',
          videoProcessing: true,
          videoStatus: 'processing',
          processingMessage: PROCESSING_MESSAGE,
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        });
      }

      const { getVerifiedHlsConversionForS3Key } = require('../services/mediaConvertService');
      let hlsInfo;
      try { hlsInfo = await getVerifiedHlsConversionForS3Key(key); } catch (_) { hlsInfo = null; }
      if (String(hlsInfo?.hlsConversionStatus || '').toUpperCase() === 'COMPLETED' && hlsInfo.videoId) {
        try {
          const { validateHlsS3Readiness } = require('../utils/hlsReadinessValidator');
          const readiness = await validateHlsS3Readiness({ s3Client, bucket, hlsInfo });
          if (readiness.ready) {
            const { attachHlsCookiesToResponse, getValidatedHlsMasterUrl } = require('../utils/cloudFrontSecurity');
            if (String(hlsInfo.originalS3Key || '') !== String(key)) throw new Error('HLS source key mismatch');
            const playlistUrl = getValidatedHlsMasterUrl(hlsInfo.hlsMasterUrl, hlsInfo.videoId);
            let cookiesAttached = false;
            try {
              cookiesAttached = attachHlsCookiesToResponse(res, hlsInfo.videoId, undefined, hlsInfo.hlsOutputPrefix);
            } catch (_) {
              cookiesAttached = false;
            }
            if (cookiesAttached) {
              return res.json({
                success: true,
                url: playlistUrl,
                hlsMasterUrl: playlistUrl,
                hlsPlaybackUrl: playlistUrl,
                s3Key: key,
                key,
                playbackType: 'hls',
                hlsConversionStatus: 'COMPLETED',
              });
            }
          } else {
            // A generated but incomplete HLS package is not advertised; use the authorized MP4 path below.
          }
        } catch (hlsErr) {
          // Persisted HLS metadata and readiness are optional; keep this student's authorized MP4 fallback.
        }
      }
      await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      const playbackUrl = resolveCloudFrontPlaybackUrl(key, { expiresIn: MEDIA_URL_TTL_SECONDS });
      return res.json({
        success: true,
        url: playbackUrl,
        s3Key: key,
        key,
        expiresIn: MEDIA_URL_TTL_SECONDS,
        playbackType: 'mp4',
        deliveryProvider: 'cloudfront',
        hlsConversionStatus: hlsInfo?.hlsConversionStatus || lesson.hlsConversionStatus || 'PENDING',
      });
    } catch (_) { return fail(res, 503, 'Media playback is temporarily unavailable.'); }
  }

  // Handle external Cloudinary URLs seamlessly
  const trimmedRawKey = rawKey.trim();
  if (trimmedRawKey.includes('cloudinary.com')) {
    return res.json({ success: true, url: trimmedRawKey, key: trimmedRawKey, s3Key: trimmedRawKey });
  }

  const isLegacyUpload = trimmedRawKey.includes('/uploads/');
  const key = getS3KeyFromUrl(trimmedRawKey) || trimmedRawKey;
  const prefix = ['videos/', 'images/', 'pdfs/', 'documents/', 'attachments/', 'live_records/', 'grand_mock_questions/', 'reviews/', 'unani_ranks/'].find((item) => typeof key === 'string' && key.startsWith(item));
  if (!isLegacyUpload && (!prefix || !validStoredKey(key, prefix.slice(0, -1)))) {
    return fail(res, 400, 'Invalid S3 media key.');
  }

  try {
    let resolvedCourse = null;
    let foundMedia = false;
    let recordingDoc = null;
    let demoVideoDoc = null;

    const role = (req.user?.role || '').toLowerCase();
    const isStaff = ['admin', 'superadmin'].includes(role);

    // 1. If courseId is explicitly provided, verify media belongs to this course
    if (courseId) {
      const courseQuery = Course.findOne({
        $or: [
          { courseId: courseId },
          ...(mongoose.Types.ObjectId.isValid(courseId) ? [{ _id: courseId }] : []),
        ],
      });
      resolvedCourse = (courseQuery && typeof courseQuery.lean === 'function')
        ? await courseQuery.lean()
        : await courseQuery;

      if (resolvedCourse && courseContainsMediaKey(resolvedCourse, key)) {
        foundMedia = true;
      }

      if (!foundMedia && resolvedCourse) {
        // Check recordings linked to this course
        const courseIdQuery = [];
        if (mongoose.Types.ObjectId.isValid(resolvedCourse._id)) {
          courseIdQuery.push({ courseId: resolvedCourse._id });
        }
        if (resolvedCourse.courseTitle) {
          courseIdQuery.push({ courseName: resolvedCourse.courseTitle });
        }
        if (courseIdQuery.length > 0) {
          recordingDoc = await Recording.findOne({
            $and: [
              { $or: courseIdQuery },
              {
                $or: [
                  { s3Key: key },
                  { recordedVideoUrl: { $regex: escapeRegex(key) } },
                  { recordingFileUrl: { $regex: escapeRegex(key) } },
                  { streamUrl: { $regex: escapeRegex(key) } },
                  { liveClassUrl: { $regex: escapeRegex(key) } },
                ],
              },
            ],
          });
          if (recordingDoc) foundMedia = true;
        }
      }

      if (!foundMedia && resolvedCourse) {
        // Check demo videos linked to this course
        const demoCourseQuery = [];
        if (resolvedCourse.courseId) {
          demoCourseQuery.push({ courseId: resolvedCourse.courseId });
        }
        if (mongoose.Types.ObjectId.isValid(resolvedCourse._id)) {
          demoCourseQuery.push({ courseRef: resolvedCourse._id });
        }
        if (demoCourseQuery.length > 0) {
          demoVideoDoc = await DemoVideo.findOne({
            $and: [
              { $or: demoCourseQuery },
              {
                $or: [
                  { s3Key: key },
                  { videoUrl: { $regex: escapeRegex(key) } },
                  { thumbnailUrl: { $regex: escapeRegex(key) } },
                ],
              },
            ],
          });
          if (demoVideoDoc) foundMedia = true;
        }
      }

      if (!foundMedia && resolvedCourse) {
        // Check standalone lessons linked to this course
        const standaloneLesson = await Lesson.findOne({
          $and: [
            { courseId: resolvedCourse.courseId },
            {
              $or: [
                { s3Key: key },
                { uploadFileOrLink: { $regex: escapeRegex(key) } },
              ],
            },
          ],
        });
        if (standaloneLesson) foundMedia = true;
      }

      if (!foundMedia) {
        return fail(res, 404, 'S3 media was not found in this course.');
      }
    } else {
      // 2. No courseId specified: search across Course, Recording, DemoVideo, and Lesson
      const decodedKey = (() => { try { return decodeURIComponent(key); } catch (_) { return key; } })();
      const verifiedKey = isLegacyUpload ? getVerifiedS3KeyForLegacyAsset(key) : null;
      const baseName = decodedKey.split('/').pop().trim();

      const searchConditions = [
        { 'thumbnailMedia.s3Key': key },
        { 'thumbnailMedia.url': { $regex: escapeRegex(key) } },
        { thumbnail: { $regex: escapeRegex(key) } },
        { bannerUrl: { $regex: escapeRegex(key) } },
        { courseBanner: { $regex: escapeRegex(key) } },
        { 'modules.lessons.videoS3Key': key },
        { 'modules.lessons.s3Key': key },
        { 'modules.lessons.videoUrl': { $regex: escapeRegex(key) } },
        { 'modules.lessons.fileUrl': { $regex: escapeRegex(key) } },
        { 'modules.lessons.pdfUrl': { $regex: escapeRegex(key) } },
        { 'modules.lessons.documentUrl': { $regex: escapeRegex(key) } },
        { 'modules.lessons.url': { $regex: escapeRegex(key) } },
        { 'modules.lessons.path': { $regex: escapeRegex(key) } },
        { 'modules.lessons.mp4S3Key': key },
        { 'modules.lessons.m4vS3Key': key },
        { 'modules.lessons.videoParts.s3Key': key },
        { 'modules.lessons.videoParts.mp4S3Key': key },
        { 'modules.lessons.videoParts.m4vS3Key': key },
        { 'modules.lessons.videoParts.url': { $regex: escapeRegex(key) } },
        { 'modules.lessons.videoParts.secure_url': { $regex: escapeRegex(key) } },
        { 'modules.lessons.videoParts.secureUrl': { $regex: escapeRegex(key) } },
        { 'modules.lessons.pdfNotes.s3Key': key },
        { 'modules.lessons.pdfNotes.url': { $regex: escapeRegex(key) } },
        { 'modules.lessons.pdfNotes.secure_url': { $regex: escapeRegex(key) } },
        { 'modules.lessons.assignments.s3Key': key },
        { 'modules.lessons.assignments.url': { $regex: escapeRegex(key) } },
        { 'modules.lessons.attachments.s3Key': key },
        { 'modules.lessons.attachments.url': { $regex: escapeRegex(key) } },
      ];

      if (isIosRenditionKey(key)) {
        for (const origKey of getOriginalKeyCandidates(key)) {
          searchConditions.push(
            { 'modules.lessons.videoS3Key': origKey },
            { 'modules.lessons.s3Key': origKey },
            { 'modules.lessons.videoParts.s3Key': origKey },
            { 'modules.lessons.videoUrl': { $regex: escapeRegex(origKey) } },
            { 'modules.lessons.videoParts.url': { $regex: escapeRegex(origKey) } },
            { 'modules.lessons.videoParts.secure_url': { $regex: escapeRegex(origKey) } },
            { 'modules.lessons.videoParts.secureUrl': { $regex: escapeRegex(origKey) } }
          );
        }
      }

      if (isLegacyUpload) {
        if (decodedKey !== key) {
          searchConditions.push({ 'modules.lessons.attachments.url': { $regex: escapeRegex(decodedKey) } });
          searchConditions.push({ 'modules.lessons.assignments.url': { $regex: escapeRegex(decodedKey) } });
          searchConditions.push({ 'modules.lessons.pdfNotes.url': { $regex: escapeRegex(decodedKey) } });
        }
        if (verifiedKey) {
          searchConditions.push({ 'modules.lessons.attachments.s3Key': verifiedKey });
          searchConditions.push({ 'modules.lessons.assignments.s3Key': verifiedKey });
          searchConditions.push({ 'modules.lessons.pdfNotes.s3Key': verifiedKey });
        }
        if (baseName) {
          searchConditions.push({ 'modules.lessons.attachments.title': { $regex: escapeRegex(baseName), $options: 'i' } });
          searchConditions.push({ 'modules.lessons.attachments.fileName': { $regex: escapeRegex(baseName), $options: 'i' } });
        }
      }

      // If requester is a student, prioritize matching against courses the student is enrolled in
      if (!isStaff) {
        const studentDoc = await findStudentForMedia(req.user || {});
        const enrolledRawIds = [];
        if (studentDoc) {
          if (Array.isArray(studentDoc.courseIds)) {
            studentDoc.courseIds.forEach((id) => { if (id) enrolledRawIds.push(String(id).trim()); });
          }
          if (studentDoc.courseId) enrolledRawIds.push(String(studentDoc.courseId).trim());
          if (studentDoc.courseRef) enrolledRawIds.push(String(studentDoc.courseRef).trim());
          if (studentDoc.course) enrolledRawIds.push(String(studentDoc.course).trim());
        }
        if (enrolledRawIds.length > 0) {
          const enrolledOr = [];
          for (const id of enrolledRawIds) {
            enrolledOr.push({ courseId: id });
            enrolledOr.push({ courseTitle: id });
            if (mongoose.Types.ObjectId.isValid(id)) {
              enrolledOr.push({ _id: new mongoose.Types.ObjectId(id) });
            }
          }
          if (enrolledOr.length > 0) {
            resolvedCourse = await Course.findOne({
              $and: [
                { $or: enrolledOr },
                { $or: searchConditions },
              ],
            });
            if (resolvedCourse && courseContainsMediaKey(resolvedCourse, key)) {
              foundMedia = true;
            }
          }
        }
      }

      if (!foundMedia) {
        resolvedCourse = await Course.findOne({
          $or: searchConditions,
        });

        if (resolvedCourse && courseContainsMediaKey(resolvedCourse, key)) {
          foundMedia = true;
        }
      }

      if (!foundMedia) {
        recordingDoc = await Recording.findOne({
          $or: [
            { s3Key: key },
            { recordedVideoUrl: { $regex: escapeRegex(key) } },
            { recordingFileUrl: { $regex: escapeRegex(key) } },
            { streamUrl: { $regex: escapeRegex(key) } },
            { liveClassUrl: { $regex: escapeRegex(key) } },
          ],
        });
        if (recordingDoc) {
          foundMedia = true;
          if (recordingDoc.courseId) {
            resolvedCourse = await Course.findById(recordingDoc.courseId);
          } else if (recordingDoc.courseName) {
            resolvedCourse = await Course.findOne({ courseTitle: recordingDoc.courseName });
          }
        }
      }

      if (!foundMedia) {
        demoVideoDoc = await DemoVideo.findOne({
          $or: [
            { s3Key: key },
            { videoUrl: { $regex: escapeRegex(key) } },
            { thumbnailUrl: { $regex: escapeRegex(key) } },
          ],
        });
        if (demoVideoDoc) {
          foundMedia = true;
          if (demoVideoDoc.courseRef) {
            resolvedCourse = await Course.findById(demoVideoDoc.courseRef);
          }
          if (!resolvedCourse && demoVideoDoc.courseId) {
            resolvedCourse = await Course.findOne({
              $or: [
                { courseId: demoVideoDoc.courseId },
                ...(mongoose.Types.ObjectId.isValid(demoVideoDoc.courseId) ? [{ _id: demoVideoDoc.courseId }] : []),
              ],
            });
          }
        }
      }

      if (!foundMedia) {
        const standaloneLesson = await Lesson.findOne({
          $or: [
            { s3Key: key },
            { uploadFileOrLink: { $regex: escapeRegex(key) } },
          ],
        });
        if (standaloneLesson) {
          foundMedia = true;
          if (standaloneLesson.courseId) {
            resolvedCourse = await Course.findOne({
              $or: [
                { courseId: standaloneLesson.courseId },
                ...(mongoose.Types.ObjectId.isValid(standaloneLesson.courseId) ? [{ _id: standaloneLesson.courseId }] : []),
              ],
            });
          }
        }
      }

      if (!foundMedia && mongoose.connection?.readyState === 1) {
        let ExamModel;
        try { ExamModel = require('../models/Exam'); } catch (_) {}
        if (ExamModel) {
          const examDoc = await ExamModel.findOne({
            $or: [
              { 'questions.imageUrl': { $regex: escapeRegex(key) } },
              { 'questions.image': { $regex: escapeRegex(key) } },
              { 'questions.questionImage': { $regex: escapeRegex(key) } },
            ],
          });
          if (examDoc) {
            foundMedia = true;
          }
        }
      }

      if (!foundMedia) {
        return fail(res, 404, 'S3 media was not found in a course or recording.');
      }
    }

    // 3. User Authorization
    if (!isStaff) {
      if (!resolvedCourse) {
        return fail(res, 403, 'Course access is required to access this media.');
      }
      const courseStatus = resolvedCourse.status ? String(resolvedCourse.status).toLowerCase() : 'published';
      if (courseStatus !== 'published') {
        return fail(res, 404, 'Course not found or not published.');
      }
      const student = await findStudentForMedia(req.user || {});
      if (!student) return fail(res, 403, 'Student profile is required to access course media.');
      const accountOk = ['Active', 'Trial'].includes(student.status) || student.isActive || student.isApproved;
      const subscriptionOk = ['Active', 'Trial'].includes(student.subscriptionStatus) || ['Active', 'VIP', 'Premium'].includes(student.subscription);
      if (!accountOk && !subscriptionOk) return fail(res, 403, 'An active or approved account is required to access course media.');
      if (student.subscriptionExpiresAt && new Date(student.subscriptionExpiresAt) < new Date()) return fail(res, 403, 'Course subscription has expired.');
      if (!await verifyStudentCourseAccess(req.user, resolvedCourse.courseId || resolvedCourse._id.toString())) {
        return fail(res, 403, 'You do not have access to this course.');
      }
    }

    // Handle legacy uploads after course verification and authorization
    if (isLegacyUpload) {
      const resolved = await resolveMediaRecord({ url: trimmedRawKey }, { course: resolvedCourse, courseId: resolvedCourse?.courseId || courseId });
      if (resolved && resolved.url && !resolved.url.includes('/uploads/')) {
        return res.json({
          success: true,
          url: resolved.url,
          key: resolved.s3Key || trimmedRawKey,
          s3Key: resolved.s3Key || trimmedRawKey,
          expiresIn: MEDIA_URL_TTL_SECONDS,
        });
      }
      console.warn('[S3 media] Legacy media resolution failure: unverified record', {
        url: trimmedRawKey,
        courseId: resolvedCourse?.courseId || courseId,
        userId: req.user?.id,
      });
      return fail(res, 404, 'This legacy document is no longer available on the server and has no verified S3 backup.');
    }

    // 4. Confirm the referenced private object still exists before issuing a URL.
    await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));

    // 5. Generate playback URL (CloudFront for video assets; CloudFront/S3 SigV4 for other media)
    let url = null;
    let deliveryProvider = 's3';

    const isVideoAsset = prefix === 'videos/' || prefix === 'live_records/' || /\.(mp4|m4v|webm|mov|m3u8)$/i.test(key);

    if (isVideoAsset) {
      url = resolveCloudFrontPlaybackUrl(key, { expiresIn: MEDIA_URL_TTL_SECONDS });
      deliveryProvider = 'cloudfront';
    } else if (isCloudFrontConfigured()) {
      try {
        url = signCloudFrontPlaybackUrl(key, { expiresIn: MEDIA_URL_TTL_SECONDS });
        deliveryProvider = 'cloudfront';
      } catch (cfErr) {
        console.warn('[S3 media] CloudFront signing failed, falling back to S3 presigned URL:', cfErr.message);
      }
    }

    if (!url) {
      let contentType = undefined;
      if (prefix === 'pdfs/') {
        contentType = 'application/pdf';
      }
      const rawUrl = await getSignedUrl(s3Client, new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ...(contentType ? { ResponseContentType: contentType, ResponseContentDisposition: 'inline' } : {}),
      }), { expiresIn: MEDIA_URL_TTL_SECONDS });
      url = encodeSignedUrl(rawUrl);
    }

    // HLS video integration: check conversion status and issue CloudFront signed cookies / URL
    let hlsResponseFields = {};
    if (prefix === 'videos/' || prefix === 'live_records/') {
      try {
        const { getHlsConversionStatus } = require('../services/mediaConvertService');
        const { attachHlsCookiesToResponse, generateHlsSignedUrl, getCloudFrontDomain, resolvePersistedHlsUrl } = require('../utils/cloudFrontSecurity');
        const { validateHlsS3Readiness } = require('../utils/hlsReadinessValidator');
        const hlsInfo = await getHlsConversionStatus(key);

        if (hlsInfo.hlsConversionStatus === 'COMPLETED' && hlsInfo.hlsMasterUrl) {
          const readiness = await validateHlsS3Readiness({ s3Client, bucket, hlsInfo });
          let cookiesAttached = false;
          try {
            cookiesAttached = readiness.ready && attachHlsCookiesToResponse(res, hlsInfo.videoId, undefined, hlsInfo.hlsOutputPrefix);
          } catch (_) {
            cookiesAttached = false;
          }
          if (cookiesAttached) {
            const signedHlsUrl = resolvePersistedHlsUrl(hlsInfo.hlsMasterUrl, hlsInfo.videoId);
            hlsResponseFields = {
              hlsMasterUrl: signedHlsUrl,
              hlsPlaybackUrl: signedHlsUrl,
              hlsOutputPrefix: hlsInfo.hlsOutputPrefix,
              hlsConversionStatus: 'COMPLETED',
              mediaConvertJobId: hlsInfo.mediaConvertJobId,
              playbackType: 'hls',
            };
          } else {
            console.warn('[S3 media] HLS readiness or cookie attachment failed, falling back to MP4:', readiness.reason || 'cookie failure');
            hlsResponseFields = {
              hlsMasterUrl: '',
              hlsConversionStatus: 'PROCESSING',
              mediaConvertJobId: hlsInfo.mediaConvertJobId,
              playbackType: 'mp4',
            };
          }
        } else if (['PROCESSING', 'PENDING'].includes(hlsInfo.hlsConversionStatus)) {
          hlsResponseFields = {
            hlsMasterUrl: '',
            hlsConversionStatus: hlsInfo.hlsConversionStatus,
            mediaConvertJobId: hlsInfo.mediaConvertJobId,
            playbackType: 'mp4',
          };
        } else if (hlsInfo.hlsConversionStatus === 'FAILED') {
          hlsResponseFields = {
            hlsMasterUrl: '',
            hlsConversionStatus: 'FAILED',
            hlsConversionError: hlsInfo.error,
            mediaConvertJobId: hlsInfo.mediaConvertJobId,
            playbackType: 'mp4',
          };
        }
      } catch (hlsCheckErr) {
        console.warn('[S3 media] HLS status resolution warning:', hlsCheckErr.message);
      }
    }

    const mediaOwnerId = resolvedCourse?.courseId || resolvedCourse?._id || recordingDoc?.courseId || recordingDoc?._id || demoVideoDoc?.courseId || 'authorized-media';
    console.info('[S3 media] access URL issued', { courseId: String(mediaOwnerId), prefix, deliveryProvider, userId: req.user?.id });
    return res.json({
      success: true,
      url,
      key,
      s3Key: key,
      expiresIn: MEDIA_URL_TTL_SECONDS,
      deliveryProvider,
      ...hlsResponseFields,
    });
  } catch (error) {
    return handleS3Error(res, error, 'media-access');
  }
};

const getVideoConversionStatus = async (req, res) => {
  const s3Key = req.query?.s3Key || req.query?.key || req.body?.s3Key;
  if (!s3Key) return fail(res, 400, 's3Key is required.');
  try {
    const { getConversionStatus } = require('../services/videoConversionService');
    const status = await getConversionStatus(s3Key);
    return res.json({ success: true, ...status });
  } catch (err) {
    return fail(res, 500, err.message);
  }
};

const retryVideoConversion = async (req, res) => {
  const s3Key = req.body?.s3Key || req.body?.key || req.query?.s3Key;
  if (!s3Key) return fail(res, 400, 's3Key is required.');
  try {
    const { startIosRendition } = require('../services/iosMp4MediaConvertService');
    const enqueued = startIosRendition(s3Key, { force: true });
    return res.json({ success: true, enqueued, s3Key });
  } catch (err) {
    return fail(res, 500, err.message);
  }
};

const batchConvertCourseVideos = async (req, res) => {
  try {
    const { startIosRendition } = require('../services/iosMp4MediaConvertService');
    const courses = await Course.find({}).lean();
    const queued = [];
    const seen = new Set();

    for (const course of courses) {
      for (const mod of course.modules || []) {
        for (const lesson of mod.lessons || []) {
          const keys = [
            lesson.s3Key,
            lesson.videoS3Key,
            ...(lesson.videoParts || []).map((vp) => vp.s3Key),
          ].filter(Boolean);

          for (const k of keys) {
            const trimmed = String(k).trim();
            if (trimmed && (trimmed.endsWith('.mp4') || trimmed.endsWith('.webm') || trimmed.endsWith('.mov')) && !seen.has(trimmed)) {
              seen.add(trimmed);
              startIosRendition(trimmed, { force: req.body?.force === true });
              queued.push(trimmed);
            }
          }
        }
      }
    }
    return res.json({ success: true, count: queued.length, queued });
  } catch (err) {
    return fail(res, 500, err.message);
  }
};



const handleMediaConvertWebhook = async (req, res) => {
  const secret = process.env.HLS_WEBHOOK_SECRET || process.env.MEDIACONVERT_WEBHOOK_SECRET;
  if (!secret && process.env.NODE_ENV === 'production') {
    return res.status(503).json({ success: false, message: 'Webhook authentication is not configured.' });
  }
  if (secret) {
    const incomingSecret =
      req.headers['x-api-key'] ||
      req.headers['x-webhook-secret'] ||
      req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const supplied = Buffer.from(String(incomingSecret || ''));
    const expected = Buffer.from(secret);
    const { timingSafeEqual } = require('crypto');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      console.warn('[MediaConvert Webhook] Unauthorized webhook attempt.');
      return res.status(401).json({ success: false, message: 'Invalid webhook secret.' });
    }
  }

  try {
    const { handleJobStateChange } = require('../services/mediaConvertService');
    const result = await handleJobStateChange(req.body);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('[MediaConvert Webhook] Processing error.');
    return res.status(500).json({ success: false, message: 'Webhook processing failed.' });
  }
};

const getMediaConvertJobStatus = async (req, res) => {
  const keyOrJobId = req.params?.keyOrJobId || req.query?.s3Key || req.query?.key || req.query?.jobId || req.body?.s3Key;
  if (!keyOrJobId) return fail(res, 400, 's3Key or jobId is required.');
  try {
    const { getHlsConversionStatus, checkMediaConvertJob } = require('../services/mediaConvertService');
    let status = await getHlsConversionStatus(keyOrJobId);
    if (['PENDING', 'PROCESSING'].includes(status.hlsConversionStatus) && status.mediaConvertJobId) {
      await checkMediaConvertJob(status.mediaConvertJobId).catch(() => {});
      status = await getHlsConversionStatus(keyOrJobId);
    }
    return res.json({ success: true, ...status });
  } catch (err) {
    return fail(res, 500, err.message);
  }
};

const retryMediaConvertJob = async (req, res) => {
  const s3Key = req.body?.s3Key || req.body?.key || req.query?.s3Key;
  if (!s3Key) return fail(res, 400, 's3Key is required.');
  try {
    const { submitHlsConversionJob } = require('../services/mediaConvertService');
    const result = await submitHlsConversionJob({ s3Key, force: true });
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, 500, err.message);
  }
};

const refreshHlsCookies = async (req, res) => {
  const courseId = req.query?.courseId || req.body?.courseId;
  const rawKey = req.query?.s3Key || req.query?.key || req.body?.s3Key || req.body?.key;
  const rawVideoId = req.query?.videoId || req.body?.videoId;

  if (!rawKey && !rawVideoId) {
    return fail(res, 400, 'Either s3Key or videoId is required.');
  }

  try {
    const { getHlsConversionStatus } = require('../services/mediaConvertService');
    const targetIdentifier = rawKey ? (getS3KeyFromUrl(String(rawKey).trim()) || String(rawKey).trim()) : String(rawVideoId).trim();
    const hlsInfo = await getHlsConversionStatus(targetIdentifier);

    if (String(hlsInfo?.hlsConversionStatus || '').toUpperCase() !== 'COMPLETED' || !hlsInfo.videoId) {
      return fail(res, 404, 'HLS media is not available or conversion is not completed.');
    }

    // Student authorization check
    if ((req.user?.role || '').toLowerCase() === 'student' && /^(?:videos|live_records)\//i.test(String(rawKey).trim())) {
      const s3KeyToCheck = hlsInfo.s3Key || (rawKey ? (getS3KeyFromUrl(String(rawKey).trim()) || String(rawKey).trim()) : null);
      if (!s3KeyToCheck) {
        return fail(res, 403, 'Cannot verify student access for this video.');
      }
      const access = await resolveStudentLessonVideoAccess({
        user: req.user,
        courseId,
        s3Key: s3KeyToCheck,
      });
      if (access.status !== 200) {
        return fail(res, access.status, access.error);
      }
    }

    // Validate readiness in S3
    const { validateHlsS3Readiness } = require('../utils/hlsReadinessValidator');
    const readiness = await validateHlsS3Readiness({ s3Client, bucket, hlsInfo });
    if (!readiness.ready) {
      return fail(res, 404, 'HLS media files are not ready in storage.');
    }

    // Attach signed cookies
    const { attachHlsCookiesToResponse, resolvePersistedHlsUrl, DEFAULT_TTL_SECONDS } = require('../utils/cloudFrontSecurity');
    let attached = false;
    try {
      attached = attachHlsCookiesToResponse(res, hlsInfo.videoId, undefined, hlsInfo.hlsOutputPrefix);
    } catch (_) {
      attached = false;
    }
    if (!attached) {
      return fail(res, 503, 'Failed to refresh CloudFront signed cookies.');
    }

    const playlistUrl = resolvePersistedHlsUrl(hlsInfo.hlsMasterUrl, hlsInfo.videoId);
    return res.json({
      success: true,
      message: 'CloudFront signed cookies refreshed successfully.',
      videoId: hlsInfo.videoId,
      hlsMasterUrl: playlistUrl,
      hlsPlaybackUrl: playlistUrl,
      playbackType: 'hls',
      expiresIn: DEFAULT_TTL_SECONDS,
    });
  } catch (error) {
    return fail(res, 500, error.message || 'Failed to refresh playback cookies.');
  }
};

module.exports = {
  refreshHlsCookies,
  handleMediaConvertWebhook,
  getMediaConvertJobStatus,
  retryMediaConvertJob,
  getVideoConversionStatus,
  retryVideoConversion,
  batchConvertCourseVideos,
  initiateMultipartUpload,
  partUrl,
  completeMultipartUpload,
  abortMultipartUpload,
  initiateObjectUpload,
  completeObjectUpload,
  getMediaAccessUrl,
  courseContainsMediaKey,
  courseContainsS3Key,
};

