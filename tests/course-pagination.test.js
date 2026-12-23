const test = require('node:test');
const assert = require('node:assert/strict');
const Course = require('../models/Course');
const courseController = require('../controllers/courseController');
const memoryCache = require('../utils/cache');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function buildSampleCourses(count = 25) {
  return Array.from({ length: count }, (_, i) => ({
    _id: `mongo_${i + 1}`,
    courseId: `CRS-${i + 1}`,
    courseTitle: `Course ${i + 1}`,
    instructor: 'Dr. Test',
    category: 'Organon',
    price: 999,
    duration: '10 hrs',
    status: i < 15 ? 'Published' : 'Draft',
    modules: [],
  }));
}

test('getCourses supports pagination, total/published counts, and all=true without 20-item cap', async () => {
  const originalFind = Course.find;
  const sample = buildSampleCourses(25);
  memoryCache.flush();

  Course.find = () => Promise.resolve(sample);
  try {
    // 1. Default page=1, limit=20
    const res1 = makeRes();
    await courseController.getCourses(
      { query: {}, user: { role: 'admin' }, protocol: 'https', get: () => 'api.whitecoat.academy' },
      res1,
    );
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.data.length, 20);
    assert.equal(res1.body.total, 25);
    assert.equal(res1.body.publishedCount, 15);
    assert.equal(res1.body.summary.totalCourses, 25);
    assert.equal(res1.body.summary.publishedCount, 15);
    assert.equal(res1.body.pagination.page, 1);
    assert.equal(res1.body.pagination.limit, 20);
    assert.equal(res1.body.pagination.totalPages, 2);
    assert.equal(res1.body.hasNextPage, true);
    assert.equal(res1.body.hasPreviousPage, false);

    // 2. Page 2 returns remaining 5 courses
    const res2 = makeRes();
    await courseController.getCourses(
      { query: { page: '2', limit: '20' }, user: { role: 'admin' }, protocol: 'https', get: () => 'api.whitecoat.academy' },
      res2,
    );
    assert.equal(res2.statusCode, 200);
    assert.equal(res2.body.data.length, 5);
    assert.equal(res2.body.total, 25);
    assert.equal(res2.body.hasNextPage, false);
    assert.equal(res2.body.hasPreviousPage, true);

    // 3. all=true returns all 25 courses without truncating to 20
    const resAll = makeRes();
    await courseController.getCourses(
      { query: { all: 'true' }, user: { role: 'admin' }, protocol: 'https', get: () => 'api.whitecoat.academy' },
      resAll,
    );
    assert.equal(resAll.statusCode, 200);
    assert.equal(resAll.body.data.length, 25);
    assert.equal(resAll.body.total, 25);
    assert.equal(resAll.body.publishedCount, 15);
    assert.equal(resAll.body.pagination.totalPages, 1);
    assert.equal(resAll.body.hasNextPage, false);

    // 4. limit=all also returns all 25 courses
    const resLimitAll = makeRes();
    await courseController.getCourses(
      { query: { limit: 'all' }, user: { role: 'admin' }, protocol: 'https', get: () => 'api.whitecoat.academy' },
      resLimitAll,
    );
    assert.equal(resLimitAll.statusCode, 200);
    assert.equal(resLimitAll.body.data.length, 25);
  } finally {
    Course.find = originalFind;
    memoryCache.flush();
  }
});
