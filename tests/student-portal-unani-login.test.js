process.env.JWT_SECRET = process.env.JWT_SECRET || 'student-portal-unani-login-test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'student-portal-unani-login-refresh-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const User = require('../models/User');
const Student = require('../models/Student');
const Course = require('../models/Course');
const { studentLogin } = require('../controllers/authController');

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const query = (value) => ({ lean: async () => value });

async function withLoginMocks(t, { user, student, courseForQuery = () => null }) {
  const originals = {
    userFindOne: User.findOne,
    studentFindOne: Student.findOne,
    courseFindOne: Course.findOne,
  };
  User.findOne = async () => user;
  Student.findOne = () => query(student);
  Course.findOne = (filter) => query(courseForQuery(filter));
  t.after(() => {
    User.findOne = originals.userFindOne;
    Student.findOne = originals.studentFindOne;
    Course.findOne = originals.courseFindOne;
  });
}

const makeUser = (overrides = {}) => ({
  _id: { toString: () => 'user-1' },
  email: 'student@example.test',
  name: 'Test Student',
  role: 'student',
  accountStatus: 'Approved',
  status: 'Active',
  isActive: true,
  matchPassword: async () => true,
  ...overrides,
});

const makeStudent = (overrides = {}) => ({
  _id: { toString: () => 'student-1' },
  userId: 'user-1',
  email: 'student@example.test',
  name: 'Test Student',
  role: 'student',
  accountStatus: 'Approved',
  status: 'Active',
  isActive: true,
  course: 'Homeopathy',
  preferredCourse: 'Homeopathy',
  courseId: 'CRS-HOMEOPATHY',
  courseIds: ['CRS-HOMEOPATHY'],
  ...overrides,
});

test('student login rejects a verified Unani student before issuing access or refresh tokens', async (t) => {
  await withLoginMocks(t, {
    user: makeUser(),
    student: makeStudent({ course: 'UNANI', preferredCourse: 'UNANI' }),
  });

  const response = makeResponse();
  await studentLogin({ body: { email: 'student@example.test', password: 'correct-password' } }, response);

  assert.equal(response.statusCode, 403);
  assert.equal(response.body.success, false);
  assert.equal(response.body.code, 'UNANI_STUDENT_PORTAL');
  assert.match(response.body.message, /Unani student/i);
  assert.equal(response.body.token, undefined);
  assert.equal(response.body.accessToken, undefined);
  assert.equal(response.body.refreshToken, undefined);
});

test('student login resolves opaque course IDs to Unani Course metadata', async (t) => {
  await withLoginMocks(t, {
    user: makeUser(),
    student: makeStudent({
      course: 'Assigned Program',
      preferredCourse: 'Assigned Program',
      courseId: 'CRS-UNANI-01',
      courseIds: ['CRS-UNANI-01'],
    }),
    courseForQuery: (filter) => filter.$or.some((condition) => condition.courseId === 'CRS-UNANI-01')
      ? { courseId: 'CRS-UNANI-01', courseTitle: 'Traditional Medicine', category: 'Unani' }
      : null,
  });

  const response = makeResponse();
  await studentLogin({ body: { email: 'student@example.test', password: 'correct-password' } }, response);
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.code, 'UNANI_STUDENT_PORTAL');
});

test('normal WCA student login continues through the existing login response', async (t) => {
  await withLoginMocks(t, {
    user: makeUser({ course: 'Homeopathy', preferredCourse: 'Homeopathy', courseId: 'CRS-HOMEOPATHY' }),
    student: makeStudent(),
    courseForQuery: () => ({ courseId: 'CRS-HOMEOPATHY', courseTitle: 'Homeopathy', category: 'Homeopathy' }),
  });

  const response = makeResponse();
  await studentLogin({ body: { email: 'student@example.test', password: 'correct-password' } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  assert.ok(response.body.token);
  assert.ok(response.body.refreshToken);
});
