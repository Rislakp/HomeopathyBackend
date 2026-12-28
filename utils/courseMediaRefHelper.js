const Course = require('../models/Course');
const s3Service = require('../services/s3Service');

function extractResourceKeys(res, outSet) {
  if (!res || typeof res !== 'object') return;
  for (const field of ['s3Key', 'mp4S3Key', 'm4vS3Key']) {
    const val = typeof res[field] === 'string' ? res[field].trim() : '';
    if (val) outSet.add(val);
  }
  for (const urlField of ['url', 'secure_url', 'secureUrl', 'fileUrl', 'documentUrl', 'path', 'originalVideoUrl']) {
    const raw = typeof res[urlField] === 'string' ? res[urlField].trim() : '';
    if (raw && s3Service.getS3KeyFromUrl) {
      const k = s3Service.getS3KeyFromUrl(raw);
      if (k) outSet.add(k);
    }
  }
}

function collectLessonS3Keys(lesson) {
  const keys = new Set();
  if (!lesson || typeof lesson !== 'object') return [];
  for (const field of ['s3Key', 'videoS3Key', 'm4vS3Key']) {
    const val = typeof lesson[field] === 'string' ? lesson[field].trim() : '';
    if (val) keys.add(val);
  }
  for (const urlField of ['videoUrl', 'fileUrl', 'documentUrl', 'pdfUrl', 'url', 'path', 'originalVideoUrl']) {
    const raw = typeof lesson[urlField] === 'string' ? lesson[urlField].trim() : '';
    if (raw && s3Service.getS3KeyFromUrl) {
      const k = s3Service.getS3KeyFromUrl(raw);
      if (k) keys.add(k);
    }
  }
  for (const arrField of ['videoParts', 'pdfNotes', 'assignments', 'attachments']) {
    if (Array.isArray(lesson[arrField])) {
      for (const item of lesson[arrField]) {
        extractResourceKeys(item, keys);
      }
    }
  }
  return [...keys];
}

function collectModuleS3Keys(mod) {
  const keys = new Set();
  if (!mod || !Array.isArray(mod.lessons)) return [];
  for (const lesson of mod.lessons) {
    for (const k of collectLessonS3Keys(lesson)) keys.add(k);
  }
  return [...keys];
}

function collectCourseS3Keys(course) {
  const keys = new Set();
  if (!course || typeof course !== 'object') return [];
  if (course.thumbnailMedia) extractResourceKeys(course.thumbnailMedia, keys);
  if (Array.isArray(course.modules)) {
    for (const mod of course.modules) {
      for (const k of collectModuleS3Keys(mod)) keys.add(k);
    }
  }
  return [...keys];
}

function countCourseMediaRefs(course) {
  return collectCourseS3Keys(course).length;
}

/**
 * Counts how many active Course documents still reference a given S3 key.
 */
async function countActiveS3KeyReferences(s3Key, { excludeCourseId = null } = {}) {
  if (!s3Key || !String(s3Key).trim()) return 0;
  const key = String(s3Key).trim();
  const filter = excludeCourseId ? { _id: { $ne: excludeCourseId } } : {};
  const courses = await Course.find(filter).select('thumbnailMedia modules').lean();
  let count = 0;
  for (const c of courses) {
    const keys = collectCourseS3Keys(c);
    if (keys.includes(key)) count += 1;
  }
  return count;
}

/**
 * Deletes S3 keys ONLY if no other Course/Batch still references them.
 */
async function safeDeleteUnreferencedS3Keys(keys, { excludeCourseId = null } = {}) {
  const unique = [...new Set((keys || []).map((k) => String(k || '').trim()).filter(Boolean))];
  const deleted = [];
  const skipped = [];

  for (const key of unique) {
    const refs = await countActiveS3KeyReferences(key, { excludeCourseId });
    if (refs > 0) {
      skipped.push({ key, refs });
      continue;
    }
    try {
      await s3Service.deleteFile(key);
      deleted.push(key);
    } catch (err) {
      console.error(`[SafeMediaDelete] Failed deleting S3 key ${key}:`, err.message);
    }
  }
  return { deleted, skipped };
}

module.exports = {
  collectLessonS3Keys,
  collectModuleS3Keys,
  collectCourseS3Keys,
  countCourseMediaRefs,
  countActiveS3KeyReferences,
  safeDeleteUnreferencedS3Keys,
};
