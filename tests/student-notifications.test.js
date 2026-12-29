const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Student = require('../models/Student');
const Subscription = require('../models/Subscription');
const AdminNotification = require('../models/AdminNotification');
const StudentNotification = require('../models/StudentNotification');
const SubscriptionJobLock = require('../models/SubscriptionJobLock');

const subscriptionService = require('../services/subscriptionService');
const subscriptionSweeper = require('../services/subscriptionSweeper');
const controller = require('../controllers/subscriptionManagementController');

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

test('syncAllSubscriptionStatuses creates deduped 7/3/1-day and Expired notifications in both AdminNotification and StudentNotification', async (t) => {
  const now = new Date('2026-12-29T00:00:00.000Z');
  const s7 = new mongoose.Types.ObjectId();
  const s3 = new mongoose.Types.ObjectId();
  const s1 = new mongoose.Types.ObjectId();
  const sExp = new mongoose.Types.ObjectId();

  const subs = [
    { _id: new mongoose.Types.ObjectId(), studentId: s7, plan: 'Quarterly', expiryDate: new Date('2027-01-05T00:00:00.000Z'), status: 'Active', remainingDays: 10, save: async function () { return this; } },
    { _id: new mongoose.Types.ObjectId(), studentId: s3, plan: 'Half Yearly', expiryDate: new Date('2027-01-01T00:00:00.000Z'), status: 'Expiring Soon', remainingDays: 4, save: async function () { return this; } },
    { _id: new mongoose.Types.ObjectId(), studentId: s1, plan: 'Yearly', expiryDate: new Date('2026-12-30T00:00:00.000Z'), status: 'Expiring Soon', remainingDays: 2, save: async function () { return this; } },
    { _id: new mongoose.Types.ObjectId(), studentId: sExp, plan: 'Quarterly', expiryDate: new Date('2026-12-28T00:00:00.000Z'), status: 'Expiring Soon', remainingDays: 1, save: async function () { return this; } },
  ];

  const adminNotifs = [];
  const studentNotifs = [];

  const origSubFind = Subscription.find;
  const origStudentUpdate = Student.findByIdAndUpdate;
  const origStudentFindById = Student.findById;
  const origAdminFindOne = AdminNotification.findOne;
  const origAdminCreate = AdminNotification.create;
  const origStudentNotifFindOne = StudentNotification.findOne;
  const origStudentNotifCreate = StudentNotification.create;

  t.after(() => {
    Subscription.find = origSubFind;
    Student.findByIdAndUpdate = origStudentUpdate;
    Student.findById = origStudentFindById;
    AdminNotification.findOne = origAdminFindOne;
    AdminNotification.create = origAdminCreate;
    StudentNotification.findOne = origStudentNotifFindOne;
    StudentNotification.create = origStudentNotifCreate;
  });

  Subscription.find = async () => subs;
  Student.findByIdAndUpdate = async () => ({});
  Student.findById = (id) => ({ select: () => ({ lean: async () => ({ _id: id, name: 'Student' }) }) });

  AdminNotification.findOne = (q) => ({
    lean: async () => adminNotifs.find((n) => n.dedupeKey === q.dedupeKey) || null,
  });
  AdminNotification.create = async (doc) => {
    if (doc.dedupeKey && adminNotifs.some((n) => n.dedupeKey === doc.dedupeKey)) {
      const err = new Error('dup');
      err.code = 11000;
      throw err;
    }
    const created = { _id: new mongoose.Types.ObjectId(), ...doc };
    adminNotifs.push(created);
    return created;
  };

  StudentNotification.findOne = (q) => ({
    lean: async () => studentNotifs.find((n) => n.dedupeKey === q.dedupeKey) || null,
  });
  StudentNotification.create = async (doc) => {
    if (doc.dedupeKey && studentNotifs.some((n) => n.dedupeKey === doc.dedupeKey)) {
      const err = new Error('dup');
      err.code = 11000;
      throw err;
    }
    const created = { _id: new mongoose.Types.ObjectId(), ...doc };
    studentNotifs.push(created);
    return created;
  };

  // First sweep creates all 4 notifications in both collections
  const firstRun = await subscriptionService.syncAllSubscriptionStatuses({ now });
  assert.equal(firstRun.scannedCount, 4);
  assert.equal(firstRun.notificationsCreated, 4);
  assert.deepEqual(adminNotifs.map((n) => n.type), [
    '7 Days Remaining',
    '3 Days Remaining',
    '1 Day Remaining',
    'Subscription Expired',
  ]);
  assert.deepEqual(studentNotifs.map((n) => n.type), [
    '7 Days Remaining',
    '3 Days Remaining',
    '1 Day Remaining',
    'Subscription Expired',
  ]);
  assert.equal(studentNotifs[0].fcmStatus, 'not_configured');
  assert.ok(studentNotifs[0].expiryDate instanceof Date);

  // Second sweep at same milestone creates 0 duplicates
  const secondRun = await subscriptionService.syncAllSubscriptionStatuses({ now });
  assert.equal(secondRun.notificationsCreated, 0);
  assert.equal(adminNotifs.length, 4);
  assert.equal(studentNotifs.length, 4);
});

test('runSubscriptionSweep skips when SubscriptionJobLock is already held', async (t) => {
  const origLockUpdate = SubscriptionJobLock.findOneAndUpdate;
  t.after(() => { SubscriptionJobLock.findOneAndUpdate = origLockUpdate; });

  SubscriptionJobLock.findOneAndUpdate = async () => ({
    _id: 'subscription-status-sweeper',
    ownerId: 'other-worker',
  });

  const res = await subscriptionSweeper.runSubscriptionSweep();
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'lock_held');
});

test('Student notification endpoints enforce student isolation, filters, read, and read-all, while Admin endpoints remain intact', async (t) => {
  const studentA = new mongoose.Types.ObjectId();
  const studentB = new mongoose.Types.ObjectId();
  const nA1 = new mongoose.Types.ObjectId();
  const nA2 = new mongoose.Types.ObjectId();
  const nB1 = new mongoose.Types.ObjectId();

  const studentStore = [
    { _id: nA1, studentId: studentA, type: '7 Days Remaining', title: '7d', message: '7d', isRead: false, readAt: null, createdAt: new Date() },
    { _id: nA2, studentId: studentA, type: '3 Days Remaining', title: '3d', message: '3d', isRead: true, readAt: new Date(), createdAt: new Date() },
    { _id: nB1, studentId: studentB, type: '1 Day Remaining', title: '1d', message: '1d', isRead: false, readAt: null, createdAt: new Date() },
  ];

  const origStudentFindById = Student.findById;
  const origStudentFindOne = Student.findOne;
  const origSnFind = StudentNotification.find;
  const origSnCount = StudentNotification.countDocuments;
  const origSnFindOneAndUpdate = StudentNotification.findOneAndUpdate;
  const origSnUpdateMany = StudentNotification.updateMany;
  const origAnFind = AdminNotification.find;
  const origAnCount = AdminNotification.countDocuments;

  t.after(() => {
    Student.findById = origStudentFindById;
    Student.findOne = origStudentFindOne;
    StudentNotification.find = origSnFind;
    StudentNotification.countDocuments = origSnCount;
    StudentNotification.findOneAndUpdate = origSnFindOneAndUpdate;
    StudentNotification.updateMany = origSnUpdateMany;
    AdminNotification.find = origAnFind;
    AdminNotification.countDocuments = origAnCount;
  });

  Student.findById = async (id) => ({ _id: id, name: 'Test' });
  Student.findOne = async () => null;

  StudentNotification.find = (filter) => ({
    sort: () => ({
      limit: () => ({
        lean: async () => studentStore.filter((n) => {
          if (filter.studentId && String(n.studentId) !== String(filter.studentId)) return false;
          if (filter.type && n.type !== filter.type) return false;
          if (filter.isRead !== undefined && n.isRead !== filter.isRead) return false;
          return true;
        }),
      }),
    }),
  });
  StudentNotification.countDocuments = async (filter) =>
    studentStore.filter((n) =>
      (!filter.studentId || String(n.studentId) === String(filter.studentId)) &&
      (filter.isRead === undefined || n.isRead === filter.isRead)
    ).length;

  StudentNotification.findOneAndUpdate = async (filter, update) => {
    const item = studentStore.find(
      (n) => String(n._id) === String(filter._id) && String(n.studentId) === String(filter.studentId)
    );
    if (!item) return null;
    Object.assign(item, update.$set);
    return item;
  };

  StudentNotification.updateMany = async (filter, update) => {
    let modifiedCount = 0;
    for (const item of studentStore) {
      if (String(item.studentId) === String(filter.studentId) && item.isRead === filter.isRead) {
        Object.assign(item, update.$set);
        modifiedCount += 1;
      }
    }
    return { modifiedCount };
  };

  // 1. Student A lists unreadOnly notifications -> only nA1
  const listRes = makeRes();
  await controller.getStudentNotifications(
    { user: { id: String(studentA) }, query: { unreadOnly: 'true' } },
    listRes
  );
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.count, 1);
  assert.equal(listRes.body.unreadCount, 1);
  assert.equal(String(listRes.body.data[0]._id), String(nA1));

  // 2. Student A tries to mark Student B's notification read -> 404 (isolation)
  const crossRes = makeRes();
  await controller.markStudentNotificationRead(
    { params: { id: String(nB1) }, user: { id: String(studentA) } },
    crossRes
  );
  assert.equal(crossRes.statusCode, 404);
  assert.equal(studentStore.find((n) => n._id === nB1).isRead, false);

  // 3. Student A marks nA1 read -> 200
  const readRes = makeRes();
  await controller.markStudentNotificationRead(
    { params: { id: String(nA1) }, user: { id: String(studentA) } },
    readRes
  );
  assert.equal(readRes.statusCode, 200);
  assert.equal(readRes.body.data.isRead, true);

  // 4. Reset nA1 unread and test read-all -> only marks Student A's unread, leaves Student B unread
  studentStore[0].isRead = false;
  const readAllRes = makeRes();
  await controller.markAllStudentNotificationsRead(
    { user: { id: String(studentA) } },
    readAllRes
  );
  assert.equal(readAllRes.statusCode, 200);
  assert.equal(readAllRes.body.modifiedCount, 1);
  assert.equal(studentStore[0].isRead, true);
  assert.equal(studentStore[2].isRead, false);

  // 5. Verify admin notifications endpoint still works
  AdminNotification.find = () => ({
    populate: () => ({
      sort: () => ({
        limit: () => ({ lean: async () => [] }),
      }),
    }),
  });
  AdminNotification.countDocuments = async () => 0;
  const adminListRes = makeRes();
  await controller.getAdminNotifications({ query: {} }, adminListRes);
  assert.equal(adminListRes.statusCode, 200);
});
