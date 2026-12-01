const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { app } = require('../server');
const ActivityLog = require('../models/ActivityLog');
const Activity = require('../models/Activity');
const Admin = require('../models/admin.model');
const memoryCache = require('../utils/cache');
const {
  recordActivityLog,
  inferCategory,
  serializeHistoryEntry,
  formatISTDateTime,
} = require('../services/activityLogService');

function makeAdminToken(adminId = '6ab22e587673467c98bb3701') {
  const secret =
    process.env.JWT_SECRET || 'white_coat_academy_secret_jwt_key_2026_super_secure';
  return jwt.sign(
    {
      id: adminId,
      userId: adminId,
      adminId,
      email: 'audit-admin@whitecoat.academy',
      role: 'admin',
    },
    secret,
    { expiresIn: '15m' }
  );
}

function simulateRequest({ method = 'GET', url = '/', headers = {}, body = null }) {
  return new Promise((resolve) => {
    const req = {
      method,
      url,
      originalUrl: url,
      headers: {
        accept: 'application/json',
        ...headers,
      },
      body: body || {},
      query: {},
      params: {},
      ip: '127.0.0.1',
      connection: { remoteAddress: '127.0.0.1' },
      socket: { remoteAddress: '127.0.0.1' },
      get(header) {
        return this.headers[header.toLowerCase()];
      },
    };

    if (url.includes('?')) {
      const [pathPart, queryPart] = url.split('?');
      req.path = pathPart;
      const searchParams = new URLSearchParams(queryPart);
      for (const [k, v] of searchParams.entries()) {
        req.query[k] = v;
      }
    } else {
      req.path = url;
    }

    const res = {
      statusCode: 200,
      headers: {},
      body: null,
      headersSent: false,
      listeners: {},
      on(evt, fn) {
        this.listeners[evt] = this.listeners[evt] || [];
        this.listeners[evt].push(fn);
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        this.headersSent = true;
        for (const fn of this.listeners.finish || []) fn();
        resolve({ statusCode: this.statusCode, headers: this.headers, body: this.body });
        return this;
      },
      send(data) {
        this.body = data;
        this.headersSent = true;
        for (const fn of this.listeners.finish || []) fn();
        resolve({ statusCode: this.statusCode, headers: this.headers, body: this.body });
        return this;
      },
      setHeader(key, value) {
        this.headers[key] = value;
        return this;
      },
      getHeader(key) {
        return this.headers[key];
      },
      setTimeout() {},
    };

    app.handle(req, res, () => {
      resolve({ statusCode: res.statusCode || 404, headers: res.headers, body: res.body });
    });
  });
}

test('ActivityLogService infers student & admin categories and formats IST timestamp', () => {
  assert.strictEqual(inferCategory('login', '', 'student'), 'login');
  assert.strictEqual(inferCategory('lesson_viewed', '', 'student'), 'lesson_view');
  assert.strictEqual(inferCategory('exam_submitted', '', 'student'), 'exam');
  assert.strictEqual(inferCategory('live_class_viewed', '', 'student'), 'live_class');
  assert.strictEqual(inferCategory('course_created', '', 'admin'), 'course');
  assert.strictEqual(inferCategory('exam_published', '', 'admin'), 'exam');
  assert.strictEqual(inferCategory('live_class_created', '', 'admin'), 'live_class');
  assert.strictEqual(inferCategory('student_approved', '', 'admin'), 'student');

  const formatted = formatISTDateTime('2026-12-01T09:00:00.000Z');
  assert.ok(formatted.includes('IST'), `Expected IST suffix, got: ${formatted}`);

  const serialized = serializeHistoryEntry({
    _id: new mongoose.Types.ObjectId('6ab22e587673467c98bb3710'),
    actorType: 'student',
    actorId: 'stu-1',
    actorName: 'Dr. Amina',
    actorEmail: 'amina@example.com',
    actionType: 'lesson_viewed',
    category: 'lesson_view',
    title: 'Lesson viewed',
    description: 'Dr. Amina opened PART 2 in KPSC',
    metadata: { courseName: 'KPSC', lessonTitle: 'PART 2' },
    timestamp: new Date('2026-12-01T09:00:00.000Z'),
  });
  assert.strictEqual(serialized.actorName, 'Dr. Amina');
  assert.strictEqual(serialized.category, 'lesson_view');
  assert.ok(serialized.formattedDateIST.includes('IST'));
});

test('recordActivityLog deduplicates repeated rapid events when dedupeWindowMs is set', async () => {
  memoryCache.flush();
  const originalCreate = ActivityLog.create;
  const createdDocs = [];
  ActivityLog.create = async (doc) => {
    createdDocs.push(doc);
    return { _id: 'mock-id-' + createdDocs.length, ...doc };
  };

  try {
    const first = await recordActivityLog({
      actorType: 'student',
      actorId: 'stu-dedupe',
      actorName: 'Student One',
      actionType: 'course_viewed',
      category: 'lesson_view',
      title: 'Course opened',
      description: 'Student One opened KPSC',
      dedupeWindowMs: 60000,
      dedupeKey: 'course-kpsc',
    });
    const second = await recordActivityLog({
      actorType: 'student',
      actorId: 'stu-dedupe',
      actorName: 'Student One',
      actionType: 'course_viewed',
      category: 'lesson_view',
      title: 'Course opened',
      description: 'Student One opened KPSC',
      dedupeWindowMs: 60000,
      dedupeKey: 'course-kpsc',
    });

    assert.ok(first);
    assert.strictEqual(second, null);
    assert.strictEqual(createdDocs.length, 1);
  } finally {
    ActivityLog.create = originalCreate;
  }
});

test('GET /api/admin/history requires auth, validates queries, and paginates student/admin logs', async () => {
  memoryCache.flush();
  const adminId = '6ab22e587673467c98bb3701';
  const token = makeAdminToken(adminId);

  const origAdminFindById = Admin.findById;
  const origFind = ActivityLog.find;
  const origCount = ActivityLog.countDocuments;
  let capturedFilter = null;

  Admin.findById = () => ({
    select: () => ({
      lean: async () => ({
        _id: adminId,
        name: 'Audit Admin',
        email: 'audit-admin@whitecoat.academy',
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 0,
      }),
    }),
    lean: async () => ({
      _id: adminId,
      name: 'Audit Admin',
      email: 'audit-admin@whitecoat.academy',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 0,
    }),
  });

  const sampleLogs = [
    {
      _id: new mongoose.Types.ObjectId('6ab22e587673467c98bb3721'),
      actorType: 'student',
      actorId: 'stu-101',
      actorName: 'Dr. Priya',
      actorEmail: 'priya@example.com',
      actionType: 'lesson_viewed',
      category: 'lesson_view',
      title: 'Lesson viewed',
      description: 'Dr. Priya opened PART 2 in KPSC',
      metadata: { courseName: 'KPSC', lessonTitle: 'PART 2' },
      timestamp: new Date('2026-12-01T08:45:00.000Z'),
      createdAt: new Date('2026-12-01T08:45:00.000Z'),
    },
  ];

  ActivityLog.find = (filter) => {
    capturedFilter = filter;
    const chain = {
      sort: () => chain,
      skip: () => chain,
      limit: () => chain,
      lean: async () => sampleLogs,
    };
    return chain;
  };
  ActivityLog.countDocuments = async () => 25;

  try {
    // 1. Unauthenticated -> 401
    const unauth = await simulateRequest({
      method: 'GET',
      url: '/api/admin/history?tab=student',
    });
    assert.strictEqual(unauth.statusCode, 401);

    // 2. Invalid tab -> 400
    const badTab = await simulateRequest({
      method: 'GET',
      url: '/api/admin/history?tab=invalid',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.strictEqual(badTab.statusCode, 400);

    // 3. Invalid date range (from > to) -> 400
    const badRange = await simulateRequest({
      method: 'GET',
      url: '/api/admin/history?from=2026-12-10&to=2026-12-01',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.strictEqual(badRange.statusCode, 400);

    // 4. Valid paginated filtered request -> 200
    const res = await simulateRequest({
      method: 'GET',
      url: '/api/admin/history?tab=student&type=lesson_view&search=KPSC&from=2026-12-01&to=2026-12-01&page=1&limit=20',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body?.success, true);
    assert.strictEqual(res.body?.data?.length, 1);
    assert.strictEqual(res.body?.data[0]?.actorName, 'Dr. Priya');
    assert.strictEqual(res.body?.data[0]?.description, 'Dr. Priya opened PART 2 in KPSC');
    assert.ok(res.body?.data[0]?.formattedDateIST.includes('IST'));
    assert.strictEqual(res.body?.pagination?.total, 25);
    assert.strictEqual(res.body?.pagination?.totalPages, 2);
    assert.strictEqual(res.body?.pagination?.hasNextPage, true);
    assert.ok(Array.isArray(capturedFilter?.$and));
  } finally {
    Admin.findById = origAdminFindById;
    ActivityLog.find = origFind;
    ActivityLog.countDocuments = origCount;
  }
});

test('GET /api/admin/activities deduplicates rapid identical entries cleanly', async () => {
  memoryCache.flush();
  const adminId = '6ab22e587673467c98bb3701';
  const token = makeAdminToken(adminId);

  const origAdminFindById = Admin.findById;
  const origLogFind = ActivityLog.find;
  const origActFind = Activity.find;

  Admin.findById = () => ({
    select: () => ({
      lean: async () => ({
        _id: adminId,
        name: 'Audit Admin',
        email: 'audit-admin@whitecoat.academy',
        role: 'ADMIN',
        isActive: true,
        tokenVersion: 0,
      }),
    }),
    lean: async () => ({
      _id: adminId,
      name: 'Audit Admin',
      email: 'audit-admin@whitecoat.academy',
      role: 'ADMIN',
      isActive: true,
      tokenVersion: 0,
    }),
  });

  const duplicateTime1 = new Date('2026-12-01T09:00:00.000Z');
  const duplicateTime2 = new Date('2026-12-01T08:59:00.000Z');
  const distinctTime = new Date('2026-12-01T08:40:00.000Z');

  ActivityLog.find = () => {
    const chain = {
      sort: () => chain,
      limit: () => chain,
      lean: async () => [
        {
          _id: 'log-1',
          actorType: 'student',
          actorId: 'stu-1',
          actorName: 'Dr. Ali',
          actionType: 'lesson_viewed',
          category: 'lesson_view',
          title: 'Lesson viewed',
          description: 'Dr. Ali opened PART 2 in KPSC',
          timestamp: duplicateTime1,
          createdAt: duplicateTime1,
        },
        {
          _id: 'log-2',
          actorType: 'student',
          actorId: 'stu-1',
          actorName: 'Dr. Ali',
          actionType: 'lesson_viewed',
          category: 'lesson_view',
          title: 'Lesson viewed',
          description: 'Dr. Ali opened PART 2 in KPSC',
          timestamp: duplicateTime2,
          createdAt: duplicateTime2,
        },
        {
          _id: 'log-3',
          actorType: 'admin',
          actorId: adminId,
          actorName: 'Audit Admin',
          actionType: 'course_created',
          category: 'course',
          title: 'Course created',
          description: 'Created course "KPSC"',
          timestamp: distinctTime,
          createdAt: distinctTime,
        },
      ],
    };
    return chain;
  };
  Activity.find = () => {
    const chain = {
      select: () => chain,
      sort: () => chain,
      limit: () => chain,
      lean: async () => [],
    };
    return chain;
  };

  try {
    const res = await simulateRequest({
      method: 'GET',
      url: '/api/admin/activities?limit=10',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body?.success, true);
    assert.strictEqual(res.body?.data?.length, 2);
    assert.strictEqual(res.body?.data[0]?.id, 'log-1');
    assert.strictEqual(res.body?.data[1]?.id, 'log-3');
  } finally {
    Admin.findById = origAdminFindById;
    ActivityLog.find = origLogFind;
    Activity.find = origActFind;
  }
});
