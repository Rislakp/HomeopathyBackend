const Activity = require('../models/Activity');
const memoryCache = require('./cache');
const { recordActivityLog } = require('../services/activityLogService');

/**
 * Helper utility function to log platform activities into MongoDB.
 * Ensures safe execution without interrupting main controller logic.
 *
 * @param {Object} params
 * @param {string} params.title - Activity title (e.g., "New student registration", "Exam published")
 * @param {string} params.description - Activity description (e.g., "Dr. Aris Thorne joined Materia Medica 101")
 * @param {string} params.type - Activity category (e.g., 'student', 'webinar', 'payment', 'exam')
 * @param {string|mongoose.Types.ObjectId} [params.adminId] - Admin ID (optional)
 * @param {string|mongoose.Types.ObjectId} [params.actor] - Actor ID (optional)
 * @returns {Promise<Object|null>} The saved Activity document or null on error
 */
const logActivity = async ({
  title,
  description,
  type = 'general',
  adminId = null,
  actor = null,
  actorType = '',
  actorName = '',
  actorEmail = '',
  action = '',
  courseId = null,
  moduleId = '',
  lessonId = '',
  metadata = null,
  dedupeWindowMs = 0,
}) => {
  try {
    if (!title || !description) {
      console.warn('[ActivityLogger] Warning: missing required fields (title or description).');
      return null;
    }

    const mongoose = require('mongoose');
    const isDbConnected = mongoose.connection?.readyState === 1;
    const isMockedActivity = Activity.create !== mongoose.Model.create;
    const now = new Date();
    const activity =
      isDbConnected || isMockedActivity
        ? await Activity.create({
            title,
            description,
            type: type || 'general',
            adminId: adminId || actor || null,
            actor: actor || adminId || null,
            action,
            courseId,
            moduleId,
            lessonId,
            metadata,
            createdAt: now,
          })
        : null;

    const inferredActorType =
      actorType ||
      (String(type || '').toLowerCase().includes('student') ? 'student' : 'admin');
    const resolvedAction = action || type || 'general';
    const noisyAction = [
      'study_time_recorded',
      'lesson_progressed',
      'content_item_progressed',
    ].includes(resolvedAction);

    await recordActivityLog({
      actorType: inferredActorType,
      actorId: actor || adminId || null,
      actorName,
      actorEmail,
      actionType: resolvedAction,
      category: type,
      title,
      description,
      metadata: {
        ...(metadata && typeof metadata === 'object' ? metadata : {}),
        ...(courseId ? { courseId: String(courseId) } : {}),
        ...(moduleId ? { moduleId: String(moduleId) } : {}),
        ...(lessonId ? { lessonId: String(lessonId) } : {}),
      },
      dedupeWindowMs: dedupeWindowMs || (noisyAction ? 120000 : 0),
      dedupeKey: `${courseId || ''}:${moduleId || ''}:${lessonId || ''}`,
      timestamp: now,
    });

    // The activity feed is short-lived cached data; invalidate all variants so
    // a newly persisted student action is immediately visible on the next load.
    memoryCache.del('recent_activities_');
    memoryCache.del('admin_history_');

    return activity;
  } catch (error) {
    console.error('[ActivityLogger] Error logging activity:', error.message);
    return null;
  }
};

/**
 * Optional Express middleware helper to log activity automatically on HTTP response finish
 */
const activityLoggerMiddleware = ({ type, getTitle, getDescription }) => {
  return (req, res, next) => {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const title = typeof getTitle === 'function' ? getTitle(req) : getTitle;
        const description = typeof getDescription === 'function' ? getDescription(req) : getDescription;
        const adminId = req.admin?._id || req.user?._id || req.user?.id || null;

        if (title && description) {
          logActivity({ title, description, type, adminId });
        }
      }
    });
    next();
  };
};

module.exports = {
  logActivity,
  activityLoggerMiddleware,
};
