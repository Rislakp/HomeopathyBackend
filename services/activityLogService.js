const mongoose = require('mongoose');
const ActivityLog = require('../models/ActivityLog');
const memoryCache = require('../utils/cache');

const STUDENT_CATEGORIES = new Set([
  'login',
  'lesson_view',
  'exam',
  'live_class',
  'general',
]);

const ADMIN_CATEGORIES = new Set([
  'course',
  'exam',
  'live_class',
  'student',
  'faculty',
  'subscription',
  'auth',
  'general',
]);

/**
 * Formats a relative time label from a timestamp.
 */
function formatTimeAgo(date) {
  if (!date) return 'Recently';
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return 'Recently';
  const diffMs = Math.max(0, Date.now() - parsed.getTime());
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffMs / (1000 * 60));
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

  if (diffSecs < 10) return 'Just now';
  if (diffSecs < 60) return `${diffSecs} secs ago`;
  if (diffMins < 60) return `${diffMins} min${diffMins === 1 ? '' : 's'} ago`;
  if (diffHours < 24) return `${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
  return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`;
}

/**
 * Formats an ISO timestamp into Indian Standard Time (IST, Asia/Kolkata).
 */
function formatISTDateTime(date) {
  if (!date) return '';
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return '';
  try {
    return (
      new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true,
      }).format(parsed) + ' IST'
    );
  } catch (_) {
    return parsed.toISOString();
  }
}

/**
 * Maps an actionType / legacy type into a canonical filter category.
 */
function inferCategory(actionType = '', explicitCategory = '', actorType = 'student') {
  const cat = String(explicitCategory || '').trim().toLowerCase();
  const act = String(actionType || '').trim().toLowerCase();

  if (actorType === 'student' && STUDENT_CATEGORIES.has(cat)) return cat;
  if (actorType === 'admin' && ADMIN_CATEGORIES.has(cat)) return cat;

  if (act.includes('login') || act.includes('logout') || act.includes('session')) {
    return actorType === 'admin' ? 'auth' : 'login';
  }
  if (act.includes('exam') || act.includes('mock') || act.includes('quiz') || cat === 'exam') {
    return 'exam';
  }
  if (act.includes('live') || act.includes('recording') || act.includes('webinar') || cat === 'webinar') {
    return 'live_class';
  }
  if (
    act.includes('lesson') ||
    act.includes('course_viewed') ||
    act.includes('pdf') ||
    act.includes('video') ||
    act.includes('study_time') ||
    act.includes('content_item') ||
    cat === 'student_learning'
  ) {
    return actorType === 'admin' ? 'course' : 'lesson_view';
  }
  if (actorType === 'admin') {
    if (act.includes('course') || act.includes('module')) return 'course';
    if (act.includes('student')) return 'student';
    if (act.includes('faculty')) return 'faculty';
    if (act.includes('subscription') || act.includes('plan')) return 'subscription';
  }
  return 'general';
}

/**
 * Extracts normalized actor details and request metadata safely from Express req.
 */
function resolveActorFromRequest(req, overrides = {}) {
  const adminUser = req?.admin || null;
  const authUser = req?.user || null;
  const source = adminUser || authUser || {};
  const rawRole = String(
    overrides.actorType || source.role || (adminUser ? 'admin' : 'student')
  )
    .toLowerCase()
    .trim();
  const actorType =
    rawRole === 'admin' || rawRole === 'superadmin' || Boolean(adminUser)
      ? 'admin'
      : 'student';

  const rawId =
    overrides.actorId ??
    source.studentId ??
    source.adminId ??
    source._id ??
    source.id ??
    source.userId ??
    null;

  const actorId = rawId ? String(rawId) : null;
  const actorName = String(
    overrides.actorName ||
      source.name ||
      source.fullName ||
      source.email ||
      (actorType === 'admin' ? 'Admin' : 'Student')
  ).trim();
  const actorEmail = String(overrides.actorEmail || source.email || '')
    .trim()
    .toLowerCase();

  const forwarded = req?.headers?.['x-forwarded-for'];
  const ipAddress =
    typeof forwarded === 'string' && forwarded.trim()
      ? forwarded.split(',')[0].trim()
      : req?.ip || req?.connection?.remoteAddress || '';
  const userAgent = String(req?.headers?.['user-agent'] || '').slice(0, 200);

  return {
    actorType,
    actorId,
    actorName,
    actorEmail,
    requestMeta: {
      ...(ipAddress ? { ipAddress } : {}),
      ...(userAgent ? { userAgent } : {}),
    },
  };
}

function getActorLookupTarget(actorId) {
  if (!actorId) return null;
  if (mongoose.Types.ObjectId.isValid(String(actorId))) {
    return String(actorId);
  }
  return String(actorId);
}

/**
 * Resolves a human-readable actor name if callers only passed an ObjectId.
 */
async function enrichActorIdentity({ actorType, actorId, actorName, actorEmail }) {
  if (actorName && actorName.trim() && actorName !== 'Student' && actorName !== 'Admin') {
    return {
      actorName: actorName.trim(),
      actorEmail: String(actorEmail || '').trim().toLowerCase(),
    };
  }
  const cleanId = getActorLookupTarget(actorId);
  if (!cleanId || !mongoose.Types.ObjectId.isValid(cleanId) || mongoose.connection.readyState !== 1) {
    return {
      actorName: actorName || (actorType === 'admin' ? 'Admin' : 'Student'),
      actorEmail: String(actorEmail || '').trim().toLowerCase(),
    };
  }

  try {
    if (actorType === 'admin') {
      const Admin = require('../models/admin.model');
      const doc = await Admin.findById(cleanId).select('name email').lean();
      if (doc) {
        return {
          actorName: doc.name || doc.email || 'Admin',
          actorEmail: String(doc.email || actorEmail || '').trim().toLowerCase(),
        };
      }
    } else {
      const Student = require('../models/Student');
      const doc =
        (await Student.findById(cleanId).select('name fullName email').lean()) ||
        (await Student.findOne({ userId: cleanId }).select('name fullName email').lean());
      if (doc) {
        return {
          actorName: doc.name || doc.fullName || doc.email || 'Student',
          actorEmail: String(doc.email || actorEmail || '').trim().toLowerCase(),
        };
      }
      const User = require('../models/User');
      const userDoc = await User.findById(cleanId).select('name email').lean();
      if (userDoc) {
        return {
          actorName: userDoc.name || userDoc.email || 'Student',
          actorEmail: String(userDoc.email || actorEmail || '').trim().toLowerCase(),
        };
      }
    }
  } catch (_) {
    // Non-fatal fallback
  }

  return {
    actorName: actorName || actorEmail || (actorType === 'admin' ? 'Admin' : 'Student'),
    actorEmail: String(actorEmail || '').trim().toLowerCase(),
  };
}

/**
 * Safely persists an ActivityLog entry without ever throwing into business handlers.
 */
async function recordActivityLog({
  actorType = 'student',
  actorId = null,
  actorName = '',
  actorEmail = '',
  actionType = 'general',
  category = '',
  title,
  description,
  metadata = null,
  dedupeWindowMs = 0,
  dedupeKey = '',
  timestamp = null,
}) {
  try {
    if (!title || !description) return null;

    const isDbConnected = mongoose.connection?.readyState === 1;
    const isMockedModel = ActivityLog.create !== mongoose.Model.create;
    if (!isDbConnected && !isMockedModel) {
      return null;
    }

    const normalizedActorType =
      String(actorType).toLowerCase() === 'admin' ? 'admin' : 'student';
    const normalizedAction = String(actionType || 'general').trim() || 'general';
    const normalizedCategory = inferCategory(
      normalizedAction,
      category,
      normalizedActorType
    );

    if (dedupeWindowMs > 0) {
      const cacheKey = `act_dedupe_${normalizedActorType}_${actorId || 'anon'}_${normalizedAction}_${dedupeKey || title}`;
      if (memoryCache.get(cacheKey)) {
        return null;
      }
      memoryCache.set(cacheKey, true, Math.max(1, Math.ceil(dedupeWindowMs / 1000)));
    }

    const identity = await enrichActorIdentity({
      actorType: normalizedActorType,
      actorId,
      actorName,
      actorEmail,
    });

    const eventTime = timestamp ? new Date(timestamp) : new Date();
    const doc = await ActivityLog.create({
      actorType: normalizedActorType,
      actorId: actorId ? String(actorId) : null,
      actorName: identity.actorName,
      actorEmail: identity.actorEmail,
      actionType: normalizedAction,
      category: normalizedCategory,
      title: String(title).trim(),
      description: String(description).trim(),
      metadata: metadata || null,
      timestamp: eventTime,
      createdAt: eventTime,
    });

    memoryCache.del('recent_activities_');
    memoryCache.del('admin_history_');

    return doc;
  } catch (error) {
    console.error('[ActivityLogService] Non-fatal error logging audit entry:', error.message);
    return null;
  }
}

/**
 * Logs a student portal interaction event safely from a request.
 */
async function logStudentEvent(req, payload) {
  const actor = resolveActorFromRequest(req, {
    actorType: 'student',
    actorId: payload.actorId,
    actorName: payload.actorName,
    actorEmail: payload.actorEmail,
  });

  return recordActivityLog({
    actorType: 'student',
    actorId: actor.actorId,
    actorName: actor.actorName,
    actorEmail: actor.actorEmail,
    actionType: payload.actionType,
    category: payload.category,
    title: payload.title,
    description: payload.description,
    dedupeWindowMs: payload.dedupeWindowMs || 0,
    dedupeKey: payload.dedupeKey || '',
    metadata: {
      ...actor.requestMeta,
      ...(payload.metadata || {}),
    },
  });
}

/**
 * Logs an admin portal action safely from a request.
 */
async function logAdminEvent(req, payload) {
  const actor = resolveActorFromRequest(req, {
    actorType: 'admin',
    actorId: payload.actorId,
    actorName: payload.actorName,
    actorEmail: payload.actorEmail,
  });

  return recordActivityLog({
    actorType: 'admin',
    actorId: actor.actorId,
    actorName: actor.actorName,
    actorEmail: actor.actorEmail,
    actionType: payload.actionType,
    category: payload.category,
    title: payload.title,
    description: payload.description,
    dedupeWindowMs: payload.dedupeWindowMs || 0,
    dedupeKey: payload.dedupeKey || '',
    metadata: {
      ...actor.requestMeta,
      ...(payload.metadata || {}),
    },
  });
}

/**
 * Reusable Express middleware to audit successful (2xx) route invocations asynchronously.
 */
function auditMiddleware({ actorType = 'admin', actionType, category = '', buildEntry }) {
  return (req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      try {
        const entry = typeof buildEntry === 'function' ? buildEntry(req, res) : null;
        if (!entry || !entry.title || !entry.description) return;
        const fn = actorType === 'student' ? logStudentEvent : logAdminEvent;
        fn(req, {
          actionType: entry.actionType || actionType,
          category: entry.category || category,
          title: entry.title,
          description: entry.description,
          metadata: entry.metadata || null,
          dedupeWindowMs: entry.dedupeWindowMs || 0,
          dedupeKey: entry.dedupeKey || '',
        });
      } catch (err) {
        console.error('[AuditMiddleware] Error:', err.message);
      }
    });
    next();
  };
}

/**
 * Serializes either an ActivityLog or legacy Activity record into the unified API shape.
 */
function serializeHistoryEntry(doc) {
  const rawTimestamp = doc.timestamp || doc.createdAt || new Date();
  const actionType = doc.actionType || doc.action || doc.type || 'general';
  const legacyType = String(doc.type || '').toLowerCase();
  const actorType =
    doc.actorType ||
    (legacyType === 'student' ||
    legacyType === 'student_learning' ||
    legacyType === 'login' ||
    actionType.includes('lesson') ||
    actionType.includes('pdf') ||
    actionType.includes('video') ||
    actionType.includes('study_time') ||
    actionType.includes('student_login')
      ? 'student'
      : 'admin');

  const category = inferCategory(actionType, doc.category || doc.type, actorType);
  const metadata =
    doc.metadata && typeof doc.metadata === 'object' ? { ...doc.metadata } : {};

  if (doc.courseId && !metadata.courseId) metadata.courseId = String(doc.courseId);
  if (doc.moduleId && !metadata.moduleId) metadata.moduleId = String(doc.moduleId);
  if (doc.lessonId && !metadata.lessonId) metadata.lessonId = String(doc.lessonId);

  const actorName =
    doc.actorName ||
    metadata.actorName ||
    metadata.studentName ||
    metadata.adminName ||
    (actorType === 'admin' ? 'Admin' : 'Student');

  return {
    id: doc._id ? String(doc._id) : String(doc.id || ''),
    _id: doc._id ? String(doc._id) : String(doc.id || ''),
    actorType,
    actorId: doc.actorId
      ? String(doc.actorId)
      : doc.actor
        ? String(doc.actor)
        : doc.adminId
          ? String(doc.adminId)
          : null,
    actorName,
    actorEmail: doc.actorEmail || metadata.actorEmail || metadata.email || '',
    actionType,
    category,
    type: doc.type || category,
    title: doc.title || 'Platform Activity',
    description: doc.description || '',
    metadata: Object.keys(metadata).length > 0 ? metadata : null,
    timestamp: rawTimestamp,
    createdAt: doc.createdAt || rawTimestamp,
    formattedDateIST: formatISTDateTime(rawTimestamp),
    timeAgo: formatTimeAgo(rawTimestamp),
  };
}

module.exports = {
  STUDENT_CATEGORIES,
  ADMIN_CATEGORIES,
  formatTimeAgo,
  formatISTDateTime,
  inferCategory,
  resolveActorFromRequest,
  recordActivityLog,
  logStudentEvent,
  logAdminEvent,
  auditMiddleware,
  serializeHistoryEntry,
};
