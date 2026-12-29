const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Student = require('../models/Student');
const User = require('../models/User');
const Course = require('../models/Course');
const Subscription = require('../models/Subscription');
const adminStudentController = require('../controllers/adminStudentController');

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

function matchesFilter(doc, filter) {
  if (!filter || Object.keys(filter).length === 0) return true;
  if (filter.$and) return filter.$and.every((sub) => matchesFilter(doc, sub));
  if (filter.$or) return filter.$or.some((sub) => matchesFilter(doc, sub));

  for (const [key, cond] of Object.entries(filter)) {
    const val = doc[key];
    if (cond instanceof RegExp) {
      if (Array.isArray(val)) {
        if (!val.some((v) => cond.test(String(v)))) return false;
      } else if (!cond.test(String(val || ''))) {
        return false;
      }
    } else if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof mongoose.Types.ObjectId)) {
      if (cond.$nin) {
        if (cond.$nin.includes(val)) return false;
      }
      if (cond.$in) {
        const list = cond.$in.map(String);
        if (Array.isArray(val)) {
          if (!val.some((v) => list.includes(String(v)))) return false;
        } else if (!list.includes(String(val))) {
          return false;
        }
      }
    } else if (String(val) !== String(cond)) {
      return false;
    }
  }
  return true;
}

test('getPendingStudentQueries lists pending students, resolves courses/No Plan, supports search & pagination, and decrements on approval', async (t) => {
  const course1Id = new mongoose.Types.ObjectId();
  const course2Id = new mongoose.Types.ObjectId();
  const coursesStore = [
    { _id: course1Id, courseId: 'CRS-000010', courseTitle: 'AIAPGET Batch 2' },
    { _id: course2Id, courseId: 'CRS-000020', courseTitle: 'Organon Crash Course' },
  ];

  const s1Id = new mongoose.Types.ObjectId();
  const s2Id = new mongoose.Types.ObjectId();
  const s3Id = new mongoose.Types.ObjectId();
  const sApprovedId = new mongoose.Types.ObjectId();

  const studentsStore = [
    {
      _id: s1Id,
      name: 'Zoya Khan',
      email: 'zoya@example.com',
      phone: '9990001111',
      collegeName: 'NHMC Delhi',
      courseRef: course1Id,
      courseIds: [String(course1Id)],
      subscription: 'None',
      status: 'Pending',
      accountStatus: 'Pending',
      isApproved: false,
      password: 'hashed_secret_should_never_leak',
      createdAt: new Date('2026-12-29T10:00:00.000Z'),
    },
    {
      _id: s2Id,
      name: 'Rohan Mehta',
      email: 'rohan@example.com',
      phone: '8880002222',
      collegeName: 'CMP Mumbai',
      course: 'Legacy Batch 1',
      courseIds: [],
      subscription: 'Free',
      status: 'Pending',
      accountStatus: 'Pending',
      isApproved: false,
      createdAt: new Date('2026-12-28T10:00:00.000Z'),
    },
    {
      _id: s3Id,
      name: 'Aisha Patel',
      email: 'aisha@example.com',
      phone: '7770003333',
      collegeName: 'BHMC Pune',
      courseId: 'CRS-000020',
      subscription: 'None',
      status: 'Pending',
      accountStatus: 'Pending',
      isApproved: false,
      createdAt: new Date('2026-12-27T10:00:00.000Z'),
    },
    {
      _id: sApprovedId,
      name: 'Already Approved',
      email: 'approved@example.com',
      phone: '6660004444',
      accountStatus: 'Approved',
      status: 'Active',
      isApproved: true,
      createdAt: new Date('2026-12-26T10:00:00.000Z'),
    },
  ];

  const origStudentCount = Student.countDocuments;
  const origStudentFind = Student.find;
  const origStudentFindById = Student.findById;
  const origUserFindOne = User.findOne;
  const origUserFindByIdAndUpdate = User.findByIdAndUpdate;
  const origCourseFind = Course.find;
  const origSubFind = Subscription.find;

  t.after(() => {
    Student.countDocuments = origStudentCount;
    Student.find = origStudentFind;
    Student.findById = origStudentFindById;
    User.findOne = origUserFindOne;
    User.findByIdAndUpdate = origUserFindByIdAndUpdate;
    Course.find = origCourseFind;
    Subscription.find = origSubFind;
  });

  User.findOne = async () => null;
  User.findByIdAndUpdate = async () => null;

  Student.countDocuments = async (filter) => studentsStore.filter((s) => matchesFilter(s, filter)).length;
  Student.find = (filter) => {
    let list = studentsStore.filter((s) => matchesFilter(s, filter));
    const chain = {
      select: () => chain,
      sort: () => {
        list = [...list].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        return chain;
      },
      skip: (n) => {
        list = list.slice(n);
        return chain;
      },
      limit: (n) => {
        list = list.slice(0, n);
        return chain;
      },
      lean: async () => list,
    };
    return chain;
  };
  Student.findById = async (id) => {
    const doc = studentsStore.find((s) => String(s._id) === String(id));
    if (!doc) return null;
    doc.save = async function () { return this; };
    return doc;
  };

  Course.find = (filter) => ({
    select: () => ({
      lean: async () => coursesStore.filter((c) => matchesFilter(c, filter)),
    }),
  });
  Subscription.find = () => ({
    select: () => ({
      lean: async () => [{ studentId: s1Id, plan: 'Quarterly', status: 'Active' }],
    }),
  });

  // 1. Default listing: 3 pending newest-first, approved excluded, no password leaked
  const listRes = makeRes();
  await adminStudentController.getPendingStudentQueries({ query: {} }, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.pendingCount, 3);
  assert.equal(listRes.body.filteredTotal, 3);
  assert.equal(listRes.body.items.length, 3);
  assert.equal(listRes.body.items[0].name, 'Zoya Khan');
  assert.equal(listRes.body.items[0].planName, 'Quarterly');
  assert.equal(listRes.body.items[0].courses[0].name, 'AIAPGET Batch 2');
  assert.equal(listRes.body.items[0].password, undefined);
  assert.equal(listRes.body.items[1].planName, 'No Plan');
  assert.equal(listRes.body.items[1].courses[0].name, 'Legacy Batch 1');
  assert.equal(listRes.body.items[2].courses[0].name, 'Organon Crash Course');

  // 2. Search by course title keeps pendingCount=3 while filteredTotal=1
  const courseSearchRes = makeRes();
  await adminStudentController.getPendingStudentQueries({ query: { search: 'Organon' } }, courseSearchRes);
  assert.equal(courseSearchRes.statusCode, 200);
  assert.equal(courseSearchRes.body.pendingCount, 3);
  assert.equal(courseSearchRes.body.filteredTotal, 1);
  assert.equal(courseSearchRes.body.items[0].name, 'Aisha Patel');

  // 3. Search by phone
  const phoneSearchRes = makeRes();
  await adminStudentController.getPendingStudentQueries({ query: { search: '888000' } }, phoneSearchRes);
  assert.equal(phoneSearchRes.body.filteredTotal, 1);
  assert.equal(phoneSearchRes.body.items[0].name, 'Rohan Mehta');

  // 4. Pagination (page=2, limit=2 -> 1 item, totalPages=2)
  const pageRes = makeRes();
  await adminStudentController.getPendingStudentQueries({ query: { page: '2', limit: '2' } }, pageRes);
  assert.equal(pageRes.body.page, 2);
  assert.equal(pageRes.body.totalPages, 2);
  assert.equal(pageRes.body.items.length, 1);
  assert.equal(pageRes.body.items[0].name, 'Aisha Patel');

  // 5. Approve Zoya -> pendingCount decrements from 3 to 2
  const approveRes = makeRes();
  await adminStudentController.approveStudent(
    { params: { id: String(s1Id) }, body: { accountStatus: 'Approved' }, admin: { _id: new mongoose.Types.ObjectId() } },
    approveRes
  );
  assert.equal(approveRes.statusCode, 200);

  const afterApproveRes = makeRes();
  await adminStudentController.getPendingStudentQueries({ query: {} }, afterApproveRes);
  assert.equal(afterApproveRes.body.pendingCount, 2);
  assert.equal(afterApproveRes.body.items.some((i) => i.id === String(s1Id)), false);
});
