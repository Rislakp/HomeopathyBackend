/**
 * True when a lesson file resource (PDF note, assignment, attachment) points at
 * a stored file. A failed upload used to be saved with just the file name
 * ("pg 5 Q.pdf", or ".../uploads/pg 5 Q.pdf" once made absolute): students then
 * saw a broken, duplicated entry that 404s.
 */
const fs = require('fs');
const path = require('path');
const { normalizeS3Reference } = require('./s3MediaSigner');

const LOCAL_UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
const API_HOSTS = (process.env.API_PUBLIC_HOSTS || 'api.whitecoat.academy')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

const hasStoredFile = (item) => {
  if (!item || typeof item !== 'object') return false;
  if (String(item.s3Key || item.key || '').trim()) return true;
  if (String(item.public_id || item.publicId || '').trim()) return true;
  const raw = String(item.secure_url || item.secureUrl || item.url || item.fileUrl || '').trim();
  if (!raw) return false;
  let pathname = '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (!API_HOSTS.includes(parsed.hostname.toLowerCase())) return true;
      pathname = parsed.pathname;
    } catch (_) {
      return false;
    }
  } else if (raw.startsWith('/')) {
    pathname = raw;
  } else {
    return raw.includes('/'); // an S3 key ("pdfs/...") — a bare file name is not stored anywhere
  }
  const m = /^\/uploads\/(.+)$/.exec(pathname);
  if (!m) return true;
  let rel;
  try { rel = decodeURIComponent(m[1]); } catch (_) { return false; }
  if (rel.includes('/') && normalizeS3Reference(rel)?.s3Key) return true; // /uploads/<s3 key>
  const local = path.join(LOCAL_UPLOADS_DIR, rel);
  return local.startsWith(LOCAL_UPLOADS_DIR + path.sep) && fs.existsSync(local);
};

/** Removes file resources without a stored file from each file list of a lesson. */
const FILE_LISTS = ['pdfNotes', 'assignments', 'attachments'];
function dropUnstoredLessonFiles(lesson) {
  if (!lesson || typeof lesson !== 'object') return lesson;
  for (const field of FILE_LISTS) {
    if (Array.isArray(lesson[field])) lesson[field] = lesson[field].filter(hasStoredFile);
  }
  return lesson;
}

module.exports = { hasStoredFile, dropUnstoredLessonFiles, FILE_LISTS };
