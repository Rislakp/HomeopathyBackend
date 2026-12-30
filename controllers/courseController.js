const mimeTypes = require('mime-types');
const Course = require('../models/Course');
const Student = require('../models/Student');
const mongoose = require('mongoose');
const fs = require('fs');
const path = require('path');
const { getPublicIdFromUrl, parseCloudinaryUrl, uploadBufferToCloudinary, isCloudinaryConfigured, optimizeCloudinaryUrl } = require('../config/cloudinary');
const { extractCleanNameAndExt } = require('../middleware/upload');
const memoryCache = require('../utils/cache');
const { signS3Reference, stripS3ReferenceUrls, normalizeS3Reference, resolveMediaRecord } = require('../utils/s3MediaSigner');
const { getS3KeyFromUrl } = require('../services/s3Service');
const {
  collectCourseS3Keys,
  collectModuleS3Keys,
  collectLessonS3Keys,
  safeDeleteUnreferencedS3Keys,
  safeDeleteUnreferencedCloudinaryUrls,
} = require('../utils/courseMediaRefHelper');
const { calculateCourseTotalDurationMinutes } = require('../utils/courseDurationHelper');
const VideoConversion = require('../models/VideoConversion');
const { attachVerifiedMp4Fallback, attachVerifiedM4vRendition } = require('./studentCurriculumController');
const { logAdminEvent } = require('../services/activityLogService');


const ALLOWED_VIDEO_FORMATS = ['mp4', 'mov', 'avi', 'mkv', 'flv', 'wmv', 'm4v'];
const ALLOWED_DOC_FORMATS = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'csv', 'zip', 'rar'];
const S3_RESOURCE_PREFIXES = ['videos/', 'images/', 'pdfs/', 'documents/', 'attachments/', 'live_records/'];

// Version identifier for debugging
console.log('✨ LESSON API VERSION: MIME-DEBUG-2026-09-15');

// 2. Helper to safely process file attachments without naming any local variable "mime"
const processAttachments = (filesArray) => {
  if (!filesArray || !Array.isArray(filesArray)) return [];
  return filesArray.map((f) => {
    const fileUrl = f.secure_url || f.url || '';
    const fileTitle = f.originalname || f.filename || 'Resource';
    const fileMimeType = (f.mimetype || (f.originalname ? mimeTypes.lookup(f.originalname) : '') || '').toLowerCase();
    const ext = path.extname(f.originalname || f.filename || fileUrl || '').toLowerCase().replace('.', '');
    const isVideo = fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(ext) || fileUrl.includes('/video/upload/');
    const isPdf = fileMimeType === 'application/pdf' || ext === 'pdf' || /\.pdf(?:[?#]|$)/i.test(fileUrl);
    const explicitResourceType = f.resource_type || (isVideo ? 'video' : (isPdf ? 'image' : 'auto'));

    return {
      title: fileTitle,
      url: fileUrl,
      public_id: f.public_id || (fileUrl.includes('cloudinary.com') ? (getPublicIdFromUrl(fileUrl) || '') : '') || '',
      secure_url: f.secure_url || fileUrl,
      resource_type: explicitResourceType,
      mimetype: isPdf ? 'application/pdf' : fileMimeType,
      size: Number(f.bytes || f.size || 0),
    };
  });
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id); 

const isVideoMedia = (value) => {
  if (!value || typeof value !== 'string') return false;
  const clean = value.split('?')[0].toLowerCase().trim();
  const ext = path.extname(clean).replace('.', '');
  return clean.startsWith('videos/') ||
    clean.includes('/videos/') ||
    clean.includes('/video/upload/') ||
    clean.includes('.amazonaws.com/videos/') ||
    ALLOWED_VIDEO_FORMATS.includes(ext);
};

const normalizeFileUrl = (value) => {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';

  if (/^https?:\/\//i.test(trimmed)) return trimmed;

  const normalizedPath = trimmed.replace(/\\/g, '/');
  const uploadsIndex = normalizedPath.toLowerCase().lastIndexOf('/uploads/');
  if (uploadsIndex >= 0) {
    return `/uploads/${normalizedPath.slice(uploadsIndex + '/uploads/'.length)}`;
  }
  if (normalizedPath.startsWith('/uploads/')) return normalizedPath;
  return `/uploads/${normalizedPath.replace(/^\/+/, '')}`;
};

const isValidS3MediaKey = (key, prefix) =>
  typeof key === 'string' &&
  key.startsWith(`${prefix}/`) &&
  key.length <= 1024 &&
  !key.includes('..') &&
  !key.includes('//') &&
  !/[\\\r\n]/.test(key);

const isSupportedS3ResourceKey = (key) =>
  typeof key === 'string' &&
  S3_RESOURCE_PREFIXES.some((prefix) => isValidS3MediaKey(key, prefix.slice(0, -1)));

const isStoredFileUrl = (value) =>
  typeof value === 'string' &&
  (/^https?:\/\//i.test(value.trim()) || /^\/?uploads\//i.test(value.trim()));

const isTitleOnlyUploadUrl = (url, item) => {
  if (typeof url !== 'string' || !url.trim()) return false;
  let basename = '';
  try {
    const parsed = new URL(url, 'https://local.invalid');
    if (!parsed.pathname.toLowerCase().startsWith('/uploads/')) return false;
    // URL path separators are always forward slashes, including on Windows.
    basename = decodeURIComponent(parsed.pathname.split('/').pop() || '');
  } catch (_) {
    return false;
  }
  if (!basename || path.extname(basename)) return false;
  const labels = [item?.title, item?.name, item?.fileName, item?.originalFileName, item?.filename]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim().toLowerCase());
  return labels.includes(basename.toLowerCase());
};

/**
 * Normalise a single raw resource item (string or object) into the
 * { title, url, secure_url, public_id, resource_type, mimetype, size } shape expected by resourceSchema.
 */
const toResourceObj = (item) => {
  if (!item) return null;
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return null;

    let s3Key = '';
    if (isSupportedS3ResourceKey(trimmed)) {
      s3Key = trimmed;
    } else if (trimmed.includes('.amazonaws.com/')) {
      const extractedKey = getS3KeyFromUrl(trimmed) || '';
      s3Key = isSupportedS3ResourceKey(extractedKey) ? extractedKey : '';
    }

    if (s3Key) {
      let resourceType = 'image';
      if (s3Key.startsWith('videos/')) resourceType = 'video';
      else if (s3Key.startsWith('pdfs/')) resourceType = 'pdf';
      else if (s3Key.startsWith('documents/') || s3Key.startsWith('attachments/')) resourceType = 'document';
      const fileName = path.basename(s3Key);
      return {
        title: fileName || 'Resource',
        url: '',
        secure_url: '',
        secureUrl: '',
        fileUrl: '',
        documentUrl: '',
        path: '',
        public_id: s3Key,
        resource_type: resourceType === 'pdf' || resourceType === 'document' ? 'raw' : resourceType,
        resourceType,
        mimetype: resourceType === 'video' ? 'video/mp4' : (resourceType === 'pdf' ? 'application/pdf' : (resourceType === 'document' ? 'application/octet-stream' : 'image/png')),
        size: 0,
        storageProvider: 's3',
        s3Key,
        fileName,
        originalFileName: fileName,
        contentType: resourceType === 'video' ? 'video/mp4' : (resourceType === 'pdf' ? 'application/pdf' : (resourceType === 'document' ? 'application/octet-stream' : 'image/png')),
        uploadStatus: 'uploaded',
      };
    }

    const url = isStoredFileUrl(trimmed) ? normalizeFileUrl(trimmed) : '';
    let title = trimmed;
    try {
      if (url && /^https?:\/\//i.test(url)) {
        const parsed = new URL(url);
        const name = path.basename(parsed.pathname);
        title = name ? decodeURIComponent(name) : trimmed;
      } else if (url) {
        title = decodeURIComponent(path.basename(url));
      }
    } catch (_) {
      title = trimmed;
    }

    let resourceType = '';
    const lowerUrl = url.toLowerCase();
    if (lowerUrl.includes('/video/upload/')) resourceType = 'video';
    else if (lowerUrl.includes('/raw/upload/')) resourceType = 'raw';
    else if (lowerUrl.includes('/image/upload/') || /\.pdf([?#]|$)/i.test(lowerUrl)) resourceType = 'image';

    const publicId = url.includes('cloudinary.com') ? (getPublicIdFromUrl(url) || '') : '';

    return {
      title: title.trim(),
      url: url.trim(),
      secure_url: url.trim(),
      fileUrl: url.trim(),
      documentUrl: url.trim(),
      path: url.trim(),
      public_id: publicId,
      resource_type: resourceType,
      mimetype: /\.pdf([?#]|$)/i.test(lowerUrl) ? 'application/pdf' : '',
      size: 0,
    };
  }
  if (typeof item === 'object' && !Array.isArray(item)) {
    let s3Key = String(item.s3Key || item.key || '').trim();
    if (!s3Key) {
      const rawCandidate = item.url || item.secure_url || item.secureUrl || item.fileUrl || item.path || item.mediaUrlOrPath || item.mediaUrl || '';
      if (typeof rawCandidate === 'string') {
        const candidateTrim = rawCandidate.trim();
        if (isSupportedS3ResourceKey(candidateTrim)) {
          s3Key = candidateTrim;
        } else if (candidateTrim.includes('.amazonaws.com/')) {
          const extractedKey = getS3KeyFromUrl(candidateTrim) || '';
          s3Key = isSupportedS3ResourceKey(extractedKey) ? extractedKey : '';
        }
      }
    }
    if (!isSupportedS3ResourceKey(s3Key)) s3Key = '';
    const storageProvider = String(item.storageProvider || item.storage_provider || (s3Key ? 's3' : '')).trim().toLowerCase();
    const isS3Resource = storageProvider === 's3' && !!s3Key;
    const candidateMp4Key = String(item.mp4S3Key || '').trim();
    const mp4S3Key = storageProvider === 's3' &&
      /^videos\/[a-zA-Z0-9][a-zA-Z0-9._/-]*\.mp4$/i.test(candidateMp4Key) &&
      !candidateMp4Key.includes('..') && !candidateMp4Key.includes('//') && !/[\\\r\n]/.test(candidateMp4Key)
      ? candidateMp4Key
      : '';
    const rawId = item._id || item.id;
    const resolvedId = rawId ? rawId.toString() : undefined;
    const cloudUrl = ((item.secure_url || item.secureUrl) && (item.secure_url || item.secureUrl).startsWith('http'))
      ? (item.secure_url || item.secureUrl)
      : (item.url && item.url.startsWith('http'))
        ? item.url
        : (item.path && item.path.startsWith('http'))
          ? item.path
          : null;
    const rawUrl = isS3Resource ? '' : (cloudUrl || item.url || item.secure_url || item.path || item.partUrl || item.fileUrl || item.documentUrl || item.link || item.mediaUrlOrPath || item.mediaUrl || '');
    let title = item.title || item.name || item.partTitle || item.originalname || item.filename || '';
    const candidateUrl = isStoredFileUrl(rawUrl) ? rawUrl.trim() : '';
    const url = isS3Resource || isTitleOnlyUploadUrl(candidateUrl, item)
      ? ''
      : (candidateUrl ? normalizeFileUrl(candidateUrl) : '');
    if (!title && url) {
      try {
        if (/^https?:\/\//i.test(url)) {
          const parsed = new URL(url);
          const name = path.basename(parsed.pathname);
          title = name ? decodeURIComponent(name) : 'Resource';
        } else if (typeof url === 'string') {
          title = path.basename(url) || 'Resource';
        }
      } catch (_) {
        title = 'Resource';
      }
    }

    const secureUrl = isS3Resource ? '' : ((item.secure_url && item.secure_url.startsWith('http'))
      ? item.secure_url
      : (cloudUrl || url || ''));

    let resType = item.resource_type || item.resourceType || '';
    const lowerUrl = (secureUrl || url || '').toLowerCase();
    if (!resType && lowerUrl) {
      if (lowerUrl.includes('/video/upload/')) resType = 'video';
      else if (lowerUrl.includes('/raw/upload/')) resType = 'raw';
      else if (lowerUrl.includes('/image/upload/') || /\.pdf([?#]|$)/i.test(lowerUrl)) resType = 'image';
    }

    let publicId = (item.public_id || '').trim();
    if (!publicId && lowerUrl.includes('cloudinary.com')) {
      publicId = getPublicIdFromUrl(secureUrl || url) || '';
    }

    const finalSecureUrl = (secureUrl || url || '').trim();

    return {
      ...(resolvedId ? { _id: resolvedId, id: resolvedId } : {}),
      title: (title || '').trim(),
      url: (url || '').trim(),
      secure_url: finalSecureUrl,
      secureUrl: finalSecureUrl,
      fileUrl: finalSecureUrl,
      documentUrl: finalSecureUrl,
      path: finalSecureUrl,
      public_id: publicId,
      resource_type: (resType || '').trim(),
      mimetype: (item.mimetype || (/\.pdf([?#]|$)/i.test(lowerUrl) ? 'application/pdf' : '')).trim(),
      size: typeof item.bytes === 'number' && item.bytes > 0
        ? item.bytes
        : (typeof item.fileSize === 'number' && item.fileSize > 0
          ? item.fileSize
          : (typeof item.size === 'number' && item.size > 0 ? item.size : (Number(item.bytes || item.fileSize || item.size) || 0))),
      duration: typeof item.duration === 'number' && item.duration > 0
        ? item.duration
        : (typeof item.videoDuration === 'number' && item.videoDuration > 0
          ? item.videoDuration
          : (Number(item.duration || item.videoDuration) || 0)),
      videoDuration: typeof item.duration === 'number' && item.duration > 0
        ? item.duration
        : (typeof item.videoDuration === 'number' && item.videoDuration > 0
          ? item.videoDuration
          : (Number(item.duration || item.videoDuration) || 0)),
      width: typeof item.width === 'number' ? item.width : (item.width ? Number(item.width) : null),
      height: typeof item.height === 'number' ? item.height : (item.height ? Number(item.height) : null),
      format: (item.format || '').trim(),
      bytes: typeof item.bytes === 'number' && item.bytes > 0
        ? item.bytes
        : (typeof item.fileSize === 'number' && item.fileSize > 0
          ? item.fileSize
          : (typeof item.size === 'number' && item.size > 0 ? item.size : (Number(item.bytes || item.fileSize || item.size) || 0))),
      storageProvider,
      s3Key: isS3Resource ? s3Key : '',
      mp4S3Key,
      mp4StorageProvider: mp4S3Key ? 's3' : '',
      m4vS3Key: String(item.m4vS3Key || '').trim(),
      m4vStorageProvider: String(item.m4vStorageProvider || (item.m4vS3Key ? 's3' : '')).trim(),
      m4vConversionStatus: String(item.m4vConversionStatus || 'none').trim(),
      resourceType: String(item.resourceType || resType || '').trim(),
      fileName: String(item.fileName || item.originalFileName || item.originalname || item.filename || title || '').trim(),
      originalFileName: String(item.originalFileName || item.originalname || item.fileName || item.filename || title || '').trim(),
      contentType: String(item.contentType || item.mimetype || '').trim(),
      fileSize: typeof item.fileSize === 'number' && item.fileSize > 0
        ? item.fileSize
        : (typeof item.bytes === 'number' && item.bytes > 0
          ? item.bytes
          : (typeof item.size === 'number' && item.size > 0 ? item.size : (Number(item.fileSize || item.bytes || item.size) || 0))),
      uploadStatus: String(item.uploadStatus || '').trim(),
    };
  }
  return null;
};

/**
 * Parse an incoming field value into an array of resourceSchema objects.
 * Handles: undefined/null → [], array of strings, array of objects,
 * a single string (JSON-encoded array or bare filename), a single object.
 */

/**
 * De-duplicate an array of resource objects based on public_id, secure_url, url, or title
 */
const deduplicateResourceArray = (arr) => {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  return arr.filter((item) => {
    if (!item) return false;
    const storageKey = (item.storageProvider === 's3' && item.s3Key) ? `s3:${item.s3Key}` : '';
    const urlKey = (item.secure_url || item.url || '').trim();
    const idKey = (item.public_id || item.publicId || '').trim();
    const titleKey = (item.title || item.name || '').trim();
    const key = storageKey || (idKey ? ('id:' + idKey) : (urlKey ? ('url:' + urlKey) : (titleKey ? ('title:' + titleKey) : '')));
    if (!key) return false;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Helper to compute identity key for a resource.
 * Identity is based on public_id or secure_url/url (never filename alone).
 */
const getResourceKey = (item) => {
  if (!item) return '';
  if (item.storageProvider === 's3' && item.s3Key) return `s3:${item.s3Key}`;
  const pubId = (item.public_id || item.publicId || '').trim();
  if (pubId) return `pub:${pubId}`;
  const url = (item.secure_url || item.url || '').trim();
  if (url) return `url:${url.toLowerCase()}`;
  return '';
};

const { hasStoredFile } = require('../utils/storedFile');

/**
 * Keeps resource categories independent. Explicit request categories can remove
 * a resource from another category, but file metadata never chooses pdfNotes.
 */
const sanitizeAndIsolateResourceArrays = ({
  videoParts = [],
  pdfNotes = [],
  assignments = [],
  attachments = [],
  explicitCategoryMap = new Map(),
}) => {
  let cleanVideoParts = deduplicateResourceArray(videoParts);
  let cleanPdfNotes = deduplicateResourceArray(pdfNotes);
  let cleanAssignments = deduplicateResourceArray(assignments);
  let cleanAttachments = deduplicateResourceArray(attachments);

  const allCategories = [
    { name: 'assignments', items: cleanAssignments },
    { name: 'attachments', items: cleanAttachments },
    { name: 'videoParts', items: cleanVideoParts },
    { name: 'pdfNotes', items: cleanPdfNotes },
  ];

  // Only an explicit request source may move a resource between categories.
  // GET serialization must never infer a category from a URL, extension, or MIME type.
  if (explicitCategoryMap && explicitCategoryMap.size > 0) {
    for (const category of allCategories) {
      const filteredItems = category.items.filter((item) => {
        const key = getResourceKey(item);
        const explicitCategory = key ? explicitCategoryMap.get(key) : undefined;
        return !explicitCategory || explicitCategory === category.name;
      });

      if (category.name === 'videoParts') cleanVideoParts = filteredItems;
      if (category.name === 'pdfNotes') cleanPdfNotes = filteredItems;
      if (category.name === 'assignments') cleanAssignments = filteredItems;
      if (category.name === 'attachments') cleanAttachments = filteredItems;
    }
  }

  return {
    videoParts: cleanVideoParts,
    pdfNotes: cleanPdfNotes.filter(hasStoredFile),
    assignments: cleanAssignments.filter(hasStoredFile),
    attachments: cleanAttachments.filter(hasStoredFile),
  };
};

const parseFileItems = (items) => {
  if (!items) return [];

  // Already an array — normalise every element
  if (Array.isArray(items)) {
    return items.map(toResourceObj).filter((item) => item && (item.url || item.title));
  }

  // Single string — try JSON-parse first, then treat as bare URL/filename or comma-separated
  if (typeof items === 'string') {
    const trimmed = items.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      return arr.map(toResourceObj).filter((item) => item && (item.url || item.title));
    } catch (e) {
      if (trimmed.includes(',') && trimmed.startsWith('http')) {
        return trimmed.split(',').map((s) => toResourceObj(s.trim())).filter(Boolean);
      }
      const obj = toResourceObj(trimmed);
      return obj ? [obj] : [];
    }
  }

  // Single plain object
  if (typeof items === 'object') {
    const obj = toResourceObj(items);
    return obj ? [obj] : [];
  }

  return [];
};

const findS3ThumbnailMedia = (...values) => {
  for (const value of values) {
    const media = parseFileItems(value).find((item) => item.storageProvider === 's3' && item.s3Key);
    if (media) return media;
  }
  return null;
};


/**
 * Sanitize a multi-file array (videoParts, pdfNotes, attachments).
 * Converts every element — including legacy string-indexed objects like
 * {"0":"v","1":"i"} produced by older Mongoose versions — into clean
 * { title: string, url: string } objects. Invalid items are dropped.
 */
const sanitizeFiles = (files) => {
  if (!Array.isArray(files)) return [];
  return files
    .map((f) => {
      // Handle legacy string-indexed objects where each character stored separately
      if (f && typeof f === 'object' && !Array.isArray(f)) {
        const keys = Object.keys(f).filter((k) => k !== "_id");
        const isStringIndexed = keys.length > 0 && keys.every((k) => /^\d+$/.test(k));
        if (isStringIndexed) {
          const str = keys
            .sort((a, b) => Number(a) - Number(b))
            .map((k) => f[k])
            .join("");
          return str ? toResourceObj(str) : null;
        }
        // Normal object – forward to toResourceObj for normalization
        return toResourceObj(f);
      }
      // Primitive or other – forward directly
      return toResourceObj(f);
    })
    .filter(Boolean)
    .map((item) => {
      // Remove synthetic /uploads URLs for title‑only records
      if (item && typeof item.url === "string" && item.url.startsWith("/uploads/")) {
        const isTitleOnly = isTitleOnlyUploadUrl(item.url, item);
        if (isTitleOnly) {
          item.url = "";
          item.secure_url = "";
          item.fileUrl = "";
          item.documentUrl = "";
          item.path = "";
        }
      }
      return item;
    });
};

const getBaseUrl = (req) => {
  if (process.env.BASE_URL) {
    return process.env.BASE_URL.replace(/\/+$/, '');
  }
  if (process.env.SERVER_URL) {
    return process.env.SERVER_URL.replace(/\/+$/, '');
  }
  if (req && req.get && typeof req.get === 'function' && req.get('host')) {
    const protocol = req.headers && req.headers['x-forwarded-proto']
      ? req.headers['x-forwarded-proto']
      : (req.protocol || 'https');
    return `${protocol}://${req.get('host')}`;
  }
  return 'https://homeopathybackend-1.onrender.com';
};

const toAbsoluteUrl = (urlStr, req) => {
  if (typeof urlStr !== 'string') return '';
  const trimmed = urlStr.trim();
  if (!trimmed) return '';

  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('data:')) {
    return trimmed;
  }

  const baseUrl = getBaseUrl(req);
  const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${baseUrl}${cleanPath}`;
};

const isMeetingUrlOrSlug = (val) => {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(trimmed)) return true;
  return /meet\.google\.com|zoom\.us|teams\.microsoft\.com|webex\.com/i.test(trimmed);
};

const isMediaOrRecordingUrl = (val) => {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (/\.(mp4|m4v|webm|mov|mkv|avi|ts|flv|wmv)($|\?)/i.test(trimmed)) return true;
  return (
    trimmed.includes('.amazonaws.com/') ||
    trimmed.includes('media.whitecoat.academy') ||
    trimmed.includes('cloudfront.net') ||
    trimmed.startsWith('videos/') ||
    trimmed.startsWith('courses/videos/') ||
    trimmed.startsWith('demo-videos/')
  );
};

const isValidVideoS3Key = (key) => {
  if (!key || typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (trimmed.length < 4) return false;
  if (isMeetingUrlOrSlug(trimmed)) return false;
  if (/\.(pdf|doc|docx|ppt|pptx|xls|xlsx|txt)($|\?)/i.test(trimmed)) return false;
  if (/\.(mp4|m4v|webm|mov|mkv|avi|ts|flv|wmv)($|\?)/i.test(trimmed)) return true;
  if (
    trimmed.startsWith('videos/') ||
    trimmed.startsWith('courses/videos/') ||
    trimmed.startsWith('demo-videos/')
  ) return true;
  return false;
};

/**
 * Serialize a lesson subdocument into a plain object with absolute file URLs.
 */
const serializeLesson = async (lesson, req) => {
  if (!lesson) return null;
  const canSignS3Media = ['admin', 'superadmin'].includes((req?.user?.role || '').toLowerCase());
  const sanitizeResource = async (items) => {
    const list = Array.isArray(items) ? items : (items ? [items] : []);
    return Promise.all(list.map(async (item) => {
      if (!item) return null;
      let plain = (item && typeof item.toObject === 'function')
        ? item.toObject({ virtuals: true })
        : (item && item._doc ? { ...item._doc } : (typeof item === 'object' ? { ...item } : item));
      if (typeof plain === 'string') {
        plain = toResourceObj(plain) || { title: plain, url: '' };
      } else {
        const normalized = toResourceObj(plain);
        if (normalized) plain = { ...plain, ...normalized };
      }
      let resource = plain;
      const rawResUrl = String(resource.url || resource.secure_url || resource.secureUrl || resource.fileUrl || resource.path || '').trim();
      if (rawResUrl.includes('/uploads/')) {
        const resolved = await resolveMediaRecord(resource);
        if (resolved && resolved.storageProvider === 's3' && resolved.s3Key) {
          plain = {
            ...plain,
            storageProvider: 's3',
            s3Key: resolved.s3Key,
            fileName: resolved.fileName || plain.fileName,
          };
          resource = plain;
        } else if (resolved && resolved.available === false) {
          plain.available = false;
          plain.resolutionError = resolved.resolutionError;
        }
      }
      const s3Reference = normalizeS3Reference(resource);
      const media = s3Reference
        ? canSignS3Media
          ? await signS3Reference(s3Reference, s3Reference.contentType)
          : stripS3ReferenceUrls(s3Reference)
        : resource;
      const canonicalUrl = typeof media === 'string'
        ? media
        : (media.secure_url || media.url || media.fileUrl || media.documentUrl || media.path || '');
      const absUrl = canonicalUrl ? toAbsoluteUrl(canonicalUrl, req) : '';
      if (typeof media === 'string') {
        return { title: 'Resource', url: absUrl, secure_url: absUrl, fileUrl: absUrl, documentUrl: absUrl, path: absUrl };
      }
      const rawBytes = typeof resource.bytes === 'number' && resource.bytes > 0
        ? resource.bytes
        : (typeof resource.fileSize === 'number' && resource.fileSize > 0
          ? resource.fileSize
          : (typeof resource.size === 'number' && resource.size > 0
            ? resource.size
            : (Number(resource.bytes || resource.fileSize || resource.size) || 0)));
      const partBytes = rawBytes > 0 ? rawBytes : (Number(lesson.videoBytes) > 0 ? Number(lesson.videoBytes) : 0);

      const rawDuration = typeof resource.duration === 'number' && resource.duration > 0
        ? resource.duration
        : (typeof resource.videoDuration === 'number' && resource.videoDuration > 0
          ? resource.videoDuration
          : (Number(resource.duration || resource.videoDuration) || 0));
      const partDuration = rawDuration > 0 ? rawDuration : (Number(lesson.videoDuration) > 0 ? Number(lesson.videoDuration) : 0);

const result = {
        ...plain,
        ...media,
        bytes: partBytes,
        fileSize: partBytes,
        size: partBytes,
        duration: partDuration,
        videoDuration: partDuration,
        fileName: media.fileName || media.originalFileName || media.title || resource.fileName || resource.originalFileName || resource.title || '',
        originalFileName: media.originalFileName || media.fileName || resource.originalFileName || resource.fileName || '',
        url: absUrl,
        secure_url: absUrl,
        fileUrl: absUrl,
        documentUrl: absUrl,
        path: absUrl,
      };
      // Remove synthetic /uploads URLs for title‑only resources
      if (result && typeof result.url === 'string' && isTitleOnlyUploadUrl(result.url, result)) {
        const isTitleOnly = isTitleOnlyUploadUrl(result.url, result);
        if (isTitleOnly) {
          result.url = '';
          result.secure_url = '';
          result.fileUrl = '';
          result.documentUrl = '';
          result.path = '';
        }
      }
      return result;
    })).then((items) => items.filter(Boolean));
  };

  const [rawVideoParts, rawPdfNotes, rawAssignments, rawAttachments] = await Promise.all([
    sanitizeResource(lesson.videoParts),
    sanitizeResource(lesson.pdfNotes),
    sanitizeResource(lesson.assignments),
    sanitizeResource(lesson.attachments),
  ]);

  const verifiedVideoParts = canSignS3Media
    ? await Promise.all((rawVideoParts || []).map(async (vp) => {
        const withMp4 = await attachVerifiedMp4Fallback(vp);
        return attachVerifiedM4vRendition(withMp4);
      }))
    : (rawVideoParts || []);

  const cleanVideoList = (verifiedVideoParts || []).filter((vp) => {
    if (!vp) return false;
    const url = String(vp.url || vp.secure_url || vp.fileUrl || '').trim();
    const s3Key = String(vp.s3Key || vp.key || '').trim();
    if (isMeetingUrlOrSlug(url)) return false;
    if (s3Key && !isValidVideoS3Key(s3Key)) return false;
    if (!url && !s3Key) return false;
    return true;
  });

  const isolated = {
    videoParts: cleanVideoList,
    pdfNotes: (rawPdfNotes || []).filter(hasStoredFile),
    assignments: (rawAssignments || []).filter(hasStoredFile),
    attachments: (rawAttachments || []).filter(hasStoredFile),
  };

  const primaryDoc = (isolated.pdfNotes && isolated.pdfNotes.length > 0 ? isolated.pdfNotes[0] : null) || (isolated.attachments && isolated.attachments.length > 0 ? isolated.attachments[0] : null) || (isolated.assignments && isolated.assignments.length > 0 ? isolated.assignments[0] : null);
  const primaryDocUrl = primaryDoc ? (primaryDoc.url || primaryDoc.secure_url || '') : '';
  const firstVideo = (isolated.videoParts && isolated.videoParts.length > 0) ? isolated.videoParts[0] : null;
  const firstVideoUrl = firstVideo ? (firstVideo.url || firstVideo.secure_url || '') : '';
  const s3VideoReference = normalizeS3Reference(lesson.videoUrl);
  const primaryVideoUrl = firstVideo?.storageProvider === 's3'
    ? firstVideoUrl
    : s3VideoReference
      ? canSignS3Media
        ? (await signS3Reference(s3VideoReference, s3VideoReference.contentType)).url || ''
        : ''
      : toAbsoluteUrl(lesson.videoUrl || firstVideoUrl, req);
  const primaryLessonUrl = primaryDocUrl || primaryVideoUrl || '';

  const lessonObj = (lesson && typeof lesson.toObject === 'function')
    ? lesson.toObject({ virtuals: true })
    : (lesson && lesson._doc ? { ...lesson._doc } : (typeof lesson === 'object' ? { ...lesson } : {}));

  const lessonS3Key = (lessonObj.videoS3Key || lesson.videoS3Key || lessonObj.s3Key || lesson.s3Key || firstVideo?.s3Key || '').trim();

  // If videoParts array is empty, but lesson has top-level videoS3Key or s3Key, synthesize a video part
  if (isolated.videoParts.length === 0 && lessonS3Key && isValidVideoS3Key(lessonS3Key)) {
    const rawFileName = lessonS3Key.split('/').pop() || 'Video';
    const cleanFileName = rawFileName.replace(/^\d+-([0-9a-fA-F-]+-)?/, '');
    isolated.videoParts.push({
      title: lessonObj.lessonTitle || lesson.lessonTitle || cleanFileName || 'Video Part 1',
      fileName: cleanFileName || rawFileName,
      storageProvider: 's3',
      s3Key: lessonS3Key,
      resourceType: 'video',
      contentType: 'video/mp4',
      size: lessonObj.videoBytes || lesson.videoBytes || 0,
      bytes: lessonObj.videoBytes || lesson.videoBytes || 0,
      duration: lessonObj.videoDuration || lesson.videoDuration || 0,
      uploadStatus: 'uploaded',
      url: '',
      secure_url: '',
    });
  }

  // Ensure all video parts have clean metadata and top-level s3Key/storageProvider if applicable
  isolated.videoParts = isolated.videoParts.map((vp) => {
    if (!vp) return null;
    const vpObj = (vp && typeof vp.toObject === 'function')
      ? vp.toObject({ virtuals: true })
      : (vp && vp._doc ? { ...vp._doc } : (typeof vp === 'object' ? { ...vp } : vp));
    const s3Key = String(vpObj.s3Key || vpObj.key || '').trim();
    const storageProvider = (s3Key ? 's3' : (vpObj.storageProvider || '')).trim();
    const rawFileName = String(vpObj.fileName || vpObj.originalFileName || (s3Key ? s3Key.split('/').pop() : '') || '').trim();
    const cleanFileName = rawFileName.replace(/^\d+-([0-9a-fA-F-]+-)?/, '');
    const cleanObj = {
      ...vpObj,
      title: String(vpObj.title || cleanFileName || 'Video Part').trim(),
      ...(s3Key ? {
        s3Key,
        storageProvider: storageProvider || 's3',
        fileName: cleanFileName || rawFileName || 'video.mp4',
        contentType: String(vpObj.contentType || vpObj.mimetype || 'video/mp4').trim(),
        uploadStatus: String(vpObj.uploadStatus || 'uploaded').trim(),
      } : {}),
    };
    delete cleanObj._doc;
    return cleanObj;
  }).filter(Boolean);

  const effectiveFirstVideo = (isolated.videoParts && isolated.videoParts.length > 0) ? isolated.videoParts[0] : null;
  const effectiveS3Key = (lessonS3Key && isValidVideoS3Key(lessonS3Key)) ? lessonS3Key : (effectiveFirstVideo?.s3Key && isValidVideoS3Key(effectiveFirstVideo.s3Key) ? effectiveFirstVideo.s3Key : '');
  const effectiveStorage = lessonObj.storageProvider || lesson.storageProvider || (effectiveS3Key ? 's3' : (effectiveFirstVideo?.storageProvider || ''));

  const resolvedLessonBytes = (lesson.videoBytes && Number(lesson.videoBytes) > 0)
    ? Number(lesson.videoBytes)
    : (firstVideo ? Number(firstVideo.bytes || firstVideo.fileSize || firstVideo.size) || 0 : 0);

  const resolvedLessonDuration = (lesson.videoDuration && Number(lesson.videoDuration) > 0)
    ? Number(lesson.videoDuration)
    : (firstVideo ? Number(firstVideo.duration || firstVideo.videoDuration) || 0 : 0);

  const resolvedDurationOrPages = (lesson.durationOrPages || '').trim() || (resolvedLessonDuration > 0 ? `${Math.round(resolvedLessonDuration)} sec` : '');

  return {
    _id: lessonObj._id || lesson._id,
    id: (lessonObj._id || lesson._id) ? (lessonObj._id || lesson._id).toString() : undefined,
    lessonTitle: lessonObj.lessonTitle || lesson.lessonTitle || '',
    lessonType: lessonObj.lessonType || lesson.lessonType || 'Recorded Video',
    durationOrPages: resolvedDurationOrPages,
    description: lessonObj.description || lesson.description || '',
    videoUrl: (primaryVideoUrl && !isMeetingUrlOrSlug(primaryVideoUrl)) ? primaryVideoUrl : '',
    videoPublicId: lessonObj.videoPublicId || lesson.videoPublicId || (primaryVideoUrl ? (getPublicIdFromUrl(primaryVideoUrl) || '') : ''),
    videoResourceType: lessonObj.videoResourceType || lesson.videoResourceType || 'video',
    videoDuration: resolvedLessonDuration,
    duration: resolvedLessonDuration,
    videoWidth: lessonObj.videoWidth !== undefined ? lessonObj.videoWidth : (lesson.videoWidth ?? null),
    videoHeight: lessonObj.videoHeight !== undefined ? lessonObj.videoHeight : (lesson.videoHeight ?? null),
    videoFormat: lessonObj.videoFormat || lesson.videoFormat || '',
    videoBytes: resolvedLessonBytes,
    bytes: resolvedLessonBytes,
    fileSize: resolvedLessonBytes,
    size: resolvedLessonBytes,
    fileUrl: primaryDocUrl || primaryLessonUrl,
    documentUrl: primaryDocUrl || primaryLessonUrl,
    pdfUrl: primaryDocUrl,
    path: primaryDocUrl || primaryLessonUrl,
    url: primaryDocUrl || primaryLessonUrl,
    videoParts: isolated.videoParts,
    pdfNotes: isolated.pdfNotes,
    assignments: isolated.assignments,
    attachments: isolated.attachments,
    meetingUrl: (() => {
      const raw = String(lessonObj.meetingUrl || lesson.meetingUrl || '').trim();
      return (!isMediaOrRecordingUrl(raw) && isMeetingUrlOrSlug(raw)) ? raw : '';
    })(),
    status: lessonObj.status || lesson.status || 'Published',
    accessState: lessonObj.accessState || lesson.accessState || 'unlocked',
    isLocked: Boolean(
      lessonObj.isLocked === true ||
      lesson.isLocked === true ||
      (lessonObj.accessState || lesson.accessState) === 'locked'
    ),
    unlockAt: lessonObj.unlockAt || lesson.unlockAt || null,
    storageProvider: effectiveStorage,
    s3Key: effectiveS3Key,
    videoS3Key: effectiveS3Key,
    mp4Url: firstVideo?.mp4Url,
    fallbackVideoUrl: firstVideo?.fallbackVideoUrl || firstVideo?.mp4Url,
    fallbackMp4Url: firstVideo?.fallbackVideoUrl || firstVideo?.mp4Url,
    mp4S3Key: firstVideo?.mp4S3Key || lessonObj.mp4S3Key || lesson.mp4S3Key || '',
    mp4StorageProvider: firstVideo?.mp4StorageProvider || lessonObj.mp4StorageProvider || lesson.mp4StorageProvider || '',
    m4vS3Key: firstVideo?.m4vS3Key || lessonObj.m4vS3Key || lesson.m4vS3Key || '',
    m4vStorageProvider: firstVideo?.m4vStorageProvider || lessonObj.m4vStorageProvider || lesson.m4vStorageProvider || '',
    m4vConversionStatus: firstVideo?.m4vConversionStatus || lessonObj.m4vConversionStatus || lesson.m4vConversionStatus || 'none',
    m4vUrl: firstVideo?.m4vUrl || lessonObj.m4vUrl || '',
    iosM4vUrl: firstVideo?.iosM4vUrl || firstVideo?.m4vUrl || lessonObj.iosM4vUrl || lessonObj.m4vUrl || '',
    createdAt: lessonObj.createdAt || lesson.createdAt,
    updatedAt: lessonObj.updatedAt || lesson.updatedAt,
  };
};

/**
 * Serialize a module subdocument, mapping each lesson through serializeLesson.
 */
const serializeModule = async (mod, req) => {
  if (!mod) return null;
  const modObj = (typeof mod.toObject === 'function') ? mod.toObject({ virtuals: true }) : { ...mod };
  return {
    ...modObj,
    lessons: Array.isArray(modObj.lessons)
      ? await Promise.all(modObj.lessons.map((l) => serializeLesson(l, req)))
      : [],
  };
};

/**
 * Serialize a course document with standardized absolute banner URLs and module trees.
 */
const serializeCourse = async (courseDoc, req) => {
  if (!courseDoc) return null;
  const obj = (typeof courseDoc.toObject === 'function') ? courseDoc.toObject({ virtuals: true }) : { ...courseDoc };

  let absoluteBanner;
  if (obj.thumbnailMedia?.storageProvider === 's3') {
    const canSignS3Media = ['admin', 'superadmin'].includes((req?.user?.role || '').toLowerCase());
    obj.thumbnailMedia = canSignS3Media
      ? await signS3Reference(obj.thumbnailMedia, obj.thumbnailMedia.contentType)
      : stripS3ReferenceUrls(obj.thumbnailMedia);
    absoluteBanner = obj.thumbnailMedia.url || '';
  } else {
    const rawBanner = obj.courseBanner || obj.thumbnail || obj.bannerUrl || obj.banner || obj.thumbnailUrl || obj.image || obj.imageUrl || '';
    absoluteBanner = toAbsoluteUrl(rawBanner, req);
  }

  obj.thumbnail = absoluteBanner;
  obj.bannerUrl = absoluteBanner;
  obj.courseBanner = absoluteBanner;
  obj.banner = absoluteBanner;
  obj.thumbnailUrl = absoluteBanner;
  obj.image = absoluteBanner;
  obj.imageUrl = absoluteBanner;

  if (Array.isArray(obj.modules)) {
    obj.modules = await Promise.all(obj.modules.map((mod) => serializeModule(mod, req)));
  }

  obj.totalModules = Array.isArray(obj.modules) ? obj.modules.length : (obj.modules ? obj.modules.length : 0);
  obj.totalDurationMinutes = calculateCourseTotalDurationMinutes(obj);

  return obj;
};

// Helper to handle querying by custom courseId or _id
const getQueryById = (id) => {
  if (mongoose.Types.ObjectId.isValid(id)) {
    return { _id: id };
  }
  return { courseId: id };
};

const findCourseByIdOrCustomId = async (id) => {
  return await Course.findOne({
    $or: [
      { courseId: id },
      { _id: mongoose.Types.ObjectId.isValid(id) ? id : null },
    ],
  });
};

// ==========================================
// 1. COURSES CRUD
// ==========================================

const normalizeStatus = (statusStr) => {
  if (!statusStr || typeof statusStr !== 'string') return undefined;
  const s = statusStr.trim().toLowerCase();
  if (s === 'published') return 'Published';
  if (s === 'draft') return 'Draft';
  if (s === 'archived') return 'Archived';
  return statusStr.trim();
};

const normalizeBoolean = (value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const normalized = String(value ?? '').trim().toLowerCase();
  return ['true', '1', 'yes', 'on', 'published'].includes(normalized);
};

const normalizeCoursePublicationUpdate = (updateData) => {
  if (updateData.isPublished !== undefined) {
    if (updateData.status === undefined) {
      updateData.status = normalizeBoolean(updateData.isPublished) ? 'Published' : 'Draft';
    }
    delete updateData.isPublished;
  }

  if (updateData.status !== undefined) {
    updateData.status = normalizeStatus(updateData.status) || updateData.status;
    if (updateData.status === 'Published' || updateData.status === 'Archived') updateData.isDraft = false;
    else if (updateData.status === 'Draft') updateData.isDraft = true;
  } else if (updateData.isDraft !== undefined) {
    updateData.isDraft = normalizeBoolean(updateData.isDraft);
    updateData.status = updateData.isDraft ? 'Draft' : 'Published';
  }
  return updateData;
};

exports.getCourses = async (req, res) => {
  try {
    const { parsePaginationParams, buildPaginationResponse } = require('../utils/pagination');
    const query = req.query || {};
    const fetchAll =
      String(query.all || '').toLowerCase() === 'true' ||
      String(query.limit || '').toLowerCase() === 'all';

    let page = 1;
    let limit = null;
    let skip = 0;
    if (!fetchAll) {
      try {
        const parsed = parsePaginationParams(query, { defaultLimit: 20, maxLimit: 100 });
        page = parsed.page;
        limit = parsed.limit;
        skip = parsed.skip;
      } catch (pagErr) {
        return res.status(pagErr.statusCode || 400).json({
          success: false,
          message: pagErr.message,
        });
      }
    }

    const { search, status, category } = query;
    const filter = {};

    const role = (req.user?.role || '').toLowerCase();
    const canSignS3Media = ['admin', 'superadmin'].includes(role);

    // Non-staff can ONLY see Published, non-draft courses
    if (!canSignS3Media) {
      filter.status = new RegExp('^published$', 'i');
      filter.isDraft = { $ne: true };
    } else if (status && status.trim() && status.toLowerCase() !== 'all') {
      filter.status = new RegExp(`^${status.trim()}$`, 'i');
    }

    if (category && category.trim() && category.toLowerCase() !== 'all') {
      filter.category = new RegExp(`^${category.trim()}$`, 'i');
    }

    if (search && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escaped, 'i');
      filter.$or = [
        { courseTitle: searchRegex },
        { title: searchRegex },
        { courseId: searchRegex },
        { category: searchRegex },
        { instructor: searchRegex },
      ];
    }

    const cacheKey = `courses_list_${fetchAll ? 'all' : `${page}_${limit}`}_${search || ''}_${status || ''}_${category || ''}_${canSignS3Media ? 'admin' : 'public'}`;
    const cachedData = memoryCache.get(cacheKey);
    if (cachedData) {
      return res.status(200).json(cachedData);
    }

    const publishedFilter = filter.status
      ? (filter.status.test('published') ? filter : null)
      : { ...filter, status: new RegExp('^published$', 'i') };

    const courseQuery = Course.find(filter);
    let total;
    let publishedCount = 0;
    let courses;
    const isMongooseQuery = courseQuery && typeof courseQuery.select === 'function';
    if (isMongooseQuery) {
      let listQuery = courseQuery
        .select('courseId courseTitle instructor price shortDescription duration status thumbnail thumbnailMedia bannerUrl courseBanner category modules._id modules.duration modules.durationMinutes modules.lessons.durationOrPages modules.lessons.videoDuration modules.lessons.duration createdAt updatedAt')
        .sort({ createdAt: -1 });
      if (!fetchAll) {
        listQuery = listQuery.skip(skip).limit(limit);
      }

      const [docTotal, docPublished, docCourses] = await Promise.all([
        Course.countDocuments(filter),
        publishedFilter ? Course.countDocuments(publishedFilter) : Promise.resolve(0),
        listQuery.lean(),
      ]);
      total = docTotal;
      publishedCount = docPublished;
      courses = docCourses;
    } else {
      // Keep lightweight array-returning model mocks usable without changing the Mongoose production path.
      const allCourses = await courseQuery;
      total = allCourses.length;
      publishedCount = publishedFilter
        ? allCourses.filter((c) => String(c?.status || '').toLowerCase() === 'published').length
        : 0;
      const sliced = fetchAll ? allCourses : allCourses.slice(skip, skip + limit);
      courses = sliced.map((course) => (
        course && typeof course.toObject === 'function'
          ? course.toObject({ virtuals: true })
          : course
      ));
    }

    const serialized = await Promise.all(courses.map(async (rawCourse) => {
      const course = rawCourse && typeof rawCourse.toObject === 'function' ? rawCourse.toObject() : (rawCourse || {});
      const extractRawUrl = (val) => {
        if (!val) return '';
        if (typeof val === 'string') return val;
        if (typeof val === 'object') {
          return val.secure_url || val.url || val.fileUrl || val.documentUrl || val.path || '';
        }
        return '';
      };
      let thumbnailMedia = course.thumbnailMedia;
      let absoluteBanner;
      if (thumbnailMedia?.storageProvider === 's3') {
        thumbnailMedia = canSignS3Media
          ? await signS3Reference(thumbnailMedia, thumbnailMedia.contentType)
          : stripS3ReferenceUrls(thumbnailMedia);
        absoluteBanner = thumbnailMedia.url || '';
      } else {
        const rawBanner = extractRawUrl(course.courseBanner) || extractRawUrl(course.thumbnail) || extractRawUrl(course.bannerUrl) || extractRawUrl(course.banner) || extractRawUrl(course.thumbnailUrl) || extractRawUrl(course.image) || extractRawUrl(course.imageUrl);
        const cloudinaryUrl = toAbsoluteUrl(rawBanner, req);
        absoluteBanner = isMongooseQuery ? optimizeCloudinaryUrl(cloudinaryUrl) : cloudinaryUrl;
      }
      const totalModules = Array.isArray(course.modules) ? course.modules.length : 0;
      const totalDurationMinutes = calculateCourseTotalDurationMinutes(course);
      // The list endpoint needs a count, never the curriculum array itself.
      const { modules, ...courseListFields } = course;
      return {
        ...courseListFields,
        courseId: course.courseId || rawCourse.courseId || '',
        courseTitle: course.courseTitle || rawCourse.courseTitle || '',
        thumbnailMedia,
        id: course.courseId || (course._id ? course._id.toString() : ''),
        thumbnail: absoluteBanner,
        bannerUrl: absoluteBanner,
        courseBanner: absoluteBanner,
        banner: absoluteBanner,
        thumbnailUrl: absoluteBanner,
        totalModules,
        totalDurationMinutes,
      };
    }));

    const effectiveLimit = fetchAll ? (total > 0 ? total : (serialized.length || 1)) : limit;
    const pagination = buildPaginationResponse(total, page, effectiveLimit);

    const responsePayload = {
      success: true,
      data: serialized,
      pagination: pagination,
      count: serialized.length,
      total: pagination.total,
      publishedCount,
      summary: {
        totalCourses: pagination.total,
        publishedCount,
      },
      page: pagination.page,
      limit: pagination.limit,
      totalPages: pagination.totalPages,
      hasNextPage: pagination.hasNextPage,
      hasPreviousPage: pagination.hasPreviousPage,
    };

    memoryCache.set(cacheKey, responsePayload, 30);
    return res.status(200).json(responsePayload);

  } catch (error) {
    console.error('Get Courses Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch courses',
      error: error.message,
    });
  }
};

exports.getCourseById = async (req, res) => {
  try {
    const { id } = req.params;
    const course = await findCourseByIdOrCustomId(id);

    if (!course) {
      return res.status(404).json({
        success: false,
        message: 'Course not found',
      });
    }

    const role = (req.user?.role || '').toLowerCase();
    const isStaff = ['admin', 'superadmin', 'instructor'].includes(role);
    if (!isStaff && String(course.status || '').toLowerCase() !== 'published') {
      return res.status(404).json({
        success: false,
        message: 'Course not found',
      });
    }

    const serialized = await serializeCourse(course, req);

    return res.status(200).json({
      success: true,
      data: serialized,
      course: serialized,
    });
  } catch (error) {
    console.error('Get Course By ID Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Error fetching course',
      error: error.message,
    });
  }
};

exports.createCourse = async (req, res) => {
  try {
    const {
      courseBannerfileUrlOrLink,
      courseTitle,
      title,
      instructor,
      price,
      courseDescription,
      description,
      shortDescription,
      duration,
      status,
      thumbnail,
      banner,
      bannerUrl,
      thumbnailUrl,
      image,
      imageUrl,
      courseBanner,
      thumbnailMedia,
      category,
      modules,
      isPublished,
    } = req.body;

    const actualShortDescription = shortDescription || description || courseDescription || '';

    // Extract banner URL from uploaded file if present (multipart image upload from Flutter admin)
    let uploadedBannerUrl = '';
    const uploadedFiles = [];
    if (req.file) uploadedFiles.push(req.file);
    if (req.files) {
      if (Array.isArray(req.files)) uploadedFiles.push(...req.files);
      else uploadedFiles.push(...Object.values(req.files).flat());
    }
    for (const f of uploadedFiles) {
      const mime = (f.mimetype || '').toLowerCase();
      if (mime.startsWith('image/') && f.secure_url && f.secure_url.startsWith('http')) {
        uploadedBannerUrl = f.secure_url;
        console.log(`[IMAGE UPLOAD] Course banner image received: filename="${f.originalname}", MIME="${mime}", size=${f.size || 0}, secure_url="${uploadedBannerUrl}"`);
        break;
      }
    }

    const parsedThumbnailMedia = findS3ThumbnailMedia(
      thumbnailMedia,
      courseBannerfileUrlOrLink,
      thumbnail,
      banner,
      bannerUrl,
      thumbnailUrl,
      image,
      imageUrl,
      courseBanner,
    ) || parseFileItems(thumbnailMedia)[0] || null;
    const hasS3Thumbnail = parsedThumbnailMedia?.storageProvider === 's3';
    const actualThumbnail = hasS3Thumbnail
      ? ''
      : (uploadedBannerUrl || courseBannerfileUrlOrLink || thumbnail || banner || bannerUrl || thumbnailUrl || image || imageUrl || courseBanner || '');

    if (!courseTitle && !title) {
      return res.status(400).json({ success: false, message: 'courseTitle is required' });
    }

    const formattedModules = Array.isArray(modules) ? modules.map((m) => ({
      moduleName: m.moduleName || m.moduleTitle || '',
      lessons: Array.isArray(m.lessons) ? m.lessons : [],
    })) : [];

    const newCourse = new Course({
      courseTitle: courseTitle || title,
      instructor: instructor || 'Unknown',
      price: typeof price === 'number' ? price : Number(price) || 0,
      shortDescription: actualShortDescription || '',
      duration: duration || '',
      status: normalizeStatus(status) || (isPublished === undefined ? 'Published' : (normalizeBoolean(isPublished) ? 'Published' : 'Draft')),
      thumbnail: actualThumbnail,
      bannerUrl: actualThumbnail,
      courseBanner: actualThumbnail,
      thumbnailMedia: parsedThumbnailMedia,
      category: category || 'Homeopathy',
      modules: formattedModules,
    });

    await newCourse.save();
    memoryCache.del('courses_list_');
    const serialized = await serializeCourse(newCourse, req);

    void logAdminEvent(req, {
      actionType: 'course_created',
      category: 'course',
      title: 'Course created',
      description: `Created course "${newCourse.courseTitle}" (${newCourse.status})`,
      metadata: {
        courseId: newCourse.courseId || String(newCourse._id),
        courseName: newCourse.courseTitle,
        status: newCourse.status,
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Course created successfully',
      data: serialized,
      course: serialized,
    });
  } catch (error) {
    if (uploadedBannerUrl) {
      safeDeleteUnreferencedCloudinaryUrls([uploadedBannerUrl]).catch(err => console.error('Failed safe cleanup for uploaded banner:', err));
    }
    console.error('Create Course Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while creating course',
      error: error.message,
    });
  }
};

exports.updateCourse = async (req, res) => {
  try {
    const { id } = req.params;
    const query = getQueryById(id);
    const updateData = { ...req.body };

    normalizeCoursePublicationUpdate(updateData);

    const s3ThumbnailMedia = findS3ThumbnailMedia(
      updateData.thumbnailMedia,
      updateData.courseBannerfileUrlOrLink,
      updateData.thumbnail,
      updateData.banner,
      updateData.bannerUrl,
      updateData.thumbnailUrl,
      updateData.image,
      updateData.imageUrl,
      updateData.courseBanner,
    );
    if (s3ThumbnailMedia) updateData.thumbnailMedia = s3ThumbnailMedia;
    else if (updateData.thumbnailMedia !== undefined) updateData.thumbnailMedia = parseFileItems(updateData.thumbnailMedia)[0] || null;
    const hasS3Thumbnail = updateData.thumbnailMedia?.storageProvider === 's3';

    delete updateData.courseId; // Prevent mutating auto-generated courseId

    if (updateData.title !== undefined) {
      updateData.courseTitle = updateData.title;
      delete updateData.title;
    }
    if (updateData.description !== undefined) {
      updateData.shortDescription = updateData.description;
      delete updateData.description;
    }

    if (!updateData.shortDescription) {
      if (updateData.description) updateData.shortDescription = updateData.description;
      else if (updateData.courseDescription) updateData.shortDescription = updateData.courseDescription;
    }

    const bannerVal = hasS3Thumbnail
      ? ''
      : (updateData.courseBannerfileUrlOrLink || updateData.thumbnail || updateData.banner || updateData.bannerUrl || updateData.thumbnailUrl || updateData.image || updateData.imageUrl || updateData.courseBanner);

    if (hasS3Thumbnail) {
      updateData.thumbnail = '';
      updateData.bannerUrl = '';
      updateData.courseBanner = '';
      delete updateData.banner;
      delete updateData.thumbnailUrl;
      delete updateData.image;
      delete updateData.imageUrl;
      delete updateData.courseBannerfileUrlOrLink;
    }

    // Extract banner URL from uploaded file if present (multipart image upload from Flutter admin)
    let uploadedBannerUrl = '';
    const uploadedFiles = [];
    if (req.file) uploadedFiles.push(req.file);
    if (req.files) {
      if (Array.isArray(req.files)) uploadedFiles.push(...req.files);
      else uploadedFiles.push(...Object.values(req.files).flat());
    }
    for (const f of uploadedFiles) {
      const mime = (f.mimetype || '').toLowerCase();
      if (mime.startsWith('image/') && f.secure_url && f.secure_url.startsWith('http')) {
        uploadedBannerUrl = f.secure_url;
        console.log(`[IMAGE UPLOAD] Course banner update image received: filename="${f.originalname}", MIME="${mime}", size=${f.size || 0}, secure_url="${uploadedBannerUrl}"`);
        break;
      }
    }

    const effectiveBanner = hasS3Thumbnail ? '' : (uploadedBannerUrl || bannerVal);
    
    // Check if we are replacing an existing banner
    const oldCourse = await Course.findOne(query);
    if (!oldCourse) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }
    const oldBanner = oldCourse.courseBanner || oldCourse.thumbnail || oldCourse.bannerUrl;

    const shouldDeleteOldBanner = Boolean(oldBanner && oldBanner.includes('cloudinary.com') && (hasS3Thumbnail || (effectiveBanner && effectiveBanner !== oldBanner)));
    if (effectiveBanner && oldBanner && effectiveBanner !== oldBanner) {
      updateData.thumbnail = effectiveBanner;
      updateData.bannerUrl = effectiveBanner;
      updateData.courseBanner = effectiveBanner;
    } else if (effectiveBanner) {
      updateData.thumbnail = effectiveBanner;
      updateData.bannerUrl = effectiveBanner;
      updateData.courseBanner = effectiveBanner;
    }

    const updatedCourse = await Course.findOneAndUpdate(query, updateData, { new: true, runValidators: true });
    if (shouldDeleteOldBanner) {
      safeDeleteUnreferencedCloudinaryUrls([oldBanner]).catch(err => console.error('Failed safe Cloudinary cleanup for old course banner:', err));
    }
    memoryCache.del('courses_list_');

    const serialized = await serializeCourse(updatedCourse, req);

    void logAdminEvent(req, {
      actionType: 'course_updated',
      category: 'course',
      title: 'Course updated',
      description: `Updated course "${updatedCourse.courseTitle}" (${updatedCourse.status || 'Published'})`,
      metadata: {
        courseId: updatedCourse.courseId || String(updatedCourse._id),
        courseName: updatedCourse.courseTitle,
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Course updated successfully',
      data: serialized,
      course: serialized,
    });
  } catch (error) {
    if (uploadedBannerUrl) {
      safeDeleteUnreferencedCloudinaryUrls([uploadedBannerUrl]).catch(err => console.error('Failed safe cleanup for uploaded banner:', err));
    }
    console.error('Update Course Error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Error updating course',
    });
  }
};

exports.deleteCourse = async (req, res) => {
  try {
    const { id } = req.params;
    const query = getQueryById(id);
    const deletedCourse = await Course.findOneAndDelete(query);

    if (!deletedCourse) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }
    memoryCache.del('courses_list_');

    const courseS3Keys = collectCourseS3Keys(deletedCourse);
    if (courseS3Keys.length > 0) {
      safeDeleteUnreferencedS3Keys(courseS3Keys, { excludeCourseId: deletedCourse._id })
        .catch((err) => console.error('Failed safe S3 cleanup on course delete:', err));
    }

    const bannerUrl = deletedCourse.courseBanner || deletedCourse.thumbnail || deletedCourse.bannerUrl;
    if (bannerUrl) {
      safeDeleteUnreferencedCloudinaryUrls([bannerUrl]).catch(err => console.error('Failed safe Cloudinary cleanup on course delete:', err));
    }

    void logAdminEvent(req, {
      actionType: 'course_deleted',
      category: 'course',
      title: 'Course deleted',
      description: `Deleted course "${deletedCourse.courseTitle || id}"`,
      metadata: {
        courseId: deletedCourse.courseId || String(deletedCourse._id),
        courseName: deletedCourse.courseTitle || '',
      },
    });

    return res.status(200).json({ success: true, message: 'Course deleted successfully' });
  } catch (error) {
    console.error('Delete Course Error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Error deleting course' });
  }
};

// ==========================================
// 2. MODULES CRUD
// ==========================================

exports.getModules = async (req, res) => {
  try {
    const rawCourseIds = req.query?.courseIds;
    let courseIds = [];

    if (rawCourseIds !== undefined) {
      const values = Array.isArray(rawCourseIds) ? rawCourseIds : [rawCourseIds];
      for (const value of values) {
        if (typeof value !== 'string') {
          return res.status(400).json({ success: false, message: 'courseIds must contain course identifiers.' });
        }
        const cleanValue = value.trim();
        if (cleanValue.startsWith('[')) {
          let parsed;
          try { parsed = JSON.parse(cleanValue); } catch (_) {
            return res.status(400).json({ success: false, message: 'courseIds must be a valid list of course identifiers.' });
          }
          if (!Array.isArray(parsed)) {
            return res.status(400).json({ success: false, message: 'courseIds must be an array.' });
          }
          courseIds.push(...parsed);
        } else {
          courseIds.push(...cleanValue.split(','));
        }
      }
      courseIds = [...new Set(courseIds.map((id) => String(id).trim()).filter(Boolean))];
      if (courseIds.length === 0) return res.status(200).json({ success: true, data: [] });

      const courses = await Promise.all(courseIds.map(findCourseByIdOrCustomId));
      const missingCourseIds = courseIds.filter((_, index) => !courses[index]);
      if (missingCourseIds.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Course not found for courseIds: ${missingCourseIds.join(', ')}`,
          invalidCourseIds: missingCourseIds,
        });
      }

      const role = (req.user?.role || '').toLowerCase();
      const isStaff = ['admin', 'superadmin', 'instructor'].includes(role);
      const accessibleCourses = isStaff
        ? courses
        : courses.filter((c) => c && String(c.status || '').toLowerCase() === 'published');

      const modules = [];
      const seenModuleIds = new Set();
      for (const course of accessibleCourses) {
        const serialized = await Promise.all((course.modules || []).map((module) => serializeModule(module, req)));
        serialized.forEach((module) => {
          const moduleId = module?._id ? String(module._id) : null;
          if (moduleId && seenModuleIds.has(moduleId)) return;
          if (moduleId) seenModuleIds.add(moduleId);
          modules.push({
            ...module,
            courseId: course.courseId || course._id.toString(),
            courseName: course.courseTitle,
          });
        });
      }
      return res.status(200).json({ success: true, data: modules });
    }

    const courseId = req.params?.courseId || req.query?.courseId;
    if (!courseId) return res.status(200).json({ success: true, data: [] });

    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) return res.status(404).json({ success: false, message: 'Course not found' });

    const role = (req.user?.role || '').toLowerCase();
    const isStaff = ['admin', 'superadmin', 'instructor'].includes(role);
    if (!isStaff && String(course.status || '').toLowerCase() !== 'published') {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    const modules = await Promise.all((course.modules || []).map((module) => serializeModule(module, req)));
    return res.status(200).json({ success: true, data: modules });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to fetch modules', error: error.message });
  }
};

exports.addModule = async (req, res) => {
  try {
    const { courseId } = req.params;
    const { moduleName, moduleTitle } = req.body;
    const actualModuleName = moduleName || moduleTitle;

    if (!actualModuleName || !actualModuleName.trim()) {
      return res.status(400).json({ success: false, message: 'Please provide a module name' });
    }

    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    course.modules.push({ moduleName: actualModuleName.trim(), lessons: [] });
    await course.save();

    return res.status(201).json({
      success: true,
      message: 'Module added successfully',
      data: course.modules[course.modules.length - 1],
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to add module', error: error.message });
  }
};

exports.updateModule = async (req, res) => {
  try {
    const { courseId, moduleId } = req.params;
    
    if (!isValidObjectId(moduleId)) {
      return res.status(400).json({ success: false, message: 'Invalid module ID format' });
    }

    const { moduleName, moduleTitle } = req.body;
    const actualModuleName = moduleName || moduleTitle;

    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) return res.status(404).json({ success: false, message: 'Course not found' });

    const moduleItem = course.modules.id(moduleId);
    if (!moduleItem) return res.status(404).json({ success: false, message: 'Module not found' });

    if (actualModuleName) moduleItem.moduleName = actualModuleName;
    await course.save();

    return res.status(200).json({ success: true, message: 'Module updated successfully', data: moduleItem });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to update module', error: error.message });
  }
};

exports.deleteModule = async (req, res) => {
  try {
    const { courseId, moduleId } = req.params;

    if (!isValidObjectId(moduleId)) {
      return res.status(400).json({ success: false, message: 'Invalid module ID format' });
    }

    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    const moduleItem = course.modules.id(moduleId);
    if (!moduleItem) {
      return res.status(404).json({ success: false, message: 'Module not found' });
    }

    const moduleS3Keys = collectModuleS3Keys(moduleItem);

    // Use pull to remove the module and save the course, ensuring we return the fully updated course object
    course.modules.pull(moduleId);
    await course.save();

    if (moduleS3Keys.length > 0) {
      safeDeleteUnreferencedS3Keys(moduleS3Keys)
        .catch((err) => console.error('Failed safe S3 cleanup on module delete:', err));
    }

    const serializedCourse = await serializeCourse(course, req);

    return res.status(200).json({ 
      success: true, 
      message: 'Module deleted successfully', 
      data: serializedCourse
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Failed to delete module', error: error.message });
  }
};

// ==========================================
// 3. LESSONS CRUD
// ==========================================

exports.getLessonsByModule = async (req, res) => {
  try {
    const { courseId, moduleId } = req.params;

    if (!isValidObjectId(moduleId)) {
      return res.status(400).json({ success: false, message: 'Invalid module ID format' });
    }

    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) {
      console.log('[getLessonsByModule] Course not found:', courseId);
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    const role = (req.user?.role || '').toLowerCase();
    const isStaff = ['admin', 'superadmin', 'instructor'].includes(role);
    if (!isStaff && String(course.status || '').toLowerCase() !== 'published') {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    const moduleItem = course.modules.id(moduleId);
    if (!moduleItem) {
      console.log('[getLessonsByModule] Module not found:', moduleId);
      return res.status(404).json({ success: false, message: 'Module not found' });
    }

    const lessons = await Promise.all(moduleItem.lessons.map((l) => serializeLesson(l, req)));
    res.status(200).json({ success: true, message: 'Lessons fetched successfully', data: lessons });
  } catch (error) {
    console.error('Get Lessons Detailed Error:', {
      message: error.message,
      stack: error.stack,
      params: req.params
    });
    res.status(500).json({ success: false, message: 'Failed to fetch lessons', error: error.message });
  }
};

exports.addLesson = async (req, res) => {
  try {
    console.log('[addLesson] Step 1: Starting add lesson process');
    const { courseId, moduleId } = req.params;

    if (!isValidObjectId(moduleId)) {
      console.log('[addLesson] Step 1 failed: Invalid module ID format:', moduleId);
      return res.status(400).json({ success: false, message: 'Invalid module ID format' });
    }

    console.log('[addLesson] Step 2: Extracting request body fields');
    const {
      lessonTitle,
      title,
      lessonType,
      type,
      durationOrPages,
      duration,
      pages,
      description,
      meetingUrl,
      videoUrl,
      videoParts,
      pdfNotes,
      pdfFiles,
      assignments,
      assignmentFiles,
      attachments,
      uploadFileOrLink,
      fileOrLink,
      lessonFile,
      status,
    } = req.body;

    const videoPublicId = (
      req.body.videoPublicId ||
      req.body.video_public_id ||
      req.body.public_id ||
      (req.body.videoMetadata && req.body.videoMetadata.videoPublicId) ||
      (req.body.videoMetadata && req.body.videoMetadata.public_id) ||
      ''
    ).trim();
    const videoResourceType = (
      req.body.videoResourceType ||
      req.body.video_resource_type ||
      req.body.resourceType ||
      req.body.resource_type ||
      (req.body.videoMetadata && req.body.videoMetadata.resourceType) ||
      'video'
    ).trim();
    const videoDuration = Number(
      req.body.videoDuration ||
      req.body.duration ||
      (req.body.videoMetadata && req.body.videoMetadata.duration) ||
      0
    );
    const videoWidth = req.body.videoWidth !== undefined ? Number(req.body.videoWidth) : (req.body.width !== undefined ? Number(req.body.width) : (req.body.videoMetadata && req.body.videoMetadata.width !== undefined ? Number(req.body.videoMetadata.width) : null));
    const videoHeight = req.body.videoHeight !== undefined ? Number(req.body.videoHeight) : (req.body.height !== undefined ? Number(req.body.height) : (req.body.videoMetadata && req.body.videoMetadata.height !== undefined ? Number(req.body.videoMetadata.height) : null));
    const videoFormat = (
      req.body.videoFormat ||
      req.body.format ||
      (req.body.videoMetadata && req.body.videoMetadata.format) ||
      ''
    ).trim();
    const videoBytes = Number(
      req.body.videoBytes ||
      req.body.bytes ||
      req.body.size ||
      (req.body.videoMetadata && req.body.videoMetadata.bytes) ||
      0
    );

    const actualLessonTitle = (lessonTitle || title || '').trim();
    if (!actualLessonTitle) {
      console.log('[addLesson] Step 2 failed: lessonTitle is missing');
      return res.status(400).json({ success: false, message: 'lessonTitle is required' });
    }

    console.log('[addLesson] Step 3: Finding course and module');
    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) {
      console.log('[addLesson] Step 3 failed: Course not found:', courseId);
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    const moduleItem = course.modules.id(moduleId);
    if (!moduleItem) {
      console.log('[addLesson] Step 3 failed: Module not found:', moduleId);
      return res.status(404).json({ success: false, message: 'Module not found' });
    }

    console.log('[addLesson] Step 4: Processing lesson type, links, and uploaded files');
    const actualLessonType = (lessonType || type || 'Recorded Video').trim();
    let actualMeetingUrl = (
      meetingUrl ||
      req.body.liveLink ||
      req.body.meetingLink ||
      req.body.liveMeetingUrl ||
      req.body.googleMeetUrl ||
      ''
    ).trim();
    let finalVideoUrl = (videoUrl || '').trim();
    let finalVideoParts = parseFileItems(videoParts);
    let finalPdfNotes = parseFileItems(pdfNotes !== undefined ? pdfNotes : pdfFiles);
    let finalAssignments = parseFileItems(assignments !== undefined ? assignments : assignmentFiles);
    let finalAttachments = parseFileItems(attachments);

    const explicitCategoryMap = new Map();
    const registerExplicitCategory = (item, catName) => {
      if (!item || !catName) return;
      const key = getResourceKey(item);
      if (key) explicitCategoryMap.set(key, catName);
    };

    if (pdfNotes !== undefined || pdfFiles !== undefined) {
      finalPdfNotes.forEach((item) => registerExplicitCategory(item, 'pdfNotes'));
    }
    if (assignments !== undefined || assignmentFiles !== undefined) {
      finalAssignments.forEach((item) => registerExplicitCategory(item, 'assignments'));
    }
    if (attachments !== undefined) {
      finalAttachments.forEach((item) => registerExplicitCategory(item, 'attachments'));
    }
    if (videoParts !== undefined) {
      finalVideoParts.forEach((item) => registerExplicitCategory(item, 'videoParts'));
    }

    // Map legacy single link/file fields if provided
    const singleLink = (uploadFileOrLink || fileOrLink || lessonFile || '').trim();
    if (singleLink) {
      const explicitUploadType = (req.body.uploadType || req.body.upload_type || req.body.category || req.body.resourceCategory || '').toString().toLowerCase().trim();
      const lowerType = actualLessonType.toLowerCase();

      if (explicitUploadType === 'pdf_note' || explicitUploadType === 'pdfnotes' || explicitUploadType === 'pdf_notes' || explicitUploadType === 'pdf') {
        const item = { title: actualLessonTitle || 'PDF Notes', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!finalPdfNotes.some((p) => p.url === singleLink)) finalPdfNotes.push(item);
        registerExplicitCategory(item, 'pdfNotes');
      } else if (explicitUploadType === 'assignment' || explicitUploadType === 'assignments') {
        const item = { title: actualLessonTitle || 'Assignment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!finalAssignments.some((p) => p.url === singleLink)) finalAssignments.push(item);
        registerExplicitCategory(item, 'assignments');
      } else if (explicitUploadType === 'attachment' || explicitUploadType === 'attachments') {
        const item = { title: actualLessonTitle || 'Attachment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!finalAttachments.some((p) => p.url === singleLink)) finalAttachments.push(item);
        registerExplicitCategory(item, 'attachments');
      } else if (lowerType.includes('video') || lowerType === 'recorded video' || isVideoMedia(singleLink)) {
        if (!finalVideoUrl) finalVideoUrl = singleLink;
        const item = { title: actualLessonTitle || 'Video Part 1', url: singleLink, secure_url: singleLink, resource_type: 'video' };
        if (!finalVideoParts.some((p) => p.url === singleLink)) finalVideoParts.push(item);
        registerExplicitCategory(item, 'videoParts');
      } else if (lowerType.includes('assign')) {
        const item = { title: actualLessonTitle || 'Assignment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!finalAssignments.some((p) => p.url === singleLink)) finalAssignments.push(item);
        registerExplicitCategory(item, 'assignments');
      } else if (lowerType.includes('pdf')) {
        const item = { title: actualLessonTitle || 'PDF Notes', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!finalPdfNotes.some((p) => p.url === singleLink)) finalPdfNotes.push(item);
        registerExplicitCategory(item, 'pdfNotes');
      } else {
        const item = { title: actualLessonTitle || 'Attachment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!finalAttachments.some((p) => p.url === singleLink)) finalAttachments.push(item);
        registerExplicitCategory(item, 'attachments');
      }
    }

    // Map uploaded multipart files (streamed to Cloudinary or disk)
    const filesList = [];
    if (req.file) filesList.push(req.file);
    if (req.files) {
      if (Array.isArray(req.files)) filesList.push(...req.files);
      else filesList.push(...Object.values(req.files).flat());
    }

    console.log(`[addLesson] req.file exists: ${Boolean(req.file)}, req.files count: ${filesList.length}`);
    filesList.forEach((f, i) => {
      console.log(`[addLesson] File #${i + 1}: originalname="${f.originalname || 'unknown'}", fieldname="${f.fieldname || 'unknown'}", mimetype="${f.mimetype || 'unknown'}", size=${f.size || (f.buffer ? f.buffer.length : 0)} bytes, secure_url="${f.secure_url || 'NONE'}"`);
    });

    // Safeguard: Ensure any video, PDF, or attachment file has been uploaded to Cloudinary
    for (const f of filesList) {
      const fileMime = (f.mimetype || (f.originalname ? mimeTypes.lookup(f.originalname) : '') || '').toLowerCase();
      const fileExt = path.extname(f.originalname || f.filename || '').toLowerCase().replace('.', '');
      const isVideoFile = fileMime.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt) || ((f.fieldname || '').toLowerCase().includes('video'));
      const isPdfOrDoc = fileMime === 'application/pdf' || fileExt === 'pdf' || ALLOWED_DOC_FORMATS.includes(fileExt) || ((f.fieldname || '').toLowerCase().includes('pdf')) || ((f.fieldname || '').toLowerCase().includes('attachment')) || ((f.fieldname || '').toLowerCase().includes('assign'));

      if (isVideoFile && (!f.secure_url || !f.secure_url.startsWith('http')) && (f.buffer || f.path) && isCloudinaryConfigured()) {
        console.log(`[addLesson] Video file found without Cloudinary URL, uploading now: "${f.originalname}"`);
        console.log('[VIDEO UPLOAD] File received');
        console.log(`[VIDEO UPLOAD] Filename: ${f.originalname || 'unknown'}`);
        console.log(`[VIDEO UPLOAD] MIME: ${fileMime || 'video/mp4'}`);
        console.log(`[VIDEO UPLOAD] Size: ${f.size || (f.buffer ? f.buffer.length : 0)}`);
        console.log('[VIDEO UPLOAD] Starting Cloudinary upload');
        try {
          const { cleanBaseName } = extractCleanNameAndExt(f.originalname, fileExt);
          const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
          const uploaded = await uploadBufferToCloudinary(f, 'homeopathy-media/videos', {
            resource_type: 'video',
            public_id: `${cleanBaseName}-${uniqueSuffix}`,
            timeout: 600000,
            chunk_size: 6000000,
          });
          console.log('[VIDEO UPLOAD] Cloudinary upload successful');
          console.log(`[VIDEO UPLOAD] Resource type: ${uploaded.resource_type}`);
          console.log(`[VIDEO UPLOAD] Secure URL: ${uploaded.secure_url}`);
          f.secure_url = uploaded.secure_url;
          f.url = uploaded.secure_url;
          f.path = uploaded.secure_url;
          f.public_id = uploaded.public_id;
          f.resource_type = 'video';
        } catch (uploadErr) {
          console.error(`[VIDEO UPLOAD] Cloudinary upload FAILED: ${uploadErr.message || uploadErr}`);
          return res.status(500).json({
            success: false,
            message: 'Failed to upload video to Cloudinary storage.',
            error: uploadErr.message,
          });
        }
      } else if (isPdfOrDoc && (!f.secure_url || !f.secure_url.startsWith('http')) && (f.buffer || f.path) && isCloudinaryConfigured()) {
        const folder = (fileMime === 'application/pdf' || fileExt === 'pdf') ? 'homeopathy-media/pdf-notes' : 'homeopathy-media/attachments';
        console.log(`[addLesson] Document file found without Cloudinary URL, uploading now: "${f.originalname}" to folder: ${folder}`);
        try {
          const { cleanBaseName } = extractCleanNameAndExt(f.originalname, fileExt);
          const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
          const publicId = fileExt ? `${cleanBaseName}-${uniqueSuffix}.${fileExt}` : `${cleanBaseName}-${uniqueSuffix}`;
          const uploaded = await uploadBufferToCloudinary(f, folder, {
            resource_type: 'auto',
            public_id: publicId,
            timeout: 120000,
          });
          console.log(`[PDF/DOC UPLOAD] Cloudinary upload successful: ${uploaded.secure_url}`);
          f.secure_url = uploaded.secure_url;
          f.url = uploaded.secure_url;
          f.path = uploaded.secure_url;
          f.public_id = uploaded.public_id;
          f.resource_type = uploaded.resource_type || 'auto';
          f.mimetype = (fileMime === 'application/pdf' || fileExt === 'pdf') ? 'application/pdf' : (f.mimetype || 'application/octet-stream');
        } catch (uploadErr) {
          console.error(`[PDF/DOC UPLOAD] Cloudinary upload FAILED: ${uploadErr.message || uploadErr}`);
          return res.status(500).json({
            success: false,
            message: 'Failed to upload document file to Cloudinary storage.',
            error: uploadErr.message,
          });
        }
      }
    }

    filesList.forEach((f) => {
      if (f && (f.secure_url || f.url || f.path || f.filename)) {
        const rawFileUrl = [f.secure_url, f.url, f.path].find(isStoredFileUrl) || '';
        const fileUrl = rawFileUrl ? normalizeFileUrl(rawFileUrl) : '';
        const fileTitle = f.originalname || f.filename || 'Resource';
        const field = (f.fieldname || '').toLowerCase();
        const fileMimeType = (f.mimetype || (f.originalname ? mimeTypes.lookup(f.originalname) : '') || '').toLowerCase();
        const fileExt = path.extname(f.originalname || f.filename || '').toLowerCase().replace('.', '');
        const explicitFileCat = (f.uploadType || f.category || f.upload_type || req.body.uploadType || req.body.upload_type || req.body.category || req.body.resourceCategory || '').toString().toLowerCase().trim();

        let explicitResourceType = f.resource_type;
        if (!explicitResourceType) {
          if (fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt)) {
            explicitResourceType = 'video';
          } else if (fileMimeType === 'application/pdf' || fileExt === 'pdf' || ALLOWED_DOC_FORMATS.includes(fileExt)) {
            explicitResourceType = 'auto';
          } else {
            explicitResourceType = 'auto';
          }
        }

        const publicId = f.public_id || (fileUrl.includes('cloudinary.com') ? (getPublicIdFromUrl(fileUrl) || '') : '') || '';
        const secureUrl = (f.secure_url && f.secure_url.startsWith('http')) ? f.secure_url : fileUrl;

        const fileObj = {
          title: fileTitle,
          url: fileUrl,
          public_id: publicId,
          secure_url: secureUrl,
          fileUrl: secureUrl,
          documentUrl: secureUrl,
          path: secureUrl,
          resource_type: explicitResourceType,
          mimetype: fileMimeType,
          size: f.bytes || f.size || 0,
        };

        if (explicitFileCat === 'pdf_note' || explicitFileCat === 'pdfnotes' || explicitFileCat === 'pdf_notes' || field === 'pdfnotes' || field === 'pdfnote' || field === 'pdf_note' || field === 'pdf_notes' || field.startsWith('pdfnotes')) {
          finalPdfNotes.push(fileObj);
          registerExplicitCategory(fileObj, 'pdfNotes');
        } else if (explicitFileCat === 'assignment' || explicitFileCat === 'assignments' || field === 'assignments' || field === 'assignment' || field === 'assignmentfiles' || field === 'assignmentfile' || field.startsWith('assignment')) {
          finalAssignments.push(fileObj);
          registerExplicitCategory(fileObj, 'assignments');
        } else if (explicitFileCat === 'attachment' || explicitFileCat === 'attachments' || field === 'attachments' || field === 'attachment' || field.startsWith('attachment')) {
          finalAttachments.push(fileObj);
          registerExplicitCategory(fileObj, 'attachments');
        } else if (field === 'videourl' || field === 'video' || field === 'videofile') {
          finalVideoUrl = fileUrl;
          if (!finalVideoParts.some((p) => p.url === fileUrl)) {
            finalVideoParts.push(fileObj);
          }
          registerExplicitCategory(fileObj, 'videoParts');
        } else if (field === 'videoparts' || field === 'videopart' || field.startsWith('videoparts') || field === 'videos') {
          finalVideoParts.push(fileObj);
          if (!finalVideoUrl) finalVideoUrl = fileUrl;
          registerExplicitCategory(fileObj, 'videoParts');
        } else if (field === 'pdf' || field === 'pdffile' || field === 'pdffiles' || field === 'pdfs') {
          if (explicitFileCat === 'assignment' || actualLessonType.toLowerCase().includes('assign')) {
            finalAssignments.push(fileObj);
            registerExplicitCategory(fileObj, 'assignments');
          } else if (explicitFileCat === 'attachment') {
            finalAttachments.push(fileObj);
            registerExplicitCategory(fileObj, 'attachments');
          } else {
            finalPdfNotes.push(fileObj);
            registerExplicitCategory(fileObj, 'pdfNotes');
          }
        } else if (field === 'file' || field === 'lessonfile' || field === 'uploadfileorlink' || field === 'files') {
          if (actualLessonType.toLowerCase().includes('assign')) {
            finalAssignments.push(fileObj);
            registerExplicitCategory(fileObj, 'assignments');
          } else if (fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt)) {
            finalVideoUrl = fileUrl;
            if (!finalVideoParts.some((p) => p.url === fileUrl)) finalVideoParts.push(fileObj);
            registerExplicitCategory(fileObj, 'videoParts');
          } else {
            finalAttachments.push(fileObj);
            registerExplicitCategory(fileObj, 'attachments');
          }
        } else if (actualLessonType.toLowerCase().includes('assign')) {
          finalAssignments.push(fileObj);
          registerExplicitCategory(fileObj, 'assignments');
        } else if (fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt)) {
          finalVideoUrl = fileUrl;
          if (!finalVideoParts.some((p) => p.url === fileUrl)) finalVideoParts.push(fileObj);
          registerExplicitCategory(fileObj, 'videoParts');
        } else {
          finalAttachments.push(fileObj);
          registerExplicitCategory(fileObj, 'attachments');
        }
      }
    });

    // Filter out fake / placeholder Cloudinary URLs (such as hardcoded wrong cloud names like doxb5l5vf)
    finalVideoParts = finalVideoParts.filter((p) => {
      if (!p) return false;
      if (p.storageProvider === 's3' && (isValidS3MediaKey(p.s3Key, 'videos') || Boolean(p.s3Key))) return true;
      if (p.storageProvider === 's3' || Boolean(p.s3Key)) return true;
      if (!p.url) return false;
      if (p.url.includes('doxb5l5vf')) {
        console.warn(`[addLesson] Rejecting fake placeholder video URL with invalid cloud name doxb5l5vf: "${p.url}"`);
        return false;
      }
      return true;
    });

    if (finalVideoUrl && finalVideoUrl.includes('doxb5l5vf')) {
      console.warn(`[addLesson] Rejecting fake placeholder finalVideoUrl with invalid cloud name doxb5l5vf: "${finalVideoUrl}"`);
      finalVideoUrl = '';
    }

    const isRecordedVideoType = actualLessonType === 'Recorded Video' || actualLessonType === 'Video' || actualLessonType.toLowerCase() === 'video';
    if (isRecordedVideoType) {
      const hasUploadedVideo = filesList.some((f) => {
        const m = (f.mimetype || (f.originalname ? mimeTypes.lookup(f.originalname) : '') || '').toLowerCase();
        const ext = path.extname(f.originalname || f.filename || '').toLowerCase().replace('.', '');
        return m.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(ext) || ((f.fieldname || '').toLowerCase().includes('video'));
      });
      const rawVideoProvided = (videoUrl || uploadFileOrLink || fileOrLink || lessonFile || '').trim();
      const isS3KeyOrUrl = rawVideoProvided.startsWith('videos/') || rawVideoProvided.includes('.amazonaws.com/') || Boolean(getS3KeyFromUrl(rawVideoProvided));
      const hasS3Video = finalVideoParts.some((p) => p.storageProvider === 's3' || Boolean(p.s3Key)) || Boolean(req.body.videoS3Key || req.body.s3Key);
      const isFakeOrRawFilename = rawVideoProvided && (!rawVideoProvided.startsWith('http://') && !rawVideoProvided.startsWith('https://') && !rawVideoProvided.startsWith('/uploads/') && !isS3KeyOrUrl);
      if (isFakeOrRawFilename && !hasUploadedVideo && !hasS3Video) {
        return res.status(400).json({
          success: false,
          message: `Invalid video URL or file "${rawVideoProvided}". Please upload a video file or provide a valid streaming URL.`,
        });
      }
    }

    // Auto-sync videoUrl with videoParts if single video was provided
    if (finalVideoUrl && !isMeetingUrlOrSlug(finalVideoUrl) && isMediaOrRecordingUrl(finalVideoUrl) && finalVideoParts.length === 0) {
      finalVideoParts.push({ title: actualLessonTitle || 'Video Part 1', url: finalVideoUrl, secure_url: finalVideoUrl, resource_type: 'video' });
    } else if (!finalVideoUrl && finalVideoParts.length > 0 && finalVideoParts[0].url && !isMeetingUrlOrSlug(finalVideoParts[0].url)) {
      finalVideoUrl = finalVideoParts[0].url;
    }

    const incomingS3Key = (req.body.videoS3Key || req.body.s3Key || (finalVideoParts[0] && finalVideoParts[0].s3Key) || '').trim();
    const incomingStorage = (req.body.storageProvider || (incomingS3Key ? 's3' : '')).trim();

    if (incomingS3Key && isValidVideoS3Key(incomingS3Key) && finalVideoParts.length === 0) {
      const rawFileName = incomingS3Key.split('/').pop() || 'Video';
      const cleanFileName = rawFileName.replace(/^\d+-([0-9a-fA-F-]+-)?/, '');
      finalVideoParts.push({
        title: actualLessonTitle || cleanFileName || 'Video Part 1',
        fileName: cleanFileName || rawFileName,
        storageProvider: 's3',
        s3Key: incomingS3Key,
        resourceType: 'video',
        contentType: 'video/mp4',
        size: videoBytes || 0,
        bytes: videoBytes || 0,
        duration: videoDuration || 0,
        uploadStatus: 'uploaded',
        url: '',
        secure_url: '',
      });
    }

    const isolated = sanitizeAndIsolateResourceArrays({
      videoParts: finalVideoParts,
      pdfNotes: finalPdfNotes,
      assignments: finalAssignments,
      attachments: finalAttachments,
      explicitCategoryMap,
    });
    finalVideoParts = isolated.videoParts;
    finalPdfNotes = isolated.pdfNotes;
    finalAssignments = isolated.assignments;
    finalAttachments = isolated.attachments;

    console.log('========== LESSON RESOURCE SAVE ==========');
    console.log(`pdfNotes count: ${finalPdfNotes.length}`);
    console.log(`assignments count: ${finalAssignments.length}`);
    console.log(`attachments count: ${finalAttachments.length}`);
    console.log('PDF NOTES:');
    console.log(JSON.stringify(finalPdfNotes, null, 2));
    console.log('ASSIGNMENTS:');
    console.log(JSON.stringify(finalAssignments, null, 2));
    console.log('ATTACHMENTS:');
    console.log(JSON.stringify(finalAttachments, null, 2));
    console.log('===========================================');

    const resolvedPublicId = videoPublicId || (finalVideoUrl ? (getPublicIdFromUrl(finalVideoUrl) || '') : '');
    const s3Part = (finalVideoParts || []).find((p) => p.storageProvider === 's3' && p.s3Key);
    const lessonS3Key = req.body.videoS3Key || req.body.s3Key || (s3Part ? s3Part.s3Key : '') || (getS3KeyFromUrl(finalVideoUrl) || '');
    const lessonStorageProvider = (lessonS3Key || (s3Part && s3Part.storageProvider === 's3')) ? 's3' : (req.body.storageProvider || '');

    let resolvedVideoBytes = videoBytes;
    let resolvedVideoDuration = videoDuration;

    if (!resolvedVideoBytes && finalVideoParts.length > 0) {
      const firstPart = finalVideoParts[0];
      resolvedVideoBytes = Number(firstPart.bytes || firstPart.fileSize || firstPart.size) || 0;
    }
    if (!resolvedVideoDuration && finalVideoParts.length > 0) {
      const firstPart = finalVideoParts[0];
      resolvedVideoDuration = Number(firstPart.duration || firstPart.videoDuration) || 0;
    }

    if (finalVideoParts.length > 0) {
      finalVideoParts.forEach((part) => {
        const partBytes = Number(part.bytes || part.fileSize || part.size) || 0;
        const partDur = Number(part.duration || part.videoDuration) || 0;
        const finalPartBytes = partBytes > 0 ? partBytes : (resolvedVideoBytes > 0 ? resolvedVideoBytes : 0);
        const finalPartDur = partDur > 0 ? partDur : (resolvedVideoDuration > 0 ? resolvedVideoDuration : 0);
        part.bytes = finalPartBytes;
        part.fileSize = finalPartBytes;
        part.size = finalPartBytes;
        part.duration = finalPartDur;
        part.videoDuration = finalPartDur;
      });
    }

    const resolvedDurationOrPages = (durationOrPages || duration || pages || (resolvedVideoDuration ? `${Math.round(resolvedVideoDuration)} sec` : '') || '').trim();

    const targetVideoKey = lessonS3Key || incomingS3Key || (finalVideoParts[0] && finalVideoParts[0].s3Key) || '';
    let initialM4vKey = '';
    let initialM4vStatus = 'none';
    if (targetVideoKey) {
      try {
        const conversion = await VideoConversion.findOne({ originalS3Key: targetVideoKey }).lean();
        if (conversion) {
          initialM4vStatus = conversion.status;
          if (conversion.status === 'completed' && conversion.m4vS3Key) {
            initialM4vKey = conversion.m4vS3Key;
          }
        }
      } catch (err) {
        console.warn('[addLesson] VideoConversion lookup warning:', err.message);
      }
    }

    if (initialM4vKey && Array.isArray(finalVideoParts)) {
      finalVideoParts.forEach((vp) => {
        if (vp.s3Key === targetVideoKey) {
          vp.m4vS3Key = initialM4vKey;
          vp.m4vStorageProvider = 's3';
          vp.m4vConversionStatus = initialM4vStatus;
        }
      });
    }

    const newLesson = {
      lessonTitle: actualLessonTitle,
      lessonType: actualLessonType,
      durationOrPages: resolvedDurationOrPages,
      description: (description || '').trim(),
      meetingUrl: actualMeetingUrl,
      videoUrl: finalVideoUrl,
      videoS3Key: lessonS3Key,
      s3Key: lessonS3Key,
      storageProvider: lessonStorageProvider,
      m4vS3Key: initialM4vKey,
      m4vStorageProvider: initialM4vKey ? 's3' : '',
      m4vConversionStatus: initialM4vStatus,
      videoPublicId: resolvedPublicId,
      videoResourceType: videoResourceType || 'video',
      videoDuration: resolvedVideoDuration,
      videoWidth: videoWidth,
      videoHeight: videoHeight,
      videoFormat: videoFormat,
      videoBytes: resolvedVideoBytes,
      videoParts: finalVideoParts,
      pdfNotes: finalPdfNotes,
      assignments: finalAssignments,
      attachments: finalAttachments,
      status: (status || 'Published').trim(),
    };

    console.log('[addLesson] Step 5: Pushing new lesson to module and saving course');
    moduleItem.lessons.push(newLesson);
    await course.save();

    const saved = moduleItem.lessons[moduleItem.lessons.length - 1];
    const serializedLesson = await serializeLesson(saved, req);
    console.log('[addLesson] Successfully added lesson with ID:', saved._id);
    console.info('[Course curriculum] lesson saved', {
      courseId: course.courseId || course._id.toString(),
      moduleId: moduleItem._id.toString(),
      lessonId: saved._id.toString(),
      videoItems: finalVideoParts.length,
      pdfItems: finalPdfNotes.length,
    });
    void logAdminEvent(req, {
      actionType: 'lesson_created',
      category: 'course',
      title: 'Lesson added',
      description: `Added lesson "${saved.lessonTitle}" in ${course.courseTitle || course.courseId}`,
      metadata: {
        courseId: course.courseId || String(course._id),
        courseName: course.courseTitle || '',
        moduleId: String(moduleItem._id),
        lessonId: String(saved._id),
        lessonTitle: saved.lessonTitle || '',
      },
    });
    return res.status(201).json({
      success: true,
      message: 'Lesson added successfully',
      data: serializedLesson,
      lesson: serializedLesson,
    });
  } catch (error) {
    // Cleanup uploaded files on failure
    const filesList = [];
    if (req.file) filesList.push(req.file);
    if (req.files) {
      if (Array.isArray(req.files)) filesList.push(...req.files);
      else filesList.push(...Object.values(req.files).flat());
    }
    filesList.forEach(f => {
      if (f.secure_url) safeDeleteUnreferencedCloudinaryUrls([f.secure_url]).catch(err => console.error('Safe cleanup failed:', err));
    });

    console.error("🔥 FULL DETAILED ERROR STACK (addLesson):", {
      message: error.message,
      stack: error.stack,
      name: error.name,
      params: req.params,
      body: req.body
    });
    return res.status(500).json({ 
      success: false, 
      message: "Failed to add lesson", 
      error: error.message 
    });
  }
};

exports.updateLesson = async (req, res) => {
  try {
    const { courseId, moduleId, lessonId } = req.params;

    if (!isValidObjectId(moduleId) || !isValidObjectId(lessonId)) {
      return res.status(400).json({ success: false, message: 'Invalid module or lesson ID format' });
    }

    const {
      lessonTitle,
      title,
      lessonType,
      type,
      durationOrPages,
      duration,
      pages,
      description,
      meetingUrl,
      videoUrl,
      videoParts,
      pdfNotes,
      pdfFiles,
      assignments,
      assignmentFiles,
      attachments,
      uploadFileOrLink,
      fileOrLink,
      lessonFile,
      status,
    } = req.body;

    const course = await findCourseByIdOrCustomId(courseId);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found' });
    }

    const targetModule = course.modules.id(moduleId);
    if (!targetModule) {
      return res.status(404).json({ success: false, message: 'Module not found' });
    }

    const targetLesson = targetModule.lessons.id(lessonId);
    if (!targetLesson) {
      return res.status(404).json({ success: false, message: 'Lesson not found' });
    }

    // Update scalar fields when defined
    if (lessonTitle !== undefined || title !== undefined) {
      targetLesson.lessonTitle = (lessonTitle || title || '').trim();
    }
    if (lessonType !== undefined || type !== undefined) {
      targetLesson.lessonType = (lessonType || type || '').trim();
    }
    if (durationOrPages !== undefined || duration !== undefined || pages !== undefined) {
      targetLesson.durationOrPages = (durationOrPages || duration || pages || '').trim();
    }
    if (description !== undefined) targetLesson.description = description.trim();
    if (meetingUrl !== undefined || req.body.liveLink !== undefined || req.body.meetingLink !== undefined || req.body.liveMeetingUrl !== undefined || req.body.googleMeetUrl !== undefined) {
      const explicitMeeting = meetingUrl !== undefined
        ? meetingUrl
        : (req.body.liveLink !== undefined
          ? req.body.liveLink
          : (req.body.meetingLink !== undefined
            ? req.body.meetingLink
            : (req.body.liveMeetingUrl !== undefined ? req.body.liveMeetingUrl : req.body.googleMeetUrl)));
      targetLesson.meetingUrl = String(explicitMeeting || '').trim();
      if (isMediaOrRecordingUrl(targetLesson.meetingUrl)) {
        targetLesson.meetingUrl = '';
      }
    }
    if (status !== undefined) targetLesson.status = status.trim();
    if (videoUrl !== undefined) {
      targetLesson.videoUrl = videoUrl.trim();
      if (isMeetingUrlOrSlug(targetLesson.videoUrl)) {
        targetLesson.videoUrl = '';
      }
    }

    if (req.body.videoPublicId !== undefined || req.body.video_public_id !== undefined || req.body.public_id !== undefined || (req.body.videoMetadata && req.body.videoMetadata.videoPublicId !== undefined)) {
      targetLesson.videoPublicId = (req.body.videoPublicId || req.body.video_public_id || req.body.public_id || (req.body.videoMetadata && req.body.videoMetadata.videoPublicId) || '').trim();
    } else if (targetLesson.videoUrl && !targetLesson.videoPublicId) {
      targetLesson.videoPublicId = getPublicIdFromUrl(targetLesson.videoUrl) || '';
    }

    if (req.body.videoResourceType !== undefined || req.body.resourceType !== undefined || (req.body.videoMetadata && req.body.videoMetadata.resourceType !== undefined)) {
      targetLesson.videoResourceType = (req.body.videoResourceType || req.body.resourceType || (req.body.videoMetadata && req.body.videoMetadata.resourceType) || 'video').trim();
    }

    if (req.body.videoDuration !== undefined || duration !== undefined || (req.body.videoMetadata && req.body.videoMetadata.duration !== undefined)) {
      targetLesson.videoDuration = Number(req.body.videoDuration || duration || (req.body.videoMetadata && req.body.videoMetadata.duration) || 0);
    }

    if (req.body.videoWidth !== undefined || req.body.width !== undefined || (req.body.videoMetadata && req.body.videoMetadata.width !== undefined)) {
      targetLesson.videoWidth = Number(req.body.videoWidth ?? req.body.width ?? (req.body.videoMetadata ? req.body.videoMetadata.width : null));
    }

    if (req.body.videoHeight !== undefined || req.body.height !== undefined || (req.body.videoMetadata && req.body.videoMetadata.height !== undefined)) {
      targetLesson.videoHeight = Number(req.body.videoHeight ?? req.body.height ?? (req.body.videoMetadata ? req.body.videoMetadata.height : null));
    }

    if (req.body.videoFormat !== undefined || req.body.format !== undefined || (req.body.videoMetadata && req.body.videoMetadata.format !== undefined)) {
      targetLesson.videoFormat = (req.body.videoFormat || req.body.format || (req.body.videoMetadata && req.body.videoMetadata.format) || '').trim();
    }

    if (req.body.videoBytes !== undefined || req.body.bytes !== undefined || req.body.size !== undefined || (req.body.videoMetadata && req.body.videoMetadata.bytes !== undefined)) {
      targetLesson.videoBytes = Number(req.body.videoBytes || req.body.bytes || req.body.size || (req.body.videoMetadata && req.body.videoMetadata.bytes) || 0);
    }

    // Array fields — replace when provided in body
    const explicitCategoryMap = new Map();
    const registerExplicitCategory = (item, catName) => {
      if (!item || !catName) return;
      const key = getResourceKey(item);
      if (key) explicitCategoryMap.set(key, catName);
    };

    if (videoParts !== undefined) {
      targetLesson.videoParts = parseFileItems(videoParts);
      targetLesson.videoParts.forEach((item) => registerExplicitCategory(item, 'videoParts'));
    }
    if (pdfNotes !== undefined || pdfFiles !== undefined) {
      targetLesson.pdfNotes = parseFileItems(pdfNotes !== undefined ? pdfNotes : pdfFiles);
      targetLesson.pdfNotes.forEach((item) => registerExplicitCategory(item, 'pdfNotes'));
    }
    if (assignments !== undefined || assignmentFiles !== undefined) {
      targetLesson.assignments = parseFileItems(assignments !== undefined ? assignments : assignmentFiles);
      targetLesson.assignments.forEach((item) => registerExplicitCategory(item, 'assignments'));
    }
    if (attachments !== undefined) {
      targetLesson.attachments = parseFileItems(attachments);
      targetLesson.attachments.forEach((item) => registerExplicitCategory(item, 'attachments'));
    }

    // Map single link if provided
    const singleLink = (uploadFileOrLink || fileOrLink || lessonFile || '').trim();
    if (singleLink) {
      const explicitUploadType = (req.body.uploadType || req.body.upload_type || req.body.category || req.body.resourceCategory || '').toString().toLowerCase().trim();
      const lowerType = (targetLesson.lessonType || '').toLowerCase();

      if (explicitUploadType === 'pdf_note' || explicitUploadType === 'pdfnotes' || explicitUploadType === 'pdf_notes' || explicitUploadType === 'pdf') {
        const item = { title: targetLesson.lessonTitle || 'PDF Notes', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!targetLesson.pdfNotes.some((p) => p.url === singleLink)) targetLesson.pdfNotes.push(item);
        registerExplicitCategory(item, 'pdfNotes');
      } else if (explicitUploadType === 'assignment' || explicitUploadType === 'assignments') {
        const item = { title: targetLesson.lessonTitle || 'Assignment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!targetLesson.assignments.some((p) => p.url === singleLink)) targetLesson.assignments.push(item);
        registerExplicitCategory(item, 'assignments');
      } else if (explicitUploadType === 'attachment' || explicitUploadType === 'attachments') {
        const item = { title: targetLesson.lessonTitle || 'Attachment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!targetLesson.attachments.some((p) => p.url === singleLink)) targetLesson.attachments.push(item);
        registerExplicitCategory(item, 'attachments');
      } else if (lowerType.includes('video') || lowerType === 'recorded video' || isVideoMedia(singleLink)) {
        targetLesson.videoUrl = singleLink;
        const item = { title: targetLesson.lessonTitle || 'Video Part', url: singleLink, secure_url: singleLink, resource_type: 'video' };
        if (!targetLesson.videoParts.some((p) => p.url === singleLink)) targetLesson.videoParts.push(item);
        registerExplicitCategory(item, 'videoParts');
      } else if (lowerType.includes('assign')) {
        const item = { title: targetLesson.lessonTitle || 'Assignment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!targetLesson.assignments.some((p) => p.url === singleLink)) targetLesson.assignments.push(item);
        registerExplicitCategory(item, 'assignments');
      } else if (lowerType.includes('pdf')) {
        const item = { title: targetLesson.lessonTitle || 'PDF Notes', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!targetLesson.pdfNotes.some((p) => p.url === singleLink)) targetLesson.pdfNotes.push(item);
        registerExplicitCategory(item, 'pdfNotes');
      } else {
        const item = { title: targetLesson.lessonTitle || 'Attachment', url: singleLink, secure_url: singleLink, resource_type: 'auto' };
        if (!targetLesson.attachments.some((p) => p.url === singleLink)) targetLesson.attachments.push(item);
        registerExplicitCategory(item, 'attachments');
      }
    }

    const filesList = [];
    if (req.file) filesList.push(req.file);
    if (req.files) {
      if (Array.isArray(req.files)) filesList.push(...req.files);
      else filesList.push(...Object.values(req.files).flat());
    }

    console.log(`[updateLesson] req.file exists: ${Boolean(req.file)}, req.files count: ${filesList.length}`);
    filesList.forEach((f, i) => {
      console.log(`[updateLesson] File #${i + 1}: originalname="${f.originalname || 'unknown'}", fieldname="${f.fieldname || 'unknown'}", mimetype="${f.mimetype || 'unknown'}", size=${f.size || (f.buffer ? f.buffer.length : 0)} bytes, secure_url="${f.secure_url || 'NONE'}"`);
    });

    // Safeguard: Ensure any video, PDF, or attachment file has been uploaded to Cloudinary
    for (const f of filesList) {
      const fileMime = (f.mimetype || (f.originalname ? mimeTypes.lookup(f.originalname) : '') || '').toLowerCase();
      const fileExt = path.extname(f.originalname || f.filename || '').toLowerCase().replace('.', '');
      const isVideoFile = fileMime.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt) || ((f.fieldname || '').toLowerCase().includes('video'));
      const isPdfOrDoc = fileMime === 'application/pdf' || fileExt === 'pdf' || ALLOWED_DOC_FORMATS.includes(fileExt) || ((f.fieldname || '').toLowerCase().includes('pdf')) || ((f.fieldname || '').toLowerCase().includes('attachment')) || ((f.fieldname || '').toLowerCase().includes('assign'));

      if (isVideoFile && (!f.secure_url || !f.secure_url.startsWith('http')) && (f.buffer || f.path) && isCloudinaryConfigured()) {
        console.log(`[updateLesson] Video file found without Cloudinary URL, uploading now: "${f.originalname}"`);
        console.log('[VIDEO UPLOAD] File received');
        console.log(`[VIDEO UPLOAD] Filename: ${f.originalname || 'unknown'}`);
        console.log(`[VIDEO UPLOAD] MIME: ${fileMime || 'video/mp4'}`);
        console.log(`[VIDEO UPLOAD] Size: ${f.size || (f.buffer ? f.buffer.length : 0)}`);
        console.log('[VIDEO UPLOAD] Starting Cloudinary upload');
        try {
          const { cleanBaseName } = extractCleanNameAndExt(f.originalname, fileExt);
          const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
          const uploaded = await uploadBufferToCloudinary(f, 'homeopathy-media/videos', {
            resource_type: 'video',
            public_id: `${cleanBaseName}-${uniqueSuffix}`,
            timeout: 600000,
            chunk_size: 6000000,
          });
          console.log('[VIDEO UPLOAD] Cloudinary upload successful');
          console.log(`[VIDEO UPLOAD] Resource type: ${uploaded.resource_type}`);
          console.log(`[VIDEO UPLOAD] Secure URL: ${uploaded.secure_url}`);
          f.secure_url = uploaded.secure_url;
          f.url = uploaded.secure_url;
          f.path = uploaded.secure_url;
          f.public_id = uploaded.public_id;
          f.resource_type = 'video';
        } catch (uploadErr) {
          console.error(`[VIDEO UPLOAD] Cloudinary upload FAILED: ${uploadErr.message || uploadErr}`);
          return res.status(500).json({
            success: false,
            message: 'Failed to upload video to Cloudinary storage.',
            error: uploadErr.message,
          });
        }
      } else if (isPdfOrDoc && (!f.secure_url || !f.secure_url.startsWith('http')) && (f.buffer || f.path) && isCloudinaryConfigured()) {
        const folder = (fileMime === 'application/pdf' || fileExt === 'pdf') ? 'homeopathy-media/pdf-notes' : 'homeopathy-media/attachments';
        console.log(`[updateLesson] Document file found without Cloudinary URL, uploading now: "${f.originalname}" to folder: ${folder}`);
        try {
          const { cleanBaseName } = extractCleanNameAndExt(f.originalname, fileExt);
          const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e6)}`;
          const publicId = fileExt ? `${cleanBaseName}-${uniqueSuffix}.${fileExt}` : `${cleanBaseName}-${uniqueSuffix}`;
          const uploaded = await uploadBufferToCloudinary(f, folder, {
            resource_type: 'auto',
            public_id: publicId,
            timeout: 120000,
          });
          console.log(`[PDF/DOC UPLOAD] Cloudinary upload successful: ${uploaded.secure_url}`);
          f.secure_url = uploaded.secure_url;
          f.url = uploaded.secure_url;
          f.path = uploaded.secure_url;
          f.public_id = uploaded.public_id;
          f.resource_type = uploaded.resource_type || 'auto';
          f.mimetype = (fileMime === 'application/pdf' || fileExt === 'pdf') ? 'application/pdf' : (f.mimetype || 'application/octet-stream');
        } catch (uploadErr) {
          console.error(`[PDF/DOC UPLOAD] Cloudinary upload FAILED: ${uploadErr.message || uploadErr}`);
          return res.status(500).json({
            success: false,
            message: 'Failed to upload document file to Cloudinary storage.',
            error: uploadErr.message,
          });
        }
      }
    }

    filesList.forEach((f) => {
      if (f && (f.secure_url || f.url || f.path || f.filename)) {
        const rawFileUrl = [f.secure_url, f.url, f.path].find(isStoredFileUrl) || '';
        const fileUrl = rawFileUrl ? normalizeFileUrl(rawFileUrl) : '';
        const fileTitle = f.originalname || f.filename || 'Resource';
        const field = (f.fieldname || '').toLowerCase();
        const fileMimeType = (f.mimetype || (f.originalname ? mimeTypes.lookup(f.originalname) : '') || '').toLowerCase();
        const fileExt = path.extname(f.originalname || f.filename || '').toLowerCase().replace('.', '');
        const explicitFileCat = (f.uploadType || f.category || f.upload_type || req.body.uploadType || req.body.upload_type || req.body.category || req.body.resourceCategory || '').toString().toLowerCase().trim();

        let explicitResourceType = f.resource_type;
        if (!explicitResourceType) {
          if (fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt)) {
            explicitResourceType = 'video';
          } else if (fileMimeType === 'application/pdf' || fileExt === 'pdf' || ALLOWED_DOC_FORMATS.includes(fileExt)) {
            explicitResourceType = 'raw';
          } else {
            explicitResourceType = 'auto';
          }
        }

        const publicId = f.public_id || (fileUrl.includes('cloudinary.com') ? (getPublicIdFromUrl(fileUrl) || '') : '') || '';
        const secureUrl = (f.secure_url && f.secure_url.startsWith('http')) ? f.secure_url : fileUrl;

        const fileObj = {
          title: fileTitle,
          url: fileUrl,
          public_id: publicId,
          secure_url: secureUrl,
          fileUrl: secureUrl,
          documentUrl: secureUrl,
          path: secureUrl,
          resource_type: explicitResourceType,
          mimetype: fileMimeType,
          size: f.bytes || f.size || 0,
        };

        if (explicitFileCat === 'pdf_note' || explicitFileCat === 'pdfnotes' || explicitFileCat === 'pdf_notes' || field === 'pdfnotes' || field === 'pdfnote' || field === 'pdf_note' || field === 'pdf_notes' || field.startsWith('pdfnotes')) {
          targetLesson.pdfNotes.push(fileObj);
          registerExplicitCategory(fileObj, 'pdfNotes');
        } else if (explicitFileCat === 'assignment' || explicitFileCat === 'assignments' || field === 'assignments' || field === 'assignment' || field === 'assignmentfiles' || field === 'assignmentfile' || field.startsWith('assignment')) {
          targetLesson.assignments.push(fileObj);
          registerExplicitCategory(fileObj, 'assignments');
        } else if (explicitFileCat === 'attachment' || explicitFileCat === 'attachments' || field === 'attachments' || field === 'attachment' || field.startsWith('attachment')) {
          targetLesson.attachments.push(fileObj);
          registerExplicitCategory(fileObj, 'attachments');
        } else if (field === 'videourl' || field === 'video' || field === 'videofile') {
          targetLesson.videoUrl = fileUrl;
          if (!targetLesson.videoParts.some((p) => p.url === fileUrl)) {
            targetLesson.videoParts.push(fileObj);
          }
          registerExplicitCategory(fileObj, 'videoParts');
        } else if (field === 'videoparts' || field === 'videopart' || field.startsWith('videoparts') || field === 'videos') {
          targetLesson.videoParts.push(fileObj);
          if (!targetLesson.videoUrl) targetLesson.videoUrl = fileUrl;
          registerExplicitCategory(fileObj, 'videoParts');
        } else if (field === 'pdf' || field === 'pdffile' || field === 'pdffiles' || field === 'pdfs') {
          if (explicitFileCat === 'assignment' || (targetLesson.lessonType || '').toLowerCase().includes('assign')) {
            targetLesson.assignments.push(fileObj);
            registerExplicitCategory(fileObj, 'assignments');
          } else if (explicitFileCat === 'attachment') {
            targetLesson.attachments.push(fileObj);
            registerExplicitCategory(fileObj, 'attachments');
          } else {
            targetLesson.pdfNotes.push(fileObj);
            registerExplicitCategory(fileObj, 'pdfNotes');
          }
        } else if (field === 'file' || field === 'lessonfile' || field === 'uploadfileorlink' || field === 'files') {
          if ((targetLesson.lessonType || '').toLowerCase().includes('assign')) {
            targetLesson.assignments.push(fileObj);
            registerExplicitCategory(fileObj, 'assignments');
          } else if (fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt)) {
            targetLesson.videoUrl = fileUrl;
            if (!targetLesson.videoParts.some((p) => p.url === fileUrl)) targetLesson.videoParts.push(fileObj);
            registerExplicitCategory(fileObj, 'videoParts');
          } else {
            targetLesson.attachments.push(fileObj);
            registerExplicitCategory(fileObj, 'attachments');
          }
        } else if ((targetLesson.lessonType || '').toLowerCase().includes('assign')) {
          targetLesson.assignments.push(fileObj);
          registerExplicitCategory(fileObj, 'assignments');
        } else if (fileMimeType.startsWith('video/') || ALLOWED_VIDEO_FORMATS.includes(fileExt)) {
          targetLesson.videoUrl = fileUrl;
          if (!targetLesson.videoParts.some((p) => p.url === fileUrl)) targetLesson.videoParts.push(fileObj);
          registerExplicitCategory(fileObj, 'videoParts');
        } else {
          targetLesson.attachments.push(fileObj);
          registerExplicitCategory(fileObj, 'attachments');
        }
      }
    });

    // Filter out fake / placeholder Cloudinary URLs (such as hardcoded wrong cloud names like doxb5l5vf)
    if (targetLesson.videoParts && targetLesson.videoParts.length > 0) {
      targetLesson.videoParts = targetLesson.videoParts.filter((p) => {
        if (!p) return false;
        if (p.storageProvider === 's3' && (isValidS3MediaKey(p.s3Key, 'videos') || Boolean(p.s3Key))) return true;
        if (p.storageProvider === 's3' || Boolean(p.s3Key)) return true;
        if (!p.url) return false;
        if (p.url.includes('doxb5l5vf')) {
          console.warn(`[updateLesson] Rejecting fake placeholder video URL with invalid cloud name doxb5l5vf: "${p.url}"`);
          return false;
        }
        return true;
      });
    }

    if (targetLesson.videoUrl && targetLesson.videoUrl.includes('doxb5l5vf')) {
      console.warn(`[updateLesson] Rejecting fake placeholder videoUrl: "${targetLesson.videoUrl}"`);
      targetLesson.videoUrl = '';
    }

    if (targetLesson.videoUrl && !isMeetingUrlOrSlug(targetLesson.videoUrl) && isMediaOrRecordingUrl(targetLesson.videoUrl) && targetLesson.videoParts.length === 0) {
      targetLesson.videoParts.push({ title: targetLesson.lessonTitle || 'Video Part 1', url: targetLesson.videoUrl, secure_url: targetLesson.videoUrl, resource_type: 'video' });
    }

    // Preserve and synchronize S3 video references on the lesson subdocument
    const incomingS3Key = (req.body.videoS3Key || req.body.s3Key || (targetLesson.videoParts?.[0] && targetLesson.videoParts[0].s3Key) || '').trim();
    const incomingStorage = (req.body.storageProvider || (incomingS3Key ? 's3' : '')).trim();
    if (incomingS3Key && isValidVideoS3Key(incomingS3Key)) {
      targetLesson.videoS3Key = incomingS3Key;
      targetLesson.s3Key = incomingS3Key;
      targetLesson.storageProvider = incomingStorage || 's3';
    }

    const savedS3Key = targetLesson.videoS3Key || targetLesson.s3Key;
    if (savedS3Key && isValidVideoS3Key(savedS3Key) && (!targetLesson.videoParts || targetLesson.videoParts.length === 0)) {
      const rawFileName = savedS3Key.split('/').pop() || 'Video';
      const cleanFileName = rawFileName.replace(/^\d+-([0-9a-fA-F-]+-)?/, '');
      targetLesson.videoParts = [{
        title: targetLesson.lessonTitle || cleanFileName || 'Video Part 1',
        fileName: cleanFileName || rawFileName,
        storageProvider: 's3',
        s3Key: savedS3Key,
        resourceType: 'video',
        contentType: 'video/mp4',
        uploadStatus: 'uploaded',
        url: '',
        secure_url: '',
      }];
    }

    const isolated = sanitizeAndIsolateResourceArrays({
      videoParts: targetLesson.videoParts,
      pdfNotes: targetLesson.pdfNotes,
      assignments: targetLesson.assignments,
      attachments: targetLesson.attachments,
      explicitCategoryMap,
    });
    targetLesson.videoParts = isolated.videoParts;
    targetLesson.pdfNotes = isolated.pdfNotes;
    targetLesson.assignments = isolated.assignments;
    targetLesson.attachments = isolated.attachments;

    console.log('========== LESSON RESOURCE SAVE ==========');
    console.log(`pdfNotes count: ${targetLesson.pdfNotes.length}`);
    console.log(`assignments count: ${targetLesson.assignments.length}`);
    console.log(`attachments count: ${targetLesson.attachments.length}`);
    console.log('PDF NOTES:');
    console.log(JSON.stringify(targetLesson.pdfNotes, null, 2));
    console.log('ASSIGNMENTS:');
    console.log(JSON.stringify(targetLesson.assignments, null, 2));
    console.log('ATTACHMENTS:');
    console.log(JSON.stringify(targetLesson.attachments, null, 2));
    const s3UpdatePart = (targetLesson.videoParts || []).find((p) => p.storageProvider === 's3' && p.s3Key && isValidVideoS3Key(p.s3Key));
    const rawUpdatedS3Key = req.body.videoS3Key || req.body.s3Key || (s3UpdatePart ? s3UpdatePart.s3Key : '') || (getS3KeyFromUrl(targetLesson.videoUrl) || '');
    const updatedS3Key = isValidVideoS3Key(rawUpdatedS3Key) ? rawUpdatedS3Key : '';
    if (updatedS3Key) {
      targetLesson.videoS3Key = updatedS3Key;
      targetLesson.s3Key = updatedS3Key;
      targetLesson.storageProvider = 's3';
    }

    if (!targetLesson.videoBytes && targetLesson.videoParts && targetLesson.videoParts.length > 0) {
      const firstPart = targetLesson.videoParts[0];
      targetLesson.videoBytes = Number(firstPart.bytes || firstPart.fileSize || firstPart.size) || 0;
    }
    if (!targetLesson.videoDuration && targetLesson.videoParts && targetLesson.videoParts.length > 0) {
      const firstPart = targetLesson.videoParts[0];
      targetLesson.videoDuration = Number(firstPart.duration || firstPart.videoDuration) || 0;
    }
    if (targetLesson.videoParts && targetLesson.videoParts.length > 0) {
      targetLesson.videoParts.forEach((part) => {
        const partBytes = Number(part.bytes || part.fileSize || part.size) || 0;
        const partDur = Number(part.duration || part.videoDuration) || 0;
        const finalPartBytes = partBytes > 0 ? partBytes : (Number(targetLesson.videoBytes) > 0 ? Number(targetLesson.videoBytes) : 0);
        const finalPartDur = partDur > 0 ? partDur : (Number(targetLesson.videoDuration) > 0 ? Number(targetLesson.videoDuration) : 0);
        part.bytes = finalPartBytes;
        part.fileSize = finalPartBytes;
        part.size = finalPartBytes;
        part.duration = finalPartDur;
        part.videoDuration = finalPartDur;
      });
    }
    if ((!targetLesson.durationOrPages || targetLesson.durationOrPages === '0 sec') && Number(targetLesson.videoDuration) > 0) {
      targetLesson.durationOrPages = `${Math.round(targetLesson.videoDuration)} sec`;
    }

    const targetVideoKey = targetLesson.videoS3Key || targetLesson.s3Key || (targetLesson.videoParts?.[0] && targetLesson.videoParts[0].s3Key) || '';
    if (targetVideoKey) {
      try {
        const conversion = await VideoConversion.findOne({ originalS3Key: targetVideoKey }).lean();
        if (conversion) {
          targetLesson.m4vConversionStatus = conversion.status;
          if (conversion.status === 'completed' && conversion.m4vS3Key) {
            targetLesson.m4vS3Key = conversion.m4vS3Key;
            targetLesson.m4vStorageProvider = 's3';
            if (Array.isArray(targetLesson.videoParts)) {
              targetLesson.videoParts.forEach((vp) => {
                if (vp.s3Key === targetVideoKey) {
                  vp.m4vS3Key = conversion.m4vS3Key;
                  vp.m4vStorageProvider = 's3';
                  vp.m4vConversionStatus = conversion.status;
                }
              });
            }
          }
        }
      } catch (err) {
        console.warn('[updateLesson] VideoConversion lookup warning:', err.message);
      }
    }

    await course.save();

    const serializedLesson = await serializeLesson(targetLesson, req);
    void logAdminEvent(req, {
      actionType: 'lesson_updated',
      category: 'course',
      title: 'Lesson updated',
      description: `Updated lesson "${targetLesson.lessonTitle}" in ${course.courseTitle || course.courseId}`,
      metadata: {
        courseId: course.courseId || String(course._id),
        courseName: course.courseTitle || '',
        moduleId: String(moduleId),
        lessonId: String(targetLesson._id),
        lessonTitle: targetLesson.lessonTitle || '',
      },
    });
    return res.status(200).json({
      success: true,
      message: 'Lesson updated successfully',
      data: serializedLesson,
      lesson: serializedLesson,
    });
  } catch (error) {
    // Cleanup uploaded files on failure
    const filesList = [];
    if (req.file) filesList.push(req.file);
    if (req.files) {
      if (Array.isArray(req.files)) filesList.push(...req.files);
      else filesList.push(...Object.values(req.files).flat());
    }
    filesList.forEach(f => {
      if (f.secure_url) safeDeleteUnreferencedCloudinaryUrls([f.secure_url]).catch(err => console.error('Safe cleanup failed:', err));
    });

    console.error("🔥 FULL ERROR STACK (updateLesson):", error.stack || error);
    return res.status(500).json({ 
      success: false, 
      message: "Failed to update lesson", 
      error: error.message 
    });
  }
};

exports.deleteLesson = async (req, res) => {
  try {
    const { courseId, moduleId, lessonId } = req.params;

    if (!isValidObjectId(moduleId) || !isValidObjectId(lessonId)) {
      return res.status(400).json({ success: false, message: 'Invalid module or lesson ID format' });
    }

    const query = {
      $or: [
        { courseId: courseId },
        { _id: mongoose.Types.ObjectId.isValid(courseId) ? courseId : null },
      ],
      "modules._id": moduleId
    };

    // 1. Fetch the course first to extract file paths before deletion
    const course = await Course.findOne(query);
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course or module not found' });
    }

    const targetModule = course.modules.id(moduleId);
    const targetLesson = targetModule ? targetModule.lessons.id(lessonId) : null;

    if (!targetLesson) {
      return res.status(404).json({ success: false, message: 'Lesson not found' });
    }

    // Collect local paths or Cloudinary URLs associated with this lesson across all fields.
    const filesToDelete = [];
    if (targetLesson.videoUrl) {
      filesToDelete.push(targetLesson.videoUrl);
    }
    if (Array.isArray(targetLesson.videoParts)) {
      targetLesson.videoParts.forEach((f) => {
        const fileUrl = typeof f === 'object' ? f.url : f;
        if (fileUrl) filesToDelete.push(fileUrl);
      });
    }
    if (Array.isArray(targetLesson.pdfNotes)) {
      targetLesson.pdfNotes.forEach((f) => {
        const fileUrl = typeof f === 'object' ? f.url : f;
        if (fileUrl) filesToDelete.push(fileUrl);
      });
    }
    if (Array.isArray(targetLesson.assignments)) {
      targetLesson.assignments.forEach((f) => {
        const fileUrl = typeof f === 'object' ? f.url : f;
        if (fileUrl) filesToDelete.push(fileUrl);
      });
    }
    if (Array.isArray(targetLesson.attachments)) {
      targetLesson.attachments.forEach((f) => {
        const fileUrl = typeof f === 'object' ? f.url : f;
        if (fileUrl) filesToDelete.push(fileUrl);
      });
    }

    const lessonS3Keys = collectLessonS3Keys(targetLesson);

    // 2. Perform the atomic pull from the nested array
    const updatedCourse = await Course.findOneAndUpdate(
      query,
      { $pull: { "modules.$.lessons": { _id: lessonId } } },
      { new: true }
    );

    if (!updatedCourse) {
      return res.status(404).json({ success: false, message: 'Course, module, or lesson not found' });
    }

    if (lessonS3Keys.length > 0) {
      await safeDeleteUnreferencedS3Keys(lessonS3Keys);
    }

    // 3. Clean up the physical / Cloudinary files gracefully
    const uniqueUrls = [...new Set(filesToDelete.filter(Boolean))];
    await Promise.all(
      uniqueUrls.map(async (filePath) => {
        if (filePath && filePath.includes('cloudinary.com')) {
          await safeDeleteUnreferencedCloudinaryUrls([filePath]);
          return;
        }

        if (filePath && filePath.startsWith('/uploads/')) {
          const absolutePath = path.join(__dirname, '..', filePath.replace(/^\//, ''));
          fs.unlink(absolutePath, (err) => {
            if (err && err.code !== 'ENOENT') {
              console.error(`Failed to delete local file ${absolutePath}:`, err);
            }
          });
        }
      })
    );

    const serializedCourse = await serializeCourse(updatedCourse, req);

    void logAdminEvent(req, {
      actionType: 'lesson_deleted',
      category: 'course',
      title: 'Lesson deleted',
      description: `Deleted lesson "${targetLesson.lessonTitle || lessonId}" from ${course.courseTitle || course.courseId}`,
      metadata: {
        courseId: course.courseId || String(course._id),
        courseName: course.courseTitle || '',
        moduleId: String(moduleId),
        lessonId: String(lessonId),
        lessonTitle: targetLesson.lessonTitle || '',
      },
    });

    return res.status(200).json({ 
      success: true, 
      message: 'Lesson deleted successfully', 
      data: serializedCourse 
    });
  } catch (error) {
    console.error("Error deleting lesson:", error);
    return res.status(500).json({ success: false, message: 'Failed to delete lesson', error: error.message });
  }
};

exports.processAttachments = processAttachments;

// Forward recording functions for backward-compatibility with routes
const recordingController = require('./recordingController');
exports.getLiveRecords = recordingController.getLiveRecords;
exports.uploadRecording = recordingController.uploadRecording;

exports.serializeLesson = serializeLesson;

// ==========================================
// COURSE ENROLLMENT COUNTS (Admin Dashboard)
// ==========================================
exports.getEnrollmentCounts = async (req, res) => {
  try {
    // 1. Aggregate enrolled student counts across the legacy and multi-course fields
    const countData = await Student.aggregate([
      {
        $match: {
          accountStatus: 'Approved' // Only count approved students
        }
      },
      {
        $project: {
          allCourseIds: {
            $concatArrays: [
              { $cond: [{ $isArray: '$courseIds' }, '$courseIds', []] },
              { $cond: [{ $ifNull: ['$courseId', false] }, ['$courseId'], []] },
              { $cond: [{ $ifNull: ['$courseRef', false] }, [{ $toString: '$courseRef' }], []] },
              { $cond: [{ $ifNull: ['$course', false] }, ['$course'], []] }
            ]
          }
        }
      },
      {
        $unwind: '$allCourseIds'
      },
      {
        $project: {
          cleanCourseId: { $toLower: { $trim: { input: '$allCourseIds' } } }
        }
      },
      {
        $match: {
          cleanCourseId: { $ne: '' }
        }
      },
      {
        $group: {
          _id: '$cleanCourseId',
          studentIds: { $addToSet: '$_id' }
        }
      }
    ]);

    // 2. Fetch all courses
    const courses = await Course.find({}).select('_id courseId courseTitle status category price');

    // 3. Create a map to accumulate counts per course, defaulting to 0
    const enrollmentMap = new Map();
    
    courses.forEach(course => {
      enrollmentMap.set(course._id.toString(), {
        _id: course._id,
        courseId: course.courseId || null,
        courseName: course.courseTitle,
        studentIdsSet: new Set()
      });
    });

    // 4. Map the aggregated counts back to specific Course objects
    countData.forEach(item => {
      const idKey = item._id; // this is the lowercased, trimmed ID string
      let matchedCourseId = null;

      for (const course of courses) {
        if (
          (course._id.toString().toLowerCase() === idKey) ||
          (course.courseId && course.courseId.toLowerCase() === idKey) ||
          (course.courseTitle && course.courseTitle.toLowerCase() === idKey)
        ) {
          matchedCourseId = course._id.toString();
          break;
        }
      }

      if (matchedCourseId) {
        const courseData = enrollmentMap.get(matchedCourseId);
        // Add all student IDs from this group to the course's unique set
        item.studentIds.forEach(studentId => {
          courseData.studentIdsSet.add(studentId.toString());
        });
      }
    });

    // 5. Transform map to final array format
    const finalData = Array.from(enrollmentMap.values()).map(courseData => {
      return {
        courseId: courseData.courseId,
        courseName: courseData.courseName,
        enrolledStudentCount: courseData.studentIdsSet.size
      };
    });

    res.status(200).json({
      success: true,
      data: finalData
    });

  } catch (error) {
    console.error("Error fetching enrollment counts:", error);
    res.status(500).json({ success: false, message: 'Server error fetching enrollment counts', error: error.message });
  }
};

exports.serializeLesson = serializeLesson;
exports.serializeCourse = serializeCourse;
exports.serializeModule = serializeModule;


// Exposed for tests.
exports.hasStoredFile = hasStoredFile;
