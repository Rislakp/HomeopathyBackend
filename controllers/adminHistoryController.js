const ActivityLog = require('../models/ActivityLog');
const Activity = require('../models/Activity');
const memoryCache = require('../utils/cache');
const { serializeHistoryEntry } = require('../services/activityLogService');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses `from` / `to` query parameters.
 * Date-only values (`YYYY-MM-DD`) are interpreted in IST (+05:30) day boundaries.
 */
function parseDateBoundary(rawValue, isEndOfDay = false) {
  if (rawValue === undefined || rawValue === null) return null;
  const trimmed = String(rawValue).trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = isEndOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
    const parsed = new Date(`${trimmed}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? 'INVALID' : parsed;
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? 'INVALID' : parsed;
}

function buildTypeCondition(typeFilter) {
  const cleanType = String(typeFilter || '').trim().toLowerCase();
  if (!cleanType || cleanType === 'all') return null;

  const aliases = {
    login: ['login', 'logout', 'admin_login', 'auth'],
    lesson_view: [
      'lesson_view',
      'lesson_viewed',
      'lesson_completed',
      'course_viewed',
      'pdf_viewed',
      'video_watched',
      'content_item_completed',
      'content_item_progressed',
      'student_learning',
    ],
    exam: ['exam', 'exam_started', 'exam_submitted', 'exam_created', 'exam_updated', 'exam_published', 'exam_deleted'],
    live_class: ['live_class', 'live_class_viewed', 'live_class_created', 'live_class_updated', 'live_class_deleted', 'webinar'],
    course: ['course', 'course_created', 'course_updated', 'course_deleted', 'lesson_created', 'lesson_updated', 'lesson_deleted'],
    student: ['student', 'student_created', 'student_updated', 'student_approved', 'student_rejected', 'student_status_updated', 'student_deleted'],
    faculty: ['faculty', 'faculty_created', 'faculty_updated', 'faculty_deleted'],
    subscription: ['subscription', 'subscription_created', 'subscription_updated', 'subscription_deleted'],
  };

  const candidates = aliases[cleanType] || [cleanType];
  return {
    $or: [
      { category: { $in: candidates } },
      { actionType: { $in: candidates } },
    ],
  };
}

/**
 * Queries legacy Activity documents when ActivityLog has not yet captured older records.
 */
async function queryLegacyActivitiesFallback({ tab, fromDate, toDate, search, type, sortDir, page, limit }) {
  const andConditions = [];
  if (tab === 'student') {
    andConditions.push({
      $or: [
        { type: { $in: ['student', 'student_learning', 'login'] } },
        { action: { $regex: /(lesson|pdf|video|study_time|course_progress|login|exam_start|exam_submit)/i } },
      ],
    });
  } else if (tab === 'admin') {
    andConditions.push({
      type: { $nin: ['student_learning', 'login'] },
    });
  }

  if (fromDate || toDate) {
    const range = {};
    if (fromDate) range.$gte = fromDate;
    if (toDate) range.$lte = toDate;
    andConditions.push({ createdAt: range });
  }

  if (type && type !== 'all') {
    const regex = new RegExp(escapeRegex(type), 'i');
    andConditions.push({ $or: [{ type: regex }, { action: regex }] });
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    andConditions.push({
      $or: [
        { title: regex },
        { description: regex },
        { action: regex },
      ],
    });
  }

  const filter = andConditions.length > 0 ? { $and: andConditions } : {};
  const skip = (page - 1) * limit;

  const [docs, total] = await Promise.all([
    Activity.find(filter)
      .sort({ createdAt: sortDir })
      .skip(skip)
      .limit(limit)
      .lean(),
    Activity.countDocuments(filter),
  ]);

  return {
    items: (docs || []).map(serializeHistoryEntry),
    total: Number(total || 0),
  };
}

/**
 * @route   GET /api/admin/history
 * @route   GET /api/v1/admin/history
 * @desc    Fetch paginated, filterable Student & Admin audit history logs
 * @access  Private (Admin / Superadmin)
 */
exports.getAdminHistory = async (req, res) => {
  try {
    const rawTab = String(req.query?.tab || req.query?.actorType || 'student')
      .trim()
      .toLowerCase();
    if (!['student', 'admin', 'all'].includes(rawTab)) {
      return res.status(400).json({
        success: false,
        message: 'tab must be one of: student, admin, all',
      });
    }

    const page = req.query?.page !== undefined ? Number(req.query.page) : 1;
    const limit = req.query?.limit !== undefined ? Number(req.query.limit) : 20;
    if (!Number.isInteger(page) || page < 1) {
      return res.status(400).json({
        success: false,
        message: 'page must be an integer >= 1',
      });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({
        success: false,
        message: 'limit must be an integer between 1 and 100',
      });
    }

    const fromDate = parseDateBoundary(req.query?.from, false);
    const toDate = parseDateBoundary(req.query?.to, true);
    if (fromDate === 'INVALID' || toDate === 'INVALID') {
      return res.status(400).json({
        success: false,
        message: 'Invalid from/to date format. Use ISO-8601 or YYYY-MM-DD.',
      });
    }
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      return res.status(400).json({
        success: false,
        message: 'from date must not be later than to date.',
      });
    }

    const search = String(req.query?.search || '').trim();
    const type = String(req.query?.type || req.query?.category || '').trim();
    const sortParam = String(req.query?.sort || 'newest').trim().toLowerCase();
    const sortDir = sortParam === 'oldest' || sortParam === 'asc' ? 1 : -1;

    const cacheKey = `admin_history_${rawTab}_${fromDate ? fromDate.toISOString() : ''}_${toDate ? toDate.toISOString() : ''}_${search}_${type}_${sortDir}_${page}_${limit}`;
    const cached = memoryCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const andConditions = [];
    if (rawTab !== 'all') {
      andConditions.push({ actorType: rawTab });
    }

    if (fromDate || toDate) {
      const range = {};
      if (fromDate) range.$gte = fromDate;
      if (toDate) range.$lte = toDate;
      andConditions.push({ timestamp: range });
    }

    const typeCond = buildTypeCondition(type);
    if (typeCond) {
      andConditions.push(typeCond);
    }

    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      andConditions.push({
        $or: [
          { actorName: regex },
          { actorEmail: regex },
          { actorId: regex },
          { title: regex },
          { description: regex },
          { actionType: regex },
          { 'metadata.courseName': regex },
          { 'metadata.lessonTitle': regex },
          { 'metadata.examTitle': regex },
        ],
      });
    }

    const filter = andConditions.length > 0 ? { $and: andConditions } : {};
    const skip = (page - 1) * limit;

    const [docs, totalCount] = await Promise.all([
      ActivityLog.find(filter)
        .sort({ timestamp: sortDir, createdAt: sortDir })
        .skip(skip)
        .limit(limit)
        .lean(),
      ActivityLog.countDocuments(filter),
    ]);

    let items = (docs || []).map(serializeHistoryEntry);
    let total = Number(totalCount || 0);

    // Seamless fallback to legacy Activity collection if ActivityLog has no matching entries yet
    if (total === 0 && page === 1) {
      const hasAnyActivityLogs = await ActivityLog.countDocuments(
        rawTab === 'all' ? {} : { actorType: rawTab }
      );
      if (hasAnyActivityLogs === 0) {
        const legacy = await queryLegacyActivitiesFallback({
          tab: rawTab,
          fromDate,
          toDate,
          search,
          type,
          sortDir,
          page,
          limit,
        });
        items = legacy.items;
        total = legacy.total;
      }
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const hasMore = page * limit < total;

    const payload = {
      success: true,
      data: items,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore,
        hasPrevPage: page > 1,
        hasNextPage: hasMore,
      },
      filters: {
        tab: rawTab,
        from: fromDate ? fromDate.toISOString() : null,
        to: toDate ? toDate.toISOString() : null,
        search,
        type: type || 'all',
        sort: sortDir === 1 ? 'oldest' : 'newest',
      },
    };

    memoryCache.set(cacheKey, payload, 15);
    return res.status(200).json(payload);
  } catch (error) {
    console.error('[AdminHistoryController] Error fetching admin history:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch activity history',
      error: error.message,
    });
  }
};
