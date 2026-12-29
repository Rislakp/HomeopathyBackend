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
} = require('../services/subscriptionService');
const { createSubscriptionNotification } = require('../services/notificationService');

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

// 10. GET /api/admin/notifications
exports.getAdminNotifications = async (req, res) => {
  try {
    const filter = {};
    if (req.query.type) filter.type = req.query.type;
    if (req.query.isRead !== undefined) {
      filter.isRead = String(req.query.isRead).toLowerCase() === 'true';
    } else if (req.query.status === 'unread') {
      filter.isRead = false;
    } else if (req.query.status === 'read') {
      filter.isRead = true;
    }

    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 50));
    const [notifications, unreadCount] = await Promise.all([
      AdminNotification.find(filter)
        .populate('studentId', 'name email')
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean(),
      AdminNotification.countDocuments({ isRead: false }),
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

// 11. PATCH /api/admin/notifications/:id/read
exports.markNotificationRead = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid notification ID.' });
    }
    const updated = await AdminNotification.findByIdAndUpdate(
      req.params.id,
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

// 12. PATCH /api/admin/notifications/read-all
exports.markAllNotificationsRead = async (req, res) => {
  try {
    const result = await AdminNotification.updateMany(
      { isRead: false },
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

// 13. POST /api/admin/subscriptions/:studentId/send-reminder
exports.sendManualSubscriptionReminder = async (req, res) => {
  try {
    const student = await resolveStudentDoc(req.params.studentId);
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }
    const sub = await Subscription.findOne({ studentId: student._id });
    const state = computeSubscriptionState({ plan: sub?.plan, expiryDate: sub?.expiryDate });
    let reminderType = req.body?.type;
    if (!reminderType) {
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
      metadata: { manual: true, remainingDays: state.remainingDays },
    });

    if (sub) {
      sub.lastReminderType = reminderType;
      sub.lastReminderSentAt = new Date();
      await sub.save();
    }

    return res.status(201).json({
      success: true,
      data: notifRes.notification,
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
