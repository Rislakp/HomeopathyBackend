const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const AdminNotification = require('../models/AdminNotification');
const StudentNotification = require('../models/StudentNotification');
const Course = require('../models/Course');
const Student = require('../models/Student');
const Subscription = require('../models/Subscription');
const SubscriptionRenewalHistory = require('../models/SubscriptionRenewalHistory');
const SubscriptionJobLock = require('../models/SubscriptionJobLock');
const subscriptionService = require('../services/subscriptionService');
const subscriptionSweeper = require('../services/subscriptionSweeper');
const controller = require('../controllers/subscriptionManagementController');

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    res.body = data;
    return res;
  };
  return res;
}

function matchesMongoFilter(doc, filter = {}) {
  for (const [key, val] of Object.entries(filter)) {
    if (val && typeof val === 'object' && Array.isArray(val.$in)) {
      if (!val.$in.includes(doc[key])) return false;
    } else if (doc[key] !== val) {
      return false;
    }
  }
  return true;
}

test('getAdminNotifications excludes Subscription Renewed Successfully, hydrates student details, and computes consistent unreadCount & totalCount', async (t) => {
  const s1 = new mongoose.Types.ObjectId();
  const s2 = new mongoose.Types.ObjectId();
  const c1 = new mongoose.Types.ObjectId();
  const sub1 = new mongoose.Types.ObjectId();

  const docs = [
    {
      _id: new mongoose.Types.ObjectId(),
      type: '7 Days Remaining',
      studentId: { _id: s1, name: 'Aarav Sharma', email: 'aarav@example.com', courseRef: c1 },
      subscriptionId: { _id: sub1, plan: 'Quarterly', expiryDate: new Date('2027-01-05T00:00:00.000Z') },
      title: 'Subscription Expiring in 7 Days',
      message: 'Expires soon',
      isRead: false,
      createdAt: new Date('2026-12-29T10:00:00.000Z'),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      type: 'Subscription Renewed Successfully',
      studentId: { _id: s2, name: 'Renewed Student', email: 'renewed@example.com' },
      subscriptionId: null,
      title: 'Subscription Renewed',
      message: 'Renewed',
      isRead: false,
      createdAt: new Date('2026-12-29T11:00:00.000Z'),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      type: 'Subscription Expired',
      studentId: { _id: s2, name: 'Meera Khan', email: 'meera@example.com', preferredCourse: 'AIAPGET Batch' },
      subscriptionId: { _id: new mongoose.Types.ObjectId(), plan: 'Yearly', expiryDate: new Date('2026-12-28T00:00:00.000Z') },
      title: 'Subscription Expired',
      message: 'Expired yesterday',
      isRead: true,
      createdAt: new Date('2026-12-29T09:00:00.000Z'),
    },
  ];

  const origFind = AdminNotification.find;
  const origCount = AdminNotification.countDocuments;
  const origCourseFind = Course.find;
  const origSubFind = Subscription.find;

  t.after(() => {
    AdminNotification.find = origFind;
    AdminNotification.countDocuments = origCount;
    Course.find = origCourseFind;
    Subscription.find = origSubFind;
  });

  Subscription.find = () => {
    const expiredSubs = [
      {
        _id: new mongoose.Types.ObjectId(),
        studentId: { _id: s2, name: 'Meera Khan', email: 'meera@example.com', preferredCourse: 'AIAPGET Batch' },
        plan: 'Yearly',
        expiryDate: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000),
        status: 'Expired',
      },
    ];
    const subChain = {
      populate() { return subChain; },
      sort() { return subChain; },
      limit() { return subChain; },
      async lean() { return expiredSubs; },
    };
    return subChain;
  };

  AdminNotification.find = (filter) => {
    let matched = docs.filter((d) => matchesMongoFilter(d, filter));
    const chain = {
      populate() { return chain; },
      sort() { return chain; },
      skip(n) { matched = matched.slice(n); return chain; },
      limit(n) { matched = matched.slice(0, n); return chain; },
      async lean() { return matched; },
    };
    return chain;
  };
  AdminNotification.countDocuments = async (filter) =>
    docs.filter((d) => matchesMongoFilter(d, filter)).length;
  Course.find = () => ({
    select: () => ({
      lean: async () => [{ _id: c1, title: 'BHMS Foundation' }],
    }),
  });

  // 1. Default feed excludes Subscription Renewed Successfully
  const reqAll = { query: {} };
  const resAll = makeRes();
  await controller.getAdminNotifications(reqAll, resAll);

  assert.equal(resAll.statusCode, 200);
  assert.equal(resAll.body.count, 2);
  assert.equal(resAll.body.totalCount, 2);
  assert.equal(resAll.body.unreadCount, 1);
  assert.deepEqual(
    resAll.body.data.map((d) => d.type),
    ['7 Days Remaining', 'Subscription Expired']
  );
  assert.equal(resAll.body.data[0].studentName, 'Aarav Sharma');
  assert.equal(resAll.body.data[0].studentEmail, 'aarav@example.com');
  assert.equal(resAll.body.data[0].courseName, 'BHMS Foundation');
  assert.equal(resAll.body.data[0].planName, 'Quarterly');
  assert.equal(resAll.body.data[0].reminderBucket, '7_days_remaining');

  // 2. Bucket filter + readStatus filter
  const reqBucket = { query: { bucket: 'expired', readStatus: 'read' } };
  const resBucket = makeRes();
  await controller.getAdminNotifications(reqBucket, resBucket);

  assert.equal(resBucket.statusCode, 200);
  assert.equal(resBucket.body.count, 1);
  assert.equal(resBucket.body.totalCount, 1);
  assert.equal(resBucket.body.unreadCount, 0);
  assert.equal(resBucket.body.data[0].studentName, 'Meera Khan');
  assert.equal(resBucket.body.data[0].reminderBucket, 'expired');
  assert.equal(typeof resBucket.body.data[0].daysExpired, 'number');
  assert.ok(resBucket.body.data[0].daysExpired >= 0);
  assert.equal(resBucket.body.expiredCount, 1);
  assert.equal(resBucket.body.expiredStudents[0].studentName, 'Meera Khan');
  assert.equal(resBucket.body.expiredStudents[0].studentEmail, 'meera@example.com');
  assert.equal(resBucket.body.expiredStudents[0].planName, 'Yearly');
  assert.equal(resBucket.body.expiredStudents[0].daysExpired, 5);

  // 3. Explicit excluded type returns empty list
  const reqExcluded = { query: { type: 'Subscription Renewed Successfully' } };
  const resExcluded = makeRes();
  await controller.getAdminNotifications(reqExcluded, resExcluded);

  assert.equal(resExcluded.statusCode, 200);
  assert.equal(resExcluded.body.count, 0);
  assert.equal(resExcluded.body.totalCount, 0);
  assert.equal(resExcluded.body.unreadCount, 1);
  assert.deepEqual(resExcluded.body.data, []);
});

test('markAllNotificationsRead scopes to expiry types and sendManualSubscriptionReminder rejects non-expiry types', async (t) => {
  const origUpdateMany = AdminNotification.updateMany;
  const origCount = AdminNotification.countDocuments;
  const origStudentFindById = Student.findById;
  const origSubFindOne = Subscription.findOne;

  let capturedFilter = null;

  t.after(() => {
    AdminNotification.updateMany = origUpdateMany;
    AdminNotification.countDocuments = origCount;
    Student.findById = origStudentFindById;
    Subscription.findOne = origSubFindOne;
  });

  AdminNotification.updateMany = async (filter) => {
    capturedFilter = filter;
    return { modifiedCount: 2 };
  };
  AdminNotification.countDocuments = async () => 0;

  const resReadAll = makeRes();
  await controller.markAllNotificationsRead({ query: {}, body: {} }, resReadAll);
  assert.equal(resReadAll.statusCode, 200);
  assert.equal(resReadAll.body.modifiedCount, 2);
  assert.equal(resReadAll.body.unreadCount, 0);
  assert.deepEqual(capturedFilter.type.$in, AdminNotification.EXPIRY_NOTIFICATION_TYPES);

  const sid = new mongoose.Types.ObjectId();
  Student.findById = async () => ({ _id: sid, name: 'Test Student', email: 'test@example.com' });
  Subscription.findOne = async () => ({ _id: new mongoose.Types.ObjectId(), studentId: sid, plan: 'Quarterly', expiryDate: new Date() });

  const resBadReminder = makeRes();
  await controller.sendManualSubscriptionReminder(
    { params: { studentId: String(sid) }, body: { type: 'Subscription Renewed Successfully' } },
    resBadReminder
  );
  assert.equal(resBadReminder.statusCode, 400);
});

test('IST day-boundary math and toIstDateKey avoid UTC vs IST off-by-1-day mismatches', () => {
  // 2026-12-29T20:00:00Z = 2026-12-30 01:30 IST
  const now = new Date('2026-12-29T20:00:00.000Z');
  // 2027-01-06T18:00:00Z = 2027-01-06 23:30 IST (exactly 7 IST calendar days after 2026-12-30)
  const expiry = new Date('2027-01-06T18:00:00.000Z');

  const state = subscriptionService.computeSubscriptionState({
    plan: 'Quarterly',
    expiryDate: expiry,
    now,
  });
  assert.equal(state.status, 'Expiring Soon');
  assert.equal(state.remainingDays, 7);
  assert.equal(subscriptionService.toIstDateKey(expiry), '2027-01-06');
});

test('syncAllSubscriptionStatuses includes legacy Student-only subscriptions and triggerSubscriptionSweepOnDemand uses lease lock', async (t) => {
  const now = new Date('2026-12-30T06:00:00.000Z');
  const legacySid = new mongoose.Types.ObjectId();

  const origSubFind = Subscription.find;
  const origSubSave = Subscription.prototype.save;
  const origStudentFind = Student.find;
  const origStudentUpdate = Student.findByIdAndUpdate;
  const origAdminFindOne = AdminNotification.findOne;
  const origAdminCreate = AdminNotification.create;
  const origStudentNotifFindOne = StudentNotification.findOne;
  const origStudentNotifCreate = StudentNotification.create;
  const origLockUpdate = SubscriptionJobLock.findOneAndUpdate;
  const origLockDelete = SubscriptionJobLock.deleteOne;

  t.after(() => {
    Subscription.find = origSubFind;
    Subscription.prototype.save = origSubSave;
    Student.find = origStudentFind;
    Student.findByIdAndUpdate = origStudentUpdate;
    AdminNotification.findOne = origAdminFindOne;
    AdminNotification.create = origAdminCreate;
    StudentNotification.findOne = origStudentNotifFindOne;
    StudentNotification.create = origStudentNotifCreate;
    SubscriptionJobLock.findOneAndUpdate = origLockUpdate;
    SubscriptionJobLock.deleteOne = origLockDelete;
  });

  const adminCreated = [];
  Subscription.find = async () => [];
  Subscription.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    return this;
  };
  Student.find = () => ({
    select: () => ({
      lean: async () => [
        {
          _id: legacySid,
          name: 'Legacy Student',
          subscription: 'Quarterly',
          subscriptionExpiresAt: new Date('2027-01-02T00:00:00.000Z'), // 3 days from 2026-12-30
        },
      ],
    }),
  });
  Student.findByIdAndUpdate = async () => ({});
  AdminNotification.findOne = () => ({ lean: async () => null });
  AdminNotification.create = async (doc) => {
    adminCreated.push(doc);
    return { _id: new mongoose.Types.ObjectId(), ...doc };
  };
  StudentNotification.findOne = () => ({ lean: async () => null });
  StudentNotification.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
  SubscriptionJobLock.findOneAndUpdate = async (_q, update) => ({
    _id: 'subscription-status-sweeper',
    ownerId: update.$set.ownerId,
  });
  SubscriptionJobLock.deleteOne = async () => ({ deletedCount: 1 });

  const res = await subscriptionSweeper.triggerSubscriptionSweepOnDemand({ now });
  assert.equal(res.skipped, false);
  assert.equal(res.legacySyncedCount, 1);
  assert.equal(res.notificationsCreated, 1);
  assert.equal(adminCreated[0].type, '3 Days Remaining');
  assert.equal(adminCreated[0].dedupeKey, `${legacySid}:2027-01-02:3 Days Remaining`);
});

test('renewStudentSubscription auto-resolves prior 7/3/1-day and Expired notifications', async (t) => {
  const sid = new mongoose.Types.ObjectId();
  const now = new Date('2026-12-30T06:00:00.000Z');
  const origSubFindOne = Subscription.findOne;
  const origSubSave = Subscription.prototype.save;
  const origStudentUpdate = Student.findByIdAndUpdate;
  const origStudentFindById = Student.findById;
  const origHistoryCreate = SubscriptionRenewalHistory.create;
  const origAdminUpdateMany = AdminNotification.updateMany;
  const origStudentNotifUpdateMany = StudentNotification.updateMany;
  const origAdminFindOne = AdminNotification.findOne;
  const origAdminCreate = AdminNotification.create;
  const origStudentNotifFindOne = StudentNotification.findOne;
  const origStudentNotifCreate = StudentNotification.create;

  let adminResolveArgs = null;
  let studentResolveArgs = null;

  t.after(() => {
    Subscription.findOne = origSubFindOne;
    Subscription.prototype.save = origSubSave;
    Student.findByIdAndUpdate = origStudentUpdate;
    Student.findById = origStudentFindById;
    SubscriptionRenewalHistory.create = origHistoryCreate;
    AdminNotification.updateMany = origAdminUpdateMany;
    StudentNotification.updateMany = origStudentNotifUpdateMany;
    AdminNotification.findOne = origAdminFindOne;
    AdminNotification.create = origAdminCreate;
    StudentNotification.findOne = origStudentNotifFindOne;
    StudentNotification.create = origStudentNotifCreate;
  });

  Subscription.findOne = async () => null;
  Subscription.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    return this;
  };
  Student.findByIdAndUpdate = async () => ({});
  Student.findById = () => ({ select: () => ({ lean: async () => ({ _id: sid, name: 'Renewed User' }) }) });
  SubscriptionRenewalHistory.create = async (d) => d;
  AdminNotification.updateMany = async (filter, update) => {
    adminResolveArgs = { filter, update };
    return { modifiedCount: 2 };
  };
  StudentNotification.updateMany = async (filter, update) => {
    studentResolveArgs = { filter, update };
    return { modifiedCount: 2 };
  };
  AdminNotification.findOne = () => ({ lean: async () => null });
  AdminNotification.create = async (d) => ({ _id: new mongoose.Types.ObjectId(), ...d });
  StudentNotification.findOne = () => ({ lean: async () => null });
  StudentNotification.create = async (d) => ({ _id: new mongoose.Types.ObjectId(), ...d });

  const out = await subscriptionService.renewStudentSubscription(
    sid,
    { plan: 'Quarterly', paymentStatus: 'Paid' },
    now
  );
  assert.equal(out.activated, true);
  assert.equal(String(adminResolveArgs.filter.studentId), String(sid));
  assert.equal(adminResolveArgs.filter.isRead, false);
  assert.equal(adminResolveArgs.update.$set.isRead, true);
  assert.equal(adminResolveArgs.update.$set['metadata.superseded'], true);
  assert.equal(studentResolveArgs.update.$set['metadata.supersededReason'], 'renewed');
});

test('markNotificationRead populates studentId, subscriptionId, courseName, and planName', async (t) => {
  const nid = new mongoose.Types.ObjectId();
  const sid = new mongoose.Types.ObjectId();
  const subId = new mongoose.Types.ObjectId();
  const cid = new mongoose.Types.ObjectId();

  const origUpdate = AdminNotification.findByIdAndUpdate;
  const origCount = AdminNotification.countDocuments;
  const origCourseFind = Course.find;

  t.after(() => {
    AdminNotification.findByIdAndUpdate = origUpdate;
    AdminNotification.countDocuments = origCount;
    Course.find = origCourseFind;
  });

  AdminNotification.findByIdAndUpdate = () => {
    const chain = {
      populate() { return chain; },
      async lean() {
        return {
          _id: nid,
          type: '3 Days Remaining',
          studentId: { _id: sid, name: 'Riya Patel', email: 'riya@example.com', courseRef: cid },
          subscriptionId: { _id: subId, plan: 'Half Yearly', expiryDate: new Date('2027-01-02T00:00:00.000Z') },
          title: 'Subscription Reminder: 3 Days Remaining',
          message: 'Riya Patel: 3 Days Remaining',
          isRead: true,
        };
      },
    };
    return chain;
  };
  Course.find = () => ({
    select: () => ({ lean: async () => [{ _id: cid, title: 'Organon Mastery' }] }),
  });
  AdminNotification.countDocuments = async () => 0;

  const res = makeRes();
  await controller.markNotificationRead({ params: { id: String(nid) } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.studentId, String(sid));
  assert.equal(res.body.data.studentName, 'Riya Patel');
  assert.equal(res.body.data.studentEmail, 'riya@example.com');
  assert.equal(res.body.data.courseName, 'Organon Mastery');
  assert.equal(res.body.data.planName, 'Half Yearly');
  assert.equal(res.body.data.isRead, true);
});
