process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const Student = require('../models/Student');
const { requireAuth, optionalAuth, invalidateUserAuthCache } = require('../middleware/rbac');
const { studentLogin } = require('../controllers/authController');

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
  return res;
}

test('Removed/missing Student doc is rejected across requireAuth, optionalAuth, and studentLogin with ACCOUNT_REMOVED', async (t) => {
  const origUserFindById = User.findById;
  const origUserFindOne = User.findOne;
  const origStudentFindOne = Student.findOne;
  const origStudentFindById = Student.findById;

  let currentUser = {
    _id: { toString: () => 'u-1' },
    email: 'stu@test.com',
    name: 'Student One',
    role: 'student',
    isActive: true,
    isDeleted: false,
    accountStatus: 'Approved',
    status: 'Active',
    matchPassword: async () => true,
  };
  let currentStudent = {
    _id: { toString: () => 's-1' },
    userId: 'u-1',
    email: 'stu@test.com',
    name: 'Student One',
    accountStatus: 'Approved',
    status: 'Active',
    isActive: true,
    isDeleted: false,
  };

  User.findById = () => ({ select: () => ({ lean: async () => currentUser }) });
  User.findOne = async () => currentUser;
  Student.findOne = () => {
    const q = {
      select: () => ({ lean: async () => currentStudent }),
      lean: async () => currentStudent,
    };
    return q;
  };
  Student.findById = () => ({ select: () => ({ lean: async () => currentStudent }) });

  t.after(() => {
    User.findById = origUserFindById;
    User.findOne = origUserFindOne;
    Student.findOne = origStudentFindOne;
    Student.findById = origStudentFindById;
    invalidateUserAuthCache(['u-1', 's-1']);
  });

  const token = jwt.sign({ userId: 'u-1', role: 'student' }, process.env.JWT_SECRET);

  // 1. Active student passes requireAuth
  invalidateUserAuthCache(['u-1']);
  let nextCalled = false;
  const resOk = makeRes();
  await requireAuth({ headers: { authorization: `Bearer ${token}` } }, resOk, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);

  // 2. Simulate admin deleting Student doc (and invalidating cache) while User doc somehow remains
  currentStudent = null;
  invalidateUserAuthCache(['u-1', 's-1']);

  nextCalled = false;
  const resRemoved = makeRes();
  await requireAuth({ headers: { authorization: `Bearer ${token}` } }, resRemoved, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(resRemoved.statusCode, 401);
  assert.equal(resRemoved.body.code, 'ACCOUNT_REMOVED');

  // 3. optionalAuth rejects removed student's Bearer token with ACCOUNT_REMOVED
  let optNext = false;
  const resOpt = makeRes();
  await optionalAuth({ headers: { authorization: `Bearer ${token}` } }, resOpt, () => {
    optNext = true;
  });
  assert.equal(optNext, false);
  assert.equal(resOpt.statusCode, 401);
  assert.equal(resOpt.body.code, 'ACCOUNT_REMOVED');

  // 4. optionalAuth without Authorization header still allows public catalog access
  let publicNext = false;
  await optionalAuth({ headers: {} }, makeRes(), () => {
    publicNext = true;
  });
  assert.equal(publicNext, true);

  // 5. studentLogin rejects removed student
  const loginRes = makeRes();
  await studentLogin({ body: { email: 'stu@test.com', password: 'secret' } }, loginRes);
  assert.equal(loginRes.statusCode, 401);
  assert.equal(loginRes.body.code, 'ACCOUNT_REMOVED');

  // 6. Deactivated / suspended student is rejected with 403 ACCOUNT_REMOVED
  currentStudent = {
    _id: { toString: () => 's-1' },
    userId: 'u-1',
    email: 'stu@test.com',
    accountStatus: 'Suspended',
    status: 'Inactive',
    isActive: false,
    isDeleted: false,
  };
  invalidateUserAuthCache(['u-1', 's-1']);
  const resSusp = makeRes();
  let suspNext = false;
  await requireAuth({ headers: { authorization: `Bearer ${token}` } }, resSusp, () => {
    suspNext = true;
  });
  assert.equal(suspNext, false);
  assert.equal(resSusp.statusCode, 403);
  assert.equal(resSusp.body.code, 'ACCOUNT_REMOVED');
});
