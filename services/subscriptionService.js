const mongoose = require('mongoose');
const Student = require('../models/Student');
const Subscription = require('../models/Subscription');
const SubscriptionRenewalHistory = require('../models/SubscriptionRenewalHistory');
const {
  createSubscriptionNotification,
  resolvePriorExpiryNotifications,
} = require('./notificationService');

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function toIstDateKey(date) {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function startOfIstDayUtcMs(date) {
  const d = new Date(date);
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - IST_OFFSET_MS;
}

const PLAN_MONTHS = Object.freeze({
  Quarterly: 3,
  'Half Yearly': 6,
  Yearly: 12,
});

function normalizePlan(rawPlan) {
  if (!rawPlan) return 'None';
  const clean = String(rawPlan).trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (clean === 'quarterly') return 'Quarterly';
  if (clean === 'half yearly' || clean === 'halfyearly' || clean === 'semi annual') return 'Half Yearly';
  if (clean === 'yearly' || clean === 'annual') return 'Yearly';
  if (clean === 'none' || clean === 'free') return 'None';
  return null;
}

function addDays(date, days) {
  const d = new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

function computeExpiryDate(startDate, plan) {
  const months = PLAN_MONTHS[plan];
  if (!months) return null;
  const d = new Date(startDate.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

function computeSubscriptionState({ plan, expiryDate, now = new Date() }) {
  if (!plan || plan === 'None' || !expiryDate) {
    return { status: 'No Subscription', remainingDays: 0 };
  }
  const exp = new Date(expiryDate);
  if (Number.isNaN(exp.getTime())) {
    return { status: 'No Subscription', remainingDays: 0 };
  }
  const diffMs = exp.getTime() - now.getTime();
  if (diffMs < 0) {
    return { status: 'Expired', remainingDays: 0 };
  }
  const istDayDiff = Math.round((startOfIstDayUtcMs(exp) - startOfIstDayUtcMs(now)) / MS_PER_DAY);
  const remainingDays = istDayDiff <= 0 ? (diffMs > 0 ? 1 : 0) : istDayDiff;
  if (remainingDays <= 7) {
    return { status: 'Expiring Soon', remainingDays };
  }
  return { status: 'Active', remainingDays };
}

function mapToStudentSubscriptionStatus(subStatus) {
  if (subStatus === 'Active' || subStatus === 'Expiring Soon') return 'Active';
  if (subStatus === 'Expired') return 'Expired';
  return 'None';
}

async function syncStudentSubscriptionFields(studentId, subDoc) {
  if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) return;
  const plan = subDoc?.plan || 'None';
  const status = mapToStudentSubscriptionStatus(subDoc?.status || 'No Subscription');
  const expiresAt = subDoc?.expiryDate || null;

  await Student.findByIdAndUpdate(studentId, {
    $set: {
      subscription: plan,
      subscriptionStatus: status,
      subscriptionExpiresAt: expiresAt,
    },
  });
}

function formatSubscriptionResponse(studentId, subDoc, now = new Date()) {
  if (!subDoc) {
    return {
      studentId: String(studentId),
      plan: 'None',
      startDate: null,
      expiryDate: null,
      status: 'No Subscription',
      remainingDays: 0,
    };
  }
  const state = computeSubscriptionState({
    plan: subDoc.plan,
    expiryDate: subDoc.expiryDate,
    now,
  });
  return {
    subscriptionId: subDoc._id ? String(subDoc._id) : null,
    studentId: String(subDoc.studentId || studentId),
    plan: subDoc.plan || 'None',
    startDate: subDoc.startDate || null,
    expiryDate: subDoc.expiryDate || null,
    status: state.status,
    remainingDays: state.remainingDays,
  };
}

async function getStudentSubscription(studentId, now = new Date(), options = {}) {
  const sub = await Subscription.findOne({ studentId }).lean();
  if (sub) {
    return formatSubscriptionResponse(studentId, sub, now);
  }

  let student = options.studentDoc || null;
  if (!student && studentId && mongoose.Types.ObjectId.isValid(studentId)) {
    const query = Student.findById(studentId);
    if (query && typeof query.select === 'function') {
      student = await query
        .select('subscription subscriptionStatus subscriptionExpiresAt joinedDate status createdAt')
        .lean();
    } else if (query && typeof query.then === 'function') {
      student = await query;
    }
  }

  const plan = normalizePlan(student?.subscription);
  if (plan && plan !== 'None') {
    const subStatusRaw = String(student.subscriptionStatus || '').trim();
    const accountActive =
      student.status === 'Active' || student.status === 'Trial';
    const hasExplicitSub =
      subStatusRaw === 'Active' ||
      subStatusRaw === 'Expired' ||
      Boolean(student.subscriptionExpiresAt) ||
      accountActive;

    if (hasExplicitSub) {
      const startDate = student.joinedDate || student.createdAt || now;
      const expiryDate =
        student.subscriptionExpiresAt ||
        computeExpiryDate(new Date(startDate), plan);
      if (expiryDate) {
        return formatSubscriptionResponse(
          studentId,
          {
            studentId,
            plan,
            startDate,
            expiryDate,
          },
          now
        );
      }
    }
  }

  return formatSubscriptionResponse(studentId, null, now);
}

async function upsertStudentSubscription(
  studentId,
  { plan: rawPlan, startDate: rawStart, expiryDate: rawExpiry, paymentMethod = 'Manual', transactionRef = '', performedBy = 'admin' },
  { isUpdate = false, now = new Date() } = {}
) {
  const plan = normalizePlan(rawPlan);
  if (!plan) {
    const err = new Error(`Invalid plan '${rawPlan}'. Must be Quarterly, Half Yearly, Yearly, or None.`);
    err.statusCode = 400;
    throw err;
  }

  let sub = await Subscription.findOne({ studentId });
  if (isUpdate && !sub) {
    sub = new Subscription({ studentId });
  }
  if (!sub) {
    sub = new Subscription({ studentId });
  }

  if (plan === 'None') {
    sub.plan = 'None';
    sub.startDate = null;
    sub.expiryDate = null;
    sub.status = 'No Subscription';
    sub.remainingDays = 0;
    sub.lastStatusSyncedAt = now;
    await sub.save();
    await syncStudentSubscriptionFields(studentId, sub);
    return formatSubscriptionResponse(studentId, sub, now);
  }

  const startDate = rawStart ? new Date(rawStart) : new Date(now.getTime());
  const expiryDate = rawExpiry ? new Date(rawExpiry) : computeExpiryDate(startDate, plan);
  if (Number.isNaN(startDate.getTime()) || !expiryDate || Number.isNaN(expiryDate.getTime())) {
    const err = new Error('Invalid startDate or expiryDate.');
    err.statusCode = 400;
    throw err;
  }

  const prevExpiryMs = sub?.expiryDate ? new Date(sub.expiryDate).getTime() : 0;
  const state = computeSubscriptionState({ plan, expiryDate, now });
  sub.plan = plan;
  sub.startDate = startDate;
  sub.expiryDate = expiryDate;
  sub.status = state.status;
  sub.remainingDays = state.remainingDays;
  sub.lastStatusSyncedAt = now;
  await sub.save();

  await syncStudentSubscriptionFields(studentId, sub);

  if (expiryDate.getTime() > prevExpiryMs && expiryDate.getTime() > now.getTime()) {
    await resolvePriorExpiryNotifications(studentId, {
      now,
      reason: isUpdate ? 'expiry_advanced' : 'subscription_created',
    });
  }

  await SubscriptionRenewalHistory.create({
    studentId,
    subscriptionId: sub._id,
    plan,
    startDate,
    expiryDate,
    paymentStatus: 'Paid',
    paymentMethod: paymentMethod || 'Manual',
    transactionRef: transactionRef || '',
    renewalDate: now,
    actionType: isUpdate ? 'updated' : 'created',
    performedBy,
  });

  return formatSubscriptionResponse(studentId, sub, now);
}

async function renewStudentSubscription(
  studentId,
  {
    plan: rawPlan,
    paymentStatus = 'Paid',
    paymentMethod = 'Manual',
    transactionRef = '',
    renewalDate: rawRenewalDate,
    expiryDate: rawExplicitExpiry,
    performedBy = 'admin',
  },
  now = new Date()
) {
  const plan = normalizePlan(rawPlan);
  if (!plan || plan === 'None') {
    const err = new Error(`Invalid renewal plan '${rawPlan}'. Must be Quarterly, Half Yearly, or Yearly.`);
    err.statusCode = 400;
    throw err;
  }

  if (!['Paid', 'Pending', 'Failed'].includes(paymentStatus)) {
    const err = new Error(`Invalid paymentStatus '${paymentStatus}'. Must be Paid, Pending, or Failed.`);
    err.statusCode = 400;
    throw err;
  }

  const renewalDate = rawRenewalDate ? new Date(rawRenewalDate) : new Date(now.getTime());
  let sub = await Subscription.findOne({ studentId });

  // NEVER activate or extend on Pending or Failed payment; still record append-only history
  if (paymentStatus !== 'Paid') {
    const history = await SubscriptionRenewalHistory.create({
      studentId,
      subscriptionId: sub?._id || null,
      plan,
      startDate: sub?.startDate || null,
      expiryDate: sub?.expiryDate || null,
      paymentStatus,
      paymentMethod: paymentMethod || 'Online',
      transactionRef: transactionRef || '',
      renewalDate,
      actionType: paymentStatus === 'Pending' ? 'payment_pending' : 'payment_failed',
      performedBy,
    });
    return {
      activated: false,
      subscription: formatSubscriptionResponse(studentId, sub, now),
      history,
    };
  }

  // Renewal date rule:
  // If current subscription is unexpired -> new startDate = currentExpiryDate + 1 day
  // If expired or no subscription -> new startDate = renewalDate
  let newStartDate = new Date(renewalDate.getTime());
  if (sub && sub.plan !== 'None' && sub.expiryDate) {
    const currentState = computeSubscriptionState({
      plan: sub.plan,
      expiryDate: sub.expiryDate,
      now: renewalDate,
    });
    if (currentState.status !== 'Expired' && currentState.status !== 'No Subscription') {
      newStartDate = addDays(new Date(sub.expiryDate), 1);
    }
  }

  const newExpiryDate = rawExplicitExpiry
    ? new Date(rawExplicitExpiry)
    : computeExpiryDate(newStartDate, plan);

  if (!sub) {
    sub = new Subscription({ studentId });
  }

  const nextState = computeSubscriptionState({
    plan,
    expiryDate: newExpiryDate,
    now,
  });

  sub.plan = plan;
  sub.startDate = newStartDate;
  sub.expiryDate = newExpiryDate;
  sub.status = nextState.status;
  sub.remainingDays = nextState.remainingDays;
  sub.lastStatusSyncedAt = now;
  await sub.save();

  await syncStudentSubscriptionFields(studentId, sub);

  await resolvePriorExpiryNotifications(studentId, { now, reason: 'renewed' });

  const history = await SubscriptionRenewalHistory.create({
    studentId,
    subscriptionId: sub._id,
    plan,
    startDate: newStartDate,
    expiryDate: newExpiryDate,
    paymentStatus: 'Paid',
    paymentMethod: paymentMethod || 'Manual',
    transactionRef: transactionRef || '',
    renewalDate,
    actionType: 'renewed',
    performedBy,
  });

  const student = await Student.findById(studentId).select('name fcmToken').lean();
  await createSubscriptionNotification({
    type: 'Subscription Renewed Successfully',
    studentId,
    subscriptionId: sub._id,
    expiryDate: newExpiryDate,
    title: 'Subscription Renewed',
    message: `${student?.name || 'Student'} renewed ${plan} plan until ${newExpiryDate.toISOString().slice(0, 10)}.`,
    studentTitle: 'Subscription Renewed Successfully',
    studentMessage: `Your ${plan} subscription has been renewed until ${newExpiryDate.toISOString().slice(0, 10)}.`,
    fcmToken: student?.fcmToken || '',
    metadata: { plan, expiryDate: newExpiryDate.toISOString(), transactionRef },
  });

  return {
    activated: true,
    subscription: formatSubscriptionResponse(studentId, sub, now),
    history,
  };
}

function resolveAutoReminderType(state) {
  if (state.status === 'Expired') return 'Subscription Expired';
  if (state.status === 'Expiring Soon') {
    if (state.remainingDays <= 1) return '1 Day Remaining';
    if (state.remainingDays <= 3) return '3 Days Remaining';
    if (state.remainingDays <= 7) return '7 Days Remaining';
  }
  return null;
}

async function syncAllSubscriptionStatuses({ now = new Date() } = {}) {
  const subs = await Subscription.find({ plan: { $ne: 'None' } });
  const seenStudentIds = new Set();
  let updatedCount = 0;
  let notificationsCreated = 0;

  async function processSubscriptionDoc(sub, studentCache = null) {
    if (!sub || !sub.studentId) return;
    seenStudentIds.add(String(sub.studentId));
    const state = computeSubscriptionState({
      plan: sub.plan,
      expiryDate: sub.expiryDate,
      now,
    });
    const changed = sub.status !== state.status || sub.remainingDays !== state.remainingDays;
    sub.status = state.status;
    sub.remainingDays = state.remainingDays;
    sub.lastStatusSyncedAt = now;
    if (changed) {
      await sub.save();
      await syncStudentSubscriptionFields(sub.studentId, sub);
      updatedCount += 1;
    }

    const reminderType = resolveAutoReminderType(state);
    if (reminderType && sub.expiryDate) {
      const cycleKey = toIstDateKey(sub.expiryDate);
      const dedupeKey = `${sub.studentId}:${cycleKey}:${reminderType}`;
      const student =
        studentCache ||
        (await Student.findById(sub.studentId).select('name fcmToken').lean());
      const notifRes = await createSubscriptionNotification({
        type: reminderType,
        studentId: sub.studentId,
        subscriptionId: sub._id,
        expiryDate: sub.expiryDate,
        title: `Subscription Reminder: ${reminderType}`,
        message: `${student?.name || 'Student'} (${sub.plan}): ${reminderType}.`,
        studentTitle: `Subscription ${reminderType}`,
        studentMessage:
          reminderType === 'Subscription Expired'
            ? `Your ${sub.plan} subscription has expired. Renew to continue accessing premium courses.`
            : `Your ${sub.plan} subscription has ${reminderType.toLowerCase()}.`,
        dedupeKey,
        fcmToken: student?.fcmToken || '',
        metadata: {
          plan: sub.plan,
          remainingDays: state.remainingDays,
          expiryDate: sub.expiryDate,
        },
      });
      if (notifRes.created || notifRes.studentCreated) {
        sub.lastReminderType = reminderType;
        sub.lastReminderSentAt = now;
        await sub.save();
        notificationsCreated += 1;
      }
    }
  }

  for (const sub of subs) {
    await processSubscriptionDoc(sub);
  }

  // Include legacy Student-only subscription records that lack a Subscription document
  let legacyStudents = [];
  if (typeof Student.find === 'function') {
    try {
      const legacyFilter = {
        _id: { $nin: Array.from(seenStudentIds) },
        $or: [
          { subscription: { $in: ['Quarterly', 'Half Yearly', 'Yearly'] } },
          { subscriptionExpiresAt: { $ne: null } },
        ],
      };
      let legacyQuery = Student.find(legacyFilter);
      if (legacyQuery && typeof legacyQuery.select === 'function') {
        legacyQuery = legacyQuery.select(
          'name fcmToken subscription subscriptionStatus subscriptionExpiresAt joinedDate createdAt'
        );
      }
      legacyStudents =
        legacyQuery && typeof legacyQuery.lean === 'function'
          ? await legacyQuery.lean()
          : await legacyQuery;
    } catch (_) {
      legacyStudents = [];
    }
  }

  let legacySyncedCount = 0;
  if (Array.isArray(legacyStudents)) {
    for (const st of legacyStudents) {
      if (!st || !st._id) continue;
      const plan = normalizePlan(st.subscription);
      if (!plan || plan === 'None') continue;
      const startDate = st.joinedDate || st.createdAt || now;
      const expiryDate = st.subscriptionExpiresAt || computeExpiryDate(new Date(startDate), plan);
      if (!expiryDate) continue;

      const state = computeSubscriptionState({ plan, expiryDate, now });
      const subDoc = new Subscription({
        studentId: st._id,
        plan,
        startDate,
        expiryDate,
        status: state.status,
        remainingDays: state.remainingDays,
        lastStatusSyncedAt: now,
      });
      await subDoc.save();
      legacySyncedCount += 1;
      await processSubscriptionDoc(subDoc, st);
    }
  }

  return {
    scannedCount: subs.length + legacySyncedCount,
    legacySyncedCount,
    updatedCount,
    notificationsCreated,
  };
}

module.exports = {
  normalizePlan,
  addDays,
  toIstDateKey,
  startOfIstDayUtcMs,
  computeExpiryDate,
  computeSubscriptionState,
  formatSubscriptionResponse,
  getStudentSubscription,
  upsertStudentSubscription,
  renewStudentSubscription,
  syncAllSubscriptionStatuses,
  syncStudentSubscriptionFields,
};
