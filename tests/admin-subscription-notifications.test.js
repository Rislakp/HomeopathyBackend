const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const AdminNotification = require('../models/AdminNotification');
const Course = require('../models/Course');
const Student = require('../models/Student');
const Subscription = require('../models/Subscription');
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
