const mongoose = require('mongoose');
const Student = require('../models/Student');
const Course = require('../models/Course');
const Subscription = require('../models/Subscription');
const SubscriptionRenewalHistory = require('../models/SubscriptionRenewalHistory');
const AdminNotification = require('../models/AdminNotification');
const StudentNotification = require('../models/StudentNotification');
const {
  getStudentSubscription,
  upsertStudentSubscription,
  renewStudentSubscription,
  computeSubscriptionState,
  startOfIstDayUtcMs,
} = require('../services/subscriptionService');
const { createSubscriptionNotification } = require('../services/notificationService');
const { triggerSubscriptionSweepOnDemand } = require('../services/subscriptionSweeper');

async function resolveStudentDoc(studentIdOrUserId) {
  if (!studentIdOrUserId || !mongoose.Types.ObjectId.isValid(studentIdOrUserId)) return null;
  let student = await Student.findById(studentIdOrUserId);
  if (!student) {
    student = await Student.findOne({ userId: studentIdOrUserId });
  }
  return student;
}

function isAdminUser(user) {
  const role = (user?.role || '').toLowerCase().trim();
  return role === 'admin' || role === 'superadmin';
}

function canAccessStudent(reqUser, studentDoc) {
  if (!reqUser || !studentDoc) return false;
  if (isAdminUser(reqUser)) return true;
  const uid = String(reqUser.studentId || reqUser.id || reqUser.userId || '');
  return uid === String(studentDoc._id) || (studentDoc.userId && uid === String(studentDoc.userId));
}

// 1. GET /api/students/:studentId/subscription
exports.getStudentSubscription = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    if (!canAccessStudent(req.user || req.admin, student)) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    const data = await getStudentSubscription(student._id, new Date(), {
      studentDoc: student,
    });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

// 2. POST /api/students/:studentId/subscription
exports.createStudentSubscription = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    const data = await upsertStudentSubscription(
      student._id,
      {
        ...req.body,
        performedBy: req.user?.email || req.admin?.email || 'admin',
      },
      { isUpdate: false }
    );
    return res.status(201).json({ success: true, message: 'Subscription created successfully.', data });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

// 3. PUT /api/students/:studentId/subscription
exports.updateStudentSubscription = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    const data = await upsertStudentSubscription(
      student._id,
      {
        ...req.body,
        performedBy: req.user?.email || req.admin?.email || 'admin',
      },
      { isUpdate: true }
    );
    return res.status(200).json({ success: true, message: 'Subscription updated successfully.', data });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

// 4. GET /api/students/subscriptions
exports.listStudentSubscriptions = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.plan) filter.plan = req.query.plan;

    const [total, subs] = await Promise.all([
      Subscription.countDocuments(filter),
      Subscription.find(filter)
        .populate('studentId', 'name email phone course subscriptionStatus')
        .sort({ expiryDate: 1, updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);

    const now = new Date();
    const items = subs.map((s) => {
      const state = computeSubscriptionState({ plan: s.plan, expiryDate: s.expiryDate, now });
      return {
        subscriptionId: String(s._id),
        studentId: s.studentId?._id ? String(s.studentId._id) : String(s.studentId),
        student: s.studentId && typeof s.studentId === 'object'
          ? { name: s.studentId.name, email: s.studentId.email, phone: s.studentId.phone }
          : null,
        plan: s.plan,
        startDate: s.startDate,
        expiryDate: s.expiryDate,
        status: state.status,
        remainingDays: state.remainingDays,
      };
    });

    return res.status(200).json({
      success: true,
      count: items.length,
      total,
      page,
      limit,
      data: items,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 5. POST /api/students/:studentId/subscription/renew
exports.renewStudentSubscription = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    const result = await renewStudentSubscription(student._id, {
      ...req.body,
      performedBy: req.user?.email || req.admin?.email || 'admin',
    });
    return res.status(200).json({
      success: true,
      activated: result.activated,
      message: result.activated
        ? 'Subscription renewed successfully.'
        : `Renewal recorded with paymentStatus '${req.body.paymentStatus}'; subscription not activated.`,
      data: result.subscription,
      history: result.history,
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, message: err.message });
  }
};

// 6. GET /api/students/:studentId/subscription/history
exports.getStudentSubscriptionHistory = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    if (!canAccessStudent(req.user || req.admin, student)) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    const history = await SubscriptionRenewalHistory.find({ studentId: student._id })
      .sort({ renewalDate: -1, createdAt: -1 })
      .lean();
    return res.status(200).json({
      success: true,
      count: history.length,
      data: history,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 7. GET /api/admin/subscriptions/overview
exports.getSubscriptionOverview = async (req, res) => {
  try {
    const now = new Date();
    const sevenDaysLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const [activeCount, expiringSoonCount, expiredCount, pendingRenewalsCount] = await Promise.all([
      Subscription.countDocuments({ plan: { $ne: 'None' }, expiryDate: { $gt: sevenDaysLater } }),
      Subscription.countDocuments({ plan: { $ne: 'None' }, expiryDate: { $gte: now, $lte: sevenDaysLater } }),
      Subscription.countDocuments({ plan: { $ne: 'None' }, expiryDate: { $lt: now } }),
      SubscriptionRenewalHistory.countDocuments({ paymentStatus: 'Pending' }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        activeCount,
        expiringSoonCount,
        expiredCount,
        pendingRenewalsCount,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 8. GET /api/admin/subscriptions/plan-distribution
exports.getPlanDistribution = async (req, res) => {
  try {
    const agg = await Subscription.aggregate([
      { $match: { plan: { $in: ['Quarterly', 'Half Yearly', 'Yearly'] } } },
      { $group: { _id: '$plan', count: { $sum: 1 } } },
    ]);
    const counts = { Quarterly: 0, 'Half Yearly': 0, Yearly: 0 };
    for (const row of agg) {
      if (Object.prototype.hasOwnProperty.call(counts, row._id)) {
        counts[row._id] = row.count;
      }
    }
    return res.status(200).json({
      success: true,
      data: counts,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 9. GET /api/admin/subscriptions/expiring-soon
exports.getExpiringSoonSubscriptions = async (req, res) => {
  try {
    const now = new Date();
    const days = Math.max(1, Math.min(30, parseInt(req.query.days, 10) || 7));
    const cutoff = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    const subs = await Subscription.find({
      plan: { $ne: 'None' },
      expiryDate: { $gte: now, $lte: cutoff },
    })
      .populate('studentId', 'name email phone')
      .sort({ expiryDate: 1 })
      .lean();

    const data = subs.map((s) => {
      const state = computeSubscriptionState({ plan: s.plan, expiryDate: s.expiryDate, now });
      return {
        subscriptionId: String(s._id),
        studentId: s.studentId?._id ? String(s.studentId._id) : String(s.studentId),
        student: s.studentId && typeof s.studentId === 'object'
          ? { name: s.studentId.name, email: s.studentId.email, phone: s.studentId.phone }
          : null,
        plan: s.plan,
        startDate: s.startDate,
        expiryDate: s.expiryDate,
        status: state.status,
        remainingDays: state.remainingDays,
      };
    });

    return res.status(200).json({ success: true, count: data.length, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

const EXPIRY_NOTIFICATION_TYPES = AdminNotification.EXPIRY_NOTIFICATION_TYPES || [
  '7 Days Remaining',
  '3 Days Remaining',
  '1 Day Remaining',
  'Subscription Expired',
];

const BUCKET_TO_TYPE = AdminNotification.BUCKET_TO_TYPE || {
  '7_days_remaining': '7 Days Remaining',
  '3_days_remaining': '3 Days Remaining',
  '1_day_remaining': '1 Day Remaining',
  expired: 'Subscription Expired',
};

const TYPE_TO_BUCKET = AdminNotification.TYPE_TO_BUCKET || {
  '7 Days Remaining': '7_days_remaining',
  '3 Days Remaining': '3_days_remaining',
  '1 Day Remaining': '1_day_remaining',
  'Subscription Expired': 'expired',
};

function resolveExpiryNotificationType(rawTypeOrBucket) {
  if (rawTypeOrBucket === undefined || rawTypeOrBucket === null) return null;
  const val = String(rawTypeOrBucket).trim();
  if (!val || val.toLowerCase() === 'all') return null;
  if (BUCKET_TO_TYPE[val.toLowerCase()]) return BUCKET_TO_TYPE[val.toLowerCase()];
  if (EXPIRY_NOTIFICATION_TYPES.includes(val)) return val;
  return undefined; // explicitly invalid / non-expiry type
}

function computeDaysExpired(expiresAt, now = new Date()) {
  if (!expiresAt) return null;
  const parsed = new Date(expiresAt);
  if (Number.isNaN(parsed.getTime())) return null;
  if (now.getTime() < parsed.getTime()) return null;
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  return Math.max(
    0,
    Math.round((startOfIstDayUtcMs(now) - startOfIstDayUtcMs(parsed)) / MS_PER_DAY)
  );
}

function hydrateAdminNotification(doc, courseTitleMap = new Map()) {
  const plain = typeof doc?.toObject === 'function' ? doc.toObject() : { ...doc };
  const rawStudent = plain.studentId;
  const studentObj =
    rawStudent && typeof rawStudent === 'object' && !(rawStudent instanceof mongoose.Types.ObjectId)
      ? rawStudent
      : null;
  const rawSub = plain.subscriptionId;
  const subObj =
    rawSub && typeof rawSub === 'object' && !(rawSub instanceof mongoose.Types.ObjectId)
      ? rawSub
      : null;
  const meta = plain.metadata && typeof plain.metadata === 'object' ? plain.metadata : {};

  const studentId = studentObj?._id
    ? String(studentObj._id)
    : rawStudent
      ? String(rawStudent)
      : '';
  const studentName =
    (studentObj?.name && String(studentObj.name).trim()) ||
    (meta.studentName && String(meta.studentName).trim()) ||
    'Unknown Student';
  const studentEmail =
    (studentObj?.email && String(studentObj.email).trim()) ||
    (meta.studentEmail && String(meta.studentEmail).trim()) ||
    '';

  const courseRefId = studentObj?.courseRef ? String(studentObj.courseRef) : '';
  const courseName =
    (meta.courseName && String(meta.courseName).trim()) ||
    (courseRefId && courseTitleMap.get(courseRefId)) ||
    (studentObj?.course && String(studentObj.course).trim()) ||
    (studentObj?.preferredCourse && String(studentObj.preferredCourse).trim()) ||
    '';

  const planName =
    (subObj?.plan && String(subObj.plan).trim()) ||
    (meta.plan && String(meta.plan).trim()) ||
    (meta.planName && String(meta.planName).trim()) ||
    '';
  const expiresAt = subObj?.expiryDate || meta.expiryDate || meta.expiresAt || null;
  const daysExpired =
    plain.type === 'Subscription Expired' || (expiresAt && new Date(expiresAt).getTime() <= Date.now())
      ? computeDaysExpired(expiresAt)
      : null;
  const reminderBucket = TYPE_TO_BUCKET[plain.type] || null;

  return {
    ...plain,
    studentId,
    studentName,
    studentEmail,
    courseName,
    planName,
    expiresAt,
    expiredAt: expiresAt,
    daysExpired,
    reminderBucket,
    isRead: Boolean(plain.isRead),
    createdAt: plain.createdAt || null,
  };
}

// 10. GET /api/admin/notifications
exports.getAdminNotifications = async (req, res) => {
  try {
    if (String(req.query.refresh || '').toLowerCase() === 'true') {
      await triggerSubscriptionSweepOnDemand().catch(() => {});
    }
    const requestedBucketOrType = req.query.bucket ?? req.query.type;
    const resolvedType = resolveExpiryNotificationType(requestedBucketOrType);

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const expiryScopeFilter = { type: { $in: EXPIRY_NOTIFICATION_TYPES } };

    // Explicitly requested an excluded or unknown type (e.g., "Subscription Renewed Successfully")
    if (resolvedType === undefined) {
      const unreadCount = await AdminNotification.countDocuments({
        ...expiryScopeFilter,
        isRead: false,
      });
      return res.status(200).json({
        success: true,
        count: 0,
        totalCount: 0,
        page,
        limit,
        unreadCount,
        data: [],
      });
    }

    const baseFilter = resolvedType ? { type: resolvedType } : { ...expiryScopeFilter };
    const filter = { ...baseFilter };

    const readStatus = String(req.query.readStatus || req.query.status || '').toLowerCase().trim();
    if (req.query.isRead !== undefined) {
      filter.isRead = String(req.query.isRead).toLowerCase() === 'true';
    } else if (readStatus === 'unread') {
      filter.isRead = false;
    } else if (readStatus === 'read') {
      filter.isRead = true;
    }

    let query = AdminNotification.find(filter);
    if (typeof query.populate === 'function') {
      query = query.populate('studentId', 'name email course preferredCourse courseRef');
    }
    if (typeof query.populate === 'function') {
      query = query.populate('subscriptionId', 'plan expiryDate status remainingDays');
    }
    if (typeof query.sort === 'function') {
      query = query.sort({ createdAt: -1 });
    }
    if (typeof query.skip === 'function') {
      query = query.skip(skip);
    }
    if (typeof query.limit === 'function') {
      query = query.limit(limit);
    }

    const [rawNotifications, totalCount, unreadCount] = await Promise.all([
      query.lean(),
      AdminNotification.countDocuments(filter),
      AdminNotification.countDocuments({ ...baseFilter, isRead: false }),
    ]);

    const courseIds = new Set();
    for (const item of rawNotifications) {
      const courseRef = item?.studentId?.courseRef;
      if (courseRef && mongoose.Types.ObjectId.isValid(String(courseRef))) {
        courseIds.add(String(courseRef));
      }
    }

    const courseTitleMap = new Map();
    if (courseIds.size > 0 && typeof Course.find === 'function') {
      try {
        const courseDocs = await Course.find({ _id: { $in: Array.from(courseIds) } })
          .select('title name')
          .lean();
        for (const c of courseDocs || []) {
          courseTitleMap.set(String(c._id), (c.title || c.name || '').trim());
        }
      } catch (_) {}
    }

    const data = rawNotifications.map((doc) => hydrateAdminNotification(doc, courseTitleMap));

    const includeExpiredRoster =
      resolvedType === null ||
      resolvedType === 'Subscription Expired' ||
      String(req.query.includeExpiredRoster || '').toLowerCase() === 'true';

    let expiredStudents = [];
    if (includeExpiredRoster && typeof Subscription.find === 'function') {
      try {
        const now = new Date();
        let subQuery = Subscription.find({
          $or: [
            { status: 'Expired' },
            { expiryDate: { $lt: now }, plan: { $ne: 'None' } },
          ],
        });
        if (subQuery && typeof subQuery.populate === 'function') {
          subQuery = subQuery.populate('studentId', 'name email course preferredCourse courseRef');
        }
        if (subQuery && typeof subQuery.sort === 'function') {
          subQuery = subQuery.sort({ expiryDate: -1 });
        }
        if (subQuery && typeof subQuery.limit === 'function') {
          subQuery = subQuery.limit(50);
        }
        const expiredSubs = subQuery && typeof subQuery.lean === 'function'
          ? await subQuery.lean()
          : await subQuery;

        if (Array.isArray(expiredSubs) && expiredSubs.length > 0) {
          const extraCourseIds = new Set();
          for (const sub of expiredSubs) {
            const cRef = sub?.studentId?.courseRef;
            if (cRef && mongoose.Types.ObjectId.isValid(String(cRef)) && !courseTitleMap.has(String(cRef))) {
              extraCourseIds.add(String(cRef));
            }
          }
          if (extraCourseIds.size > 0 && typeof Course.find === 'function') {
            const extraCourses = await Course.find({ _id: { $in: Array.from(extraCourseIds) } })
              .select('title name')
              .lean();
            for (const c of extraCourses || []) {
              courseTitleMap.set(String(c._id), (c.title || c.name || '').trim());
            }
          }

          expiredStudents = expiredSubs
            .filter((sub) => sub && sub.studentId)
            .map((sub) => {
              const st = typeof sub.studentId === 'object' ? sub.studentId : null;
              const sid = st?._id ? String(st._id) : String(sub.studentId || '');
              const cRefId = st?.courseRef ? String(st.courseRef) : '';
              const cName =
                (cRefId && courseTitleMap.get(cRefId)) ||
                (st?.course && String(st.course).trim()) ||
                (st?.preferredCourse && String(st.preferredCourse).trim()) ||
                '';
              const expAt = sub.expiryDate || null;
              return {
                studentId: sid,
                studentName: (st?.name && String(st.name).trim()) || 'Unknown Student',
                studentEmail: (st?.email && String(st.email).trim()) || '',
                courseName: cName,
                planName: (sub.plan && String(sub.plan).trim()) || '',
                expiresAt: expAt,
                expiredAt: expAt,
                daysExpired: computeDaysExpired(expAt, now),
                status: 'Expired',
              };
            });
        }
      } catch (_) {}
    }

    return res.status(200).json({
      success: true,
      count: data.length,
      totalCount,
      page,
      limit,
      unreadCount,
      expiredCount: expiredStudents.length,
      expiredStudents,
      data,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 11. PATCH /api/admin/notifications/:id/read
exports.markNotificationRead = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
    }
    let query = AdminNotification.findByIdAndUpdate(
      req.params.id,
      { $set: { isRead: true, readAt: new Date() } },
      { new: true }
    );
    if (query && typeof query.populate === 'function') {
      query = query.populate('studentId', 'name email course preferredCourse courseRef');
    }
    if (query && typeof query.populate === 'function') {
      query = query.populate('subscriptionId', 'plan expiryDate status remainingDays');
    }
    const updated =
      query && typeof query.lean === 'function' ? await query.lean() : await query;
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Notification not found.' });
    }

    const courseTitleMap = new Map();
    const courseRef = updated?.studentId?.courseRef;
    if (courseRef && mongoose.Types.ObjectId.isValid(String(courseRef)) && typeof Course.find === 'function') {
      try {
        const courseDocs = await Course.find({ _id: { $in: [courseRef] } })
          .select('title name')
          .lean();
        for (const c of courseDocs || []) {
          courseTitleMap.set(String(c._id), (c.title || c.name || '').trim());
        }
      } catch (_) {}
    }

    const unreadCount = await AdminNotification.countDocuments({
      type: { $in: EXPIRY_NOTIFICATION_TYPES },
      isRead: false,
    });
    return res.status(200).json({
      success: true,
      unreadCount,
      data: hydrateAdminNotification(updated, courseTitleMap),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 12. PATCH /api/admin/notifications/read-all
exports.markAllNotificationsRead = async (req, res) => {
  try {
    const requestedBucketOrType = req.query?.bucket ?? req.query?.type ?? req.body?.bucket ?? req.body?.type;
    const resolvedType = resolveExpiryNotificationType(requestedBucketOrType);
    const scopeFilter = resolvedType
      ? { type: resolvedType, isRead: false }
      : { type: { $in: EXPIRY_NOTIFICATION_TYPES }, isRead: false };

    const result = await AdminNotification.updateMany(
      scopeFilter,
      { $set: { isRead: true, readAt: new Date() } }
    );
    const unreadCount = await AdminNotification.countDocuments({
      type: { $in: EXPIRY_NOTIFICATION_TYPES },
      isRead: false,
    });
    return res.status(200).json({
      success: true,
      modifiedCount: result.modifiedCount ?? result.nModified ?? 0,
      unreadCount,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 13. POST /api/admin/subscriptions/:studentId/send-reminder
exports.sendManualSubscriptionReminder = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    const sub = await Subscription.findOne({ studentId: student._id });
    const state = computeSubscriptionState({ plan: sub?.plan, expiryDate: sub?.expiryDate });
    let reminderType = req.body?.type || req.body?.bucket;
    if (reminderType) {
      const resolved = resolveExpiryNotificationType(reminderType);
      if (!resolved) {
        return res.status(400).json({
          success: false,
          message: 'Reminder type must be one of: 7 Days Remaining, 3 Days Remaining, 1 Day Remaining, Subscription Expired.',
        });
      }
      reminderType = resolved;
    } else {
      if (state.status === 'Expired') reminderType = 'Subscription Expired';
      else if (state.remainingDays <= 1) reminderType = '1 Day Remaining';
      else if (state.remainingDays <= 3) reminderType = '3 Days Remaining';
      else reminderType = '7 Days Remaining';
    }

    const notifRes = await createSubscriptionNotification({
      type: reminderType,
      studentId: student._id,
      subscriptionId: sub?._id || null,
      expiryDate: sub?.expiryDate || null,
      title: `Subscription Reminder: ${reminderType}`,
      message: req.body?.message || `${student.name || 'Student'}: ${reminderType}.`,
      fcmToken: student.fcmToken || '',
      metadata: {
        manual: true,
        remainingDays: state.remainingDays,
        studentName: student.name || '',
        studentEmail: student.email || '',
        planName: sub?.plan || '',
      },
    });

    if (sub) {
      sub.lastReminderType = reminderType;
      sub.lastReminderSentAt = new Date();
      await sub.save();
    }

    return res.status(201).json({
      success: true,
      data: hydrateAdminNotification({
        ...(typeof notifRes.notification?.toObject === 'function'
          ? notifRes.notification.toObject()
          : notifRes.notification),
        studentId: student,
        subscriptionId: sub || null,
      }),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 14. GET /api/student/subscription/status
exports.getMySubscriptionStatus = async (req, res) => {
  try {
    const studentId = req.user?.studentId || req.user?.id || req.user?.userId;
    const student = await resolveStudentDoc(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }
    const data = await getStudentSubscription(student._id, new Date(), {
      studentDoc: student,
    });
    return res.status(200).json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 14b. GET /api/student/notifications
exports.getStudentNotifications = async (req, res) => {
  try {
    const studentId = req.user?.studentId || req.user?.id || req.user?.userId;
    const student = await resolveStudentDoc(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    const filter = { studentId: student._id };
    if (req.query.type) {
      filter.type = String(req.query.type).trim();
    }
    if (String(req.query.unreadOnly || '').toLowerCase() === 'true' || req.query.isRead === 'false') {
      filter.isRead = false;
    } else if (req.query.isRead === 'true') {
      filter.isRead = true;
    }

    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 50));
    const [notifications, unreadCount] = await Promise.all([
      StudentNotification.find(filter)
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean(),
      StudentNotification.countDocuments({ studentId: student._id, isRead: false }),
    ]);

    return res.status(200).json({
      success: true,
      count: notifications.length,
      unreadCount,
      data: notifications,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 14c. PATCH /api/student/notifications/:id/read
exports.markStudentNotificationRead = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
    }
    const studentId = req.user?.studentId || req.user?.id || req.user?.userId;
    const student = await resolveStudentDoc(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    const updated = await StudentNotification.findOneAndUpdate(
      { _id: req.params.id, studentId: student._id },
      { $set: { isRead: true, readAt: new Date() } },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Notification not found.' });
    }
    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 14d. PATCH /api/student/notifications/read-all
exports.markAllStudentNotificationsRead = async (req, res) => {
  try {
    const studentId = req.user?.studentId || req.user?.id || req.user?.userId;
    const student = await resolveStudentDoc(studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student profile not found.' });
    }

    const result = await StudentNotification.updateMany(
      { studentId: student._id, isRead: false },
      { $set: { isRead: true, readAt: new Date() } }
    );
    return res.status(200).json({
      success: true,
      modifiedCount: result.modifiedCount ?? result.nModified ?? 0,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// 15. GET /api/student/courses/:courseId/access
exports.checkStudentCourseAccess = async (req, res) => {
  try {
    const { courseId } = req.params;
    let course = null;
    if (mongoose.Types.ObjectId.isValid(courseId)) {
      course = await Course.findById(courseId)
        .select('_id courseId courseTitle title isFree price')
        .lean();
    }
    if (!course) {
      course = await Course.findOne({
        $or: [{ courseId }, { slug: courseId }],
      })
        .select('_id courseId courseTitle title isFree price')
        .lean();
    }

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }

    // Preserve free/public course access
    if (course.isFree === true || Number(course.price || 0) === 0) {
      return res.status(200).json({
        success: true,
        hasAccess: true,
        reason: 'free_content',
        courseId: String(course._id),
      });
    }

    const studentId = req.user?.studentId || req.user?.id || req.user?.userId;
    const student = await resolveStudentDoc(studentId);
    if (!student) {
      return res.status(403).json({
        success: false,
        hasAccess: false,
        reason: 'student_not_found',
        message: 'Student account not found.',
      });
    }

    // Preserve existing account approval checks
    if (student.accountStatus && ['Rejected', 'Suspended'].includes(student.accountStatus)) {
      return res.status(403).json({
        success: false,
        hasAccess: false,
        reason: 'account_not_approved',
        message: `Account is ${student.accountStatus}.`,
      });
    }

    const sub = await getStudentSubscription(student._id, new Date(), {
      studentDoc: student,
    });
    const hasActiveSub = sub.status === 'Active' || sub.status === 'Expiring Soon';
    if (!hasActiveSub) {
      return res.status(403).json({
        success: false,
        hasAccess: false,
        reason: sub.status === 'Expired' ? 'subscription_expired' : 'no_subscription',
        subscriptionStatus: sub.status,
        message: sub.status === 'Expired'
          ? 'Your subscription has expired. Please renew to access premium content.'
          : 'An active subscription is required to access this course.',
      });
    }

    return res.status(200).json({
      success: true,
      hasAccess: true,
      reason: 'active_subscription',
      subscriptionStatus: sub.status,
      remainingDays: sub.remainingDays,
      courseId: String(course._id),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
