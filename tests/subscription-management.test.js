const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');

const Student = require('../models/Student');
const User = require('../models/User');
const Course = require('../models/Course');
const Subscription = require('../models/Subscription');
const SubscriptionRenewalHistory = require('../models/SubscriptionRenewalHistory');
const AdminNotification = require('../models/AdminNotification');
const StudentNotification = require('../models/StudentNotification');
const Payment = require('../models/Payment');
const WebhookEvent = require('../models/WebhookEvent');

const subscriptionService = require('../services/subscriptionService');
const subscriptionController = require('../controllers/subscriptionManagementController');
const paymentController = require('../controllers/paymentController');

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

test('computeSubscriptionState enforces Active (>7d), Expiring Soon (0-7d), Expired (<now), and No Subscription', () => {
  const now = new Date('2026-12-01T10:00:00.000Z');

  assert.deepEqual(
    subscriptionService.computeSubscriptionState({ plan: 'None', expiryDate: null, now }),
    { status: 'No Subscription', remainingDays: 0 }
  );

  const in10Days = new Date('2026-12-11T10:00:00.000Z');
  assert.deepEqual(
    subscriptionService.computeSubscriptionState({ plan: 'Quarterly', expiryDate: in10Days, now }),
    { status: 'Active', remainingDays: 10 }
  );

  const in7Days = new Date('2026-12-08T10:00:00.000Z');
  assert.deepEqual(
    subscriptionService.computeSubscriptionState({ plan: 'Quarterly', expiryDate: in7Days, now }),
    { status: 'Expiring Soon', remainingDays: 7 }
  );

  const in2Hours = new Date('2026-12-01T12:00:00.000Z');
  assert.deepEqual(
    subscriptionService.computeSubscriptionState({ plan: 'Quarterly', expiryDate: in2Hours, now }),
    { status: 'Expiring Soon', remainingDays: 1 }
  );

  const yesterday = new Date('2026-11-30T10:00:00.000Z');
  assert.deepEqual(
    subscriptionService.computeSubscriptionState({ plan: 'Quarterly', expiryDate: yesterday, now }),
    { status: 'Expired', remainingDays: 0 }
  );
});

test('renewStudentSubscription: unexpired starts at currentExpiry+1d, expired starts at renewalDate, Pending/Failed never activates', async (t) => {
  const studentId = new mongoose.Types.ObjectId();
  let subDoc = null;
  const historyRows = [];

  const origFindOne = Subscription.findOne;
  const origSubSave = Subscription.prototype.save;
  const origStudentUpdate = Student.findByIdAndUpdate;
  const origStudentFindById = Student.findById;
  const origHistCreate = SubscriptionRenewalHistory.create;
  const origNotifFindOne = AdminNotification.findOne;
  const origNotifCreate = AdminNotification.create;
  const origStuNotifFindOne = StudentNotification.findOne;
  const origStuNotifCreate = StudentNotification.create;

  t.after(() => {
    Subscription.findOne = origFindOne;
    Subscription.prototype.save = origSubSave;
    Student.findByIdAndUpdate = origStudentUpdate;
    Student.findById = origStudentFindById;
    SubscriptionRenewalHistory.create = origHistCreate;
    AdminNotification.findOne = origNotifFindOne;
    AdminNotification.create = origNotifCreate;
    StudentNotification.findOne = origStuNotifFindOne;
    StudentNotification.create = origStuNotifCreate;
  });

  Subscription.findOne = async () => subDoc;
  Subscription.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    subDoc = this;
    return this;
  };
  Student.findByIdAndUpdate = async () => ({});
  Student.findById = () => ({ select: () => ({ lean: async () => ({ _id: studentId, name: 'Amina' }) }) });
  SubscriptionRenewalHistory.create = async (doc) => {
    const entry = { _id: new mongoose.Types.ObjectId(), ...doc };
    historyRows.push(entry);
    return entry;
  };
  AdminNotification.findOne = () => ({ lean: async () => null });
  AdminNotification.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
  StudentNotification.findOne = () => ({ lean: async () => null });
  StudentNotification.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });

  // 1. Seed unexpired subscription expiring 2026-12-20
  const currentExpiry = new Date('2026-12-20T00:00:00.000Z');
  subDoc = new Subscription({
    studentId,
    plan: 'Quarterly',
    startDate: new Date('2026-09-20T00:00:00.000Z'),
    expiryDate: currentExpiry,
    status: 'Active',
    remainingDays: 15,
  });

  const now = new Date('2026-12-05T00:00:00.000Z');

  // 2. Pending renewal must NOT activate or change expiryDate, but must append history
  const pendingRes = await subscriptionService.renewStudentSubscription(
    studentId,
    { plan: 'Half Yearly', paymentStatus: 'Pending', transactionRef: 'tx_pend_1' },
    now
  );
  assert.equal(pendingRes.activated, false);
  assert.equal(subDoc.expiryDate.toISOString(), currentExpiry.toISOString());
  assert.equal(historyRows.length, 1);
  assert.equal(historyRows[0].paymentStatus, 'Pending');

  // 3. Failed renewal must NOT activate
  const failedRes = await subscriptionService.renewStudentSubscription(
    studentId,
    { plan: 'Half Yearly', paymentStatus: 'Failed', transactionRef: 'tx_fail_1' },
    now
  );
  assert.equal(failedRes.activated, false);
  assert.equal(historyRows.length, 2);
  assert.equal(historyRows[1].paymentStatus, 'Failed');

  // 4. Paid renewal while unexpired -> startDate = currentExpiry + 1 day (2026-12-21)
  const paidUnexpired = await subscriptionService.renewStudentSubscription(
    studentId,
    { plan: 'Half Yearly', paymentStatus: 'Paid', transactionRef: 'tx_paid_1' },
    now
  );
  assert.equal(paidUnexpired.activated, true);
  assert.equal(new Date(paidUnexpired.subscription.startDate).toISOString(), '2026-12-21T00:00:00.000Z');
  assert.equal(new Date(paidUnexpired.subscription.expiryDate).toISOString(), '2027-06-21T00:00:00.000Z');
  assert.equal(historyRows.length, 3); // append-only

  // 5. Paid renewal after expiry -> startDate = renewalDate
  subDoc.expiryDate = new Date('2026-11-01T00:00:00.000Z');
  subDoc.status = 'Expired';
  const paidExpired = await subscriptionService.renewStudentSubscription(
    studentId,
    { plan: 'Yearly', paymentStatus: 'Paid', transactionRef: 'tx_paid_2', renewalDate: now },
    now
  );
  assert.equal(paidExpired.activated, true);
  assert.equal(new Date(paidExpired.subscription.startDate).toISOString(), now.toISOString());
  assert.equal(new Date(paidExpired.subscription.expiryDate).toISOString(), '2027-12-05T00:00:00.000Z');
  assert.equal(historyRows.length, 4);
});

test('Payment webhook verifies HMAC signature, enforces atomic idempotency (200 on duplicate), and activates only on Paid', async (t) => {
  process.env.PAYMENT_WEBHOOK_SECRET = 'test_webhook_secret_123';
  const studentId = new mongoose.Types.ObjectId();
  const seenEvents = new Set();
  let paymentDoc = {
    _id: new mongoose.Types.ObjectId(),
    studentId,
    subscriptionId: null,
    plan: 'Quarterly',
    amount: 2999,
    paymentMethod: 'Razorpay',
    transactionId: 'pay_tx_999',
    paymentStatus: 'Pending',
    save: async function () { return this; },
  };
  let subDoc = null;

  const origWebhookCreate = WebhookEvent.create;
  const origPaymentFindOne = Payment.findOne;
  const origSubFindOne = Subscription.findOne;
  const origSubSave = Subscription.prototype.save;
  const origStudentUpdate = Student.findByIdAndUpdate;
  const origStudentFindById = Student.findById;
  const origHistCreate = SubscriptionRenewalHistory.create;
  const origNotifFindOne = AdminNotification.findOne;
  const origNotifCreate = AdminNotification.create;
  const origStuNotifFindOne = StudentNotification.findOne;
  const origStuNotifCreate = StudentNotification.create;

  t.after(() => {
    delete process.env.PAYMENT_WEBHOOK_SECRET;
    WebhookEvent.create = origWebhookCreate;
    Payment.findOne = origPaymentFindOne;
    Subscription.findOne = origSubFindOne;
    Subscription.prototype.save = origSubSave;
    Student.findByIdAndUpdate = origStudentUpdate;
    Student.findById = origStudentFindById;
    SubscriptionRenewalHistory.create = origHistCreate;
    AdminNotification.findOne = origNotifFindOne;
    AdminNotification.create = origNotifCreate;
    StudentNotification.findOne = origStuNotifFindOne;
    StudentNotification.create = origStuNotifCreate;
  });

  WebhookEvent.create = async (doc) => {
    if (seenEvents.has(doc.eventId)) {
      const err = new Error('Duplicate');
      err.code = 11000;
      throw err;
    }
    seenEvents.add(doc.eventId);
    return doc;
  };
  Payment.findOne = async () => paymentDoc;
  Subscription.findOne = async () => subDoc;
  Subscription.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    subDoc = this;
    return this;
  };
  Student.findByIdAndUpdate = async () => ({});
  Student.findById = () => ({ select: () => ({ lean: async () => ({ _id: studentId, name: 'Test' }) }) });
  SubscriptionRenewalHistory.create = async (doc) => doc;
  AdminNotification.findOne = () => ({ lean: async () => null });
  AdminNotification.create = async (doc) => doc;
  StudentNotification.findOne = () => ({ lean: async () => null });
  StudentNotification.create = async (doc) => doc;

  const payload = { eventId: 'evt_1001', transactionId: 'pay_tx_999', paymentStatus: 'Paid' };
  const rawBody = Buffer.from(JSON.stringify(payload));
  const validSig = crypto.createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET).update(rawBody).digest('hex');

  // 1. Bad signature -> 401
  const badRes = makeRes();
  await paymentController.handlePaymentWebhook({ headers: { 'x-webhook-signature': 'bad' }, body: payload, rawBody }, badRes);
  assert.equal(badRes.statusCode, 401);

  // 2. Valid signature -> 200 & activated
  const okRes = makeRes();
  await paymentController.handlePaymentWebhook({ headers: { 'x-webhook-signature': validSig }, body: payload, rawBody }, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.activated, true);
  assert.equal(paymentDoc.paymentStatus, 'Paid');

  // 3. Duplicate retry -> 200 { duplicate: true }
  const dupRes = makeRes();
  await paymentController.handlePaymentWebhook({ headers: { 'x-webhook-signature': validSig }, body: payload, rawBody }, dupRes);
  assert.equal(dupRes.statusCode, 200);
  assert.equal(dupRes.body.duplicate, true);
});

test('Dashboard aggregations and course access gating (free allowed, expired/none blocked, active allowed)', async (t) => {
  const origSubCount = Subscription.countDocuments;
  const origSubAgg = Subscription.aggregate;
  const origHistCount = SubscriptionRenewalHistory.countDocuments;
  const origCourseFindById = Course.findById;
  const origStudentFindById = Student.findById;
  const origSubFindOne = Subscription.findOne;

  t.after(() => {
    Subscription.countDocuments = origSubCount;
    Subscription.aggregate = origSubAgg;
    SubscriptionRenewalHistory.countDocuments = origHistCount;
    Course.findById = origCourseFindById;
    Student.findById = origStudentFindById;
    Subscription.findOne = origSubFindOne;
  });

  let callIdx = 0;
  Subscription.countDocuments = async () => [12, 3, 4][callIdx++] ?? 0;
  SubscriptionRenewalHistory.countDocuments = async () => 2;
  const overviewRes = makeRes();
  await subscriptionController.getSubscriptionOverview({}, overviewRes);
  assert.equal(overviewRes.statusCode, 200);
  assert.deepEqual(overviewRes.body.data, {
    activeCount: 12,
    expiringSoonCount: 3,
    expiredCount: 4,
    pendingRenewalsCount: 2,
  });

  Subscription.aggregate = async () => [
    { _id: 'Quarterly', count: 5 },
    { _id: 'Yearly', count: 7 },
  ];
  const distRes = makeRes();
  await subscriptionController.getPlanDistribution({}, distRes);
  assert.deepEqual(distRes.body.data, { Quarterly: 5, 'Half Yearly': 0, Yearly: 7 });

  // Course access: free course allowed even without subscription
  const freeCourseId = new mongoose.Types.ObjectId();
  const paidCourseId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();

  Course.findById = (id) => ({
    select: () => ({
      lean: async () => (String(id) === String(freeCourseId)
        ? { _id: freeCourseId, title: 'Free Intro', isFree: true, price: 0 }
        : { _id: paidCourseId, title: 'Premium Course', isFree: false, price: 1999 }),
    }),
  });
  Student.findById = async () => ({ _id: studentId, accountStatus: 'Approved' });

  const freeRes = makeRes();
  await subscriptionController.checkStudentCourseAccess(
    { params: { courseId: String(freeCourseId) }, user: { id: String(studentId) } },
    freeRes
  );
  assert.equal(freeRes.statusCode, 200);
  assert.equal(freeRes.body.hasAccess, true);

  // Expired subscription -> 403
  Subscription.findOne = () => ({
    lean: async () => ({
      studentId,
      plan: 'Quarterly',
      expiryDate: new Date(Date.now() - 86400000),
    }),
  });
  const expiredRes = makeRes();
  await subscriptionController.checkStudentCourseAccess(
    { params: { courseId: String(paidCourseId) }, user: { id: String(studentId) } },
    expiredRes
  );
  assert.equal(expiredRes.statusCode, 403);
  assert.equal(expiredRes.body.hasAccess, false);
  assert.equal(expiredRes.body.reason, 'subscription_expired');

  // Active subscription -> 200
  Subscription.findOne = () => ({
    lean: async () => ({
      studentId,
      plan: 'Yearly',
      expiryDate: new Date(Date.now() + 30 * 86400000),
    }),
  });
  const activeRes = makeRes();
  await subscriptionController.checkStudentCourseAccess(
    { params: { courseId: String(paidCourseId) }, user: { id: String(studentId) } },
    activeRes
  );
  assert.equal(activeRes.statusCode, 200);
  assert.equal(activeRes.body.hasAccess, true);
});

test('checkStudentCourseAccess resolves canonical courseId (cloned batches) & getStudentSubscription falls back to legacy Student.subscription', async (t) => {
  const studentId = new mongoose.Types.ObjectId();
  const batchCourseObjectId = new mongoose.Types.ObjectId();

  const origCourseFindById = Course.findById;
  const origCourseFindOne = Course.findOne;
  const origStudentFindById = Student.findById;
  const origSubFindOne = Subscription.findOne;

  t.after(() => {
    Course.findById = origCourseFindById;
    Course.findOne = origCourseFindOne;
    Student.findById = origStudentFindById;
    Subscription.findOne = origSubFindOne;
  });

  Course.findById = () => ({ select: () => ({ lean: async () => null }) });
  Course.findOne = (query) => ({
    select: () => ({
      lean: async () => {
        const ors = query?.$or || [];
        const matched = ors.some((cond) => cond.courseId === 'CRS-BATCH-2');
        return matched
          ? {
              _id: batchCourseObjectId,
              courseId: 'CRS-BATCH-2',
              courseTitle: 'test — Batch 2',
              isFree: false,
              price: 2999,
            }
          : null;
      },
    }),
  });

  // Student has legacy Student.subscription = 'Quarterly' + status = 'Active' with no Subscription doc yet
  const legacyJoined = new Date(Date.now() - 10 * 86400000);
  Student.findById = async () => ({
    _id: studentId,
    accountStatus: 'Approved',
    status: 'Active',
    subscription: 'Quarterly',
    subscriptionStatus: 'None',
    joinedDate: legacyJoined,
  });
  Subscription.findOne = () => ({ lean: async () => null });

  const statusRes = makeRes();
  await subscriptionController.getMySubscriptionStatus(
    { user: { id: String(studentId) } },
    statusRes
  );
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.body.data.plan, 'Quarterly');
  assert.equal(statusRes.body.data.status, 'Active');

  const batchAccessRes = makeRes();
  await subscriptionController.checkStudentCourseAccess(
    { params: { courseId: 'CRS-BATCH-2' }, user: { id: String(studentId) } },
    batchAccessRes
  );
  assert.equal(batchAccessRes.statusCode, 200);
  assert.equal(batchAccessRes.body.hasAccess, true);
  assert.equal(batchAccessRes.body.reason, 'active_subscription');
});

test('adminStudentController syncs Subscription collection on createAdminStudent & updateAdminStudent', async (t) => {
  const adminStudentController = require('../controllers/adminStudentController');
  const studentId = new mongoose.Types.ObjectId();
  let savedSubDoc = null;
  let studentDoc = null;

  const origStudentFindOne = Student.findOne;
  const origStudentCreate = Student.create;
  const origStudentFindByIdAndUpdate = Student.findByIdAndUpdate;
  const origStudentFindOneAndUpdate = Student.findOneAndUpdate;
  const origUserFindOne = User.findOne;
  const origUserCreate = User.create;
  const origUserUpdate = User.findByIdAndUpdate;
  const origSubFindOne = Subscription.findOne;
  const origSubSave = Subscription.prototype.save;
  const origHistCreate = SubscriptionRenewalHistory.create;

  t.after(() => {
    Student.findOne = origStudentFindOne;
    Student.create = origStudentCreate;
    Student.findByIdAndUpdate = origStudentFindByIdAndUpdate;
    Student.findOneAndUpdate = origStudentFindOneAndUpdate;
    User.findOne = origUserFindOne;
    User.create = origUserCreate;
    User.findByIdAndUpdate = origUserUpdate;
    Subscription.findOne = origSubFindOne;
    Subscription.prototype.save = origSubSave;
    SubscriptionRenewalHistory.create = origHistCreate;
  });

  Student.findOne = async () => null;
  User.findOne = async () => null;
  User.create = async (u) => ({ _id: new mongoose.Types.ObjectId(), ...u });
  User.findByIdAndUpdate = async () => ({});
  Student.create = async (doc) => {
    studentDoc = {
      _id: studentId,
      ...doc,
      toObject() {
        return { ...this };
      },
    };
    return studentDoc;
  };
  Student.findByIdAndUpdate = async (id, patch) => {
    if (studentDoc && patch?.$set) {
      Object.assign(studentDoc, patch.$set);
    }
    return studentDoc;
  };
  Student.findOneAndUpdate = async () => studentDoc;
  Subscription.findOne = async () => savedSubDoc;
  Subscription.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    savedSubDoc = this;
    return this;
  };
  SubscriptionRenewalHistory.create = async (doc) => doc;

  const createRes = makeRes();
  await adminStudentController.createStudent(
    {
      admin: { email: 'admin@wca.test' },
      body: {
        name: 'test',
        email: 'test@wca.test',
        password: 'Password@123',
        subscription: 'Quarterly',
        subscriptionStartDate: '2026-12-24T00:00:00.000Z',
        subscriptionExpiresAt: '2027-03-24T00:00:00.000Z',
        status: 'Active',
      },
    },
    createRes
  );
  assert.equal(createRes.statusCode, 201);
  assert.equal(savedSubDoc.plan, 'Quarterly');
  assert.equal(savedSubDoc.startDate.toISOString(), '2026-12-24T00:00:00.000Z');
  assert.equal(savedSubDoc.expiryDate.toISOString(), '2027-03-24T00:00:00.000Z');
  assert.equal(studentDoc.subscriptionStatus, 'Active');

  const updateRes = makeRes();
  await adminStudentController.updateStudent(
    {
      params: { id: String(studentId) },
      admin: { email: 'admin@wca.test' },
      body: {
        subscription: 'Yearly',
        subscriptionStartDate: '2026-12-24T00:00:00.000Z',
        subscriptionExpiresAt: '2027-12-24T00:00:00.000Z',
        status: 'Active',
      },
    },
    updateRes
  );
  assert.equal(updateRes.statusCode, 200);
  assert.equal(savedSubDoc.plan, 'Yearly');
  assert.equal(savedSubDoc.expiryDate.toISOString(), '2027-12-24T00:00:00.000Z');
});
