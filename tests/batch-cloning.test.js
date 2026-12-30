const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Course = require('../models/Course');
const Counter = require('../models/Counter');
const Student = require('../models/Student');
const User = require('../models/User');
const LessonProgress = require('../models/LessonProgress');
const ContentItemProgress = require('../models/ContentItemProgress');
const CourseProgress = require('../models/CourseProgress');
const s3Service = require('../services/s3Service');
const batchController = require('../controllers/batchController');
const courseController = require('../controllers/courseController');
const adminStudentController = require('../controllers/adminStudentController');
const studentCurriculumController = require('../controllers/studentCurriculumController');
const { safeDeleteUnreferencedS3Keys } = require('../utils/courseMediaRefHelper');
const { safeDeleteUnreferencedCloudinaryUrls } = require('../utils/courseMediaRefHelper');

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

function buildSourceCourse(sourceId) {
  const m1Id = new mongoose.Types.ObjectId();
  const m2Id = new mongoose.Types.ObjectId();
  const l1Id = new mongoose.Types.ObjectId();
  const l2Id = new mongoose.Types.ObjectId();
  return new Course({
    _id: sourceId,
    courseId: 'CRS-000101',
    courseTitle: 'AIAPGET Foundation',
    shortDescription: 'Core syllabus',
    duration: '6 Months',
    instructor: 'Dr. Hahnemann',
    price: 4999,
    status: 'Published',
    isDraft: false,
    modules: [
      {
        _id: m1Id,
        moduleName: 'Module 1: Organon',
        accessState: 'unlocked',
        lessons: [
          {
            _id: l1Id,
            lessonTitle: 'Aphorism 1-10',
            lessonType: 'Recorded Video',
            videoS3Key: 'videos/shared-organon-1.mp4',
            s3Key: 'videos/shared-organon-1.mp4',
            videoParts: [{ title: 'Part 1', s3Key: 'videos/shared-organon-1.mp4', storageProvider: 's3' }],
            pdfNotes: [{ title: 'Notes 1', s3Key: 'pdfs/shared-notes-1.pdf', storageProvider: 's3' }],
          },
        ],
      },
      {
        _id: m2Id,
        moduleName: 'Module 2: Materia Medica',
        accessState: 'unlocked',
        lessons: [
          {
            _id: l2Id,
            lessonTitle: 'Polychrests',
            lessonType: 'Recorded Video',
            videoS3Key: 'videos/shared-mm-2.mp4',
            s3Key: 'videos/shared-mm-2.mp4',
            videoParts: [{ title: 'Part 1', s3Key: 'videos/shared-mm-2.mp4', storageProvider: 's3' }],
          },
        ],
      },
    ],
  });
}

test('batch-template, clone (zero S3 copy, saveAsDraft, unlock_m1_only, scheduled_drip IST), and publish toggle', async (t) => {
  const sourceId = new mongoose.Types.ObjectId();
  const sourceCourse = buildSourceCourse(sourceId);
  const savedCourses = new Map([[String(sourceId), sourceCourse]]);
  let seq = 102;

  const origFindById = Course.findById;
  const origFindOne = Course.findOne;
  const origCounterUpdate = Counter.findByIdAndUpdate;
  const origSave = Course.prototype.save;
  const origS3Delete = s3Service.deleteFile;
  let s3DeleteCalls = 0;

  t.after(() => {
    Course.findById = origFindById;
    Course.findOne = origFindOne;
    Counter.findByIdAndUpdate = origCounterUpdate;
    Course.prototype.save = origSave;
    s3Service.deleteFile = origS3Delete;
  });

  s3Service.deleteFile = async () => { s3DeleteCalls += 1; };
  Counter.findByIdAndUpdate = async () => ({ _id: 'courseId', seq: seq++ });
  Course.findById = async (id) => savedCourses.get(String(id)) || null;
  Course.findOne = async (q) => {
    if (q?.courseId) {
      for (const c of savedCourses.values()) {
        if (c.courseId === q.courseId) return c;
      }
    }
    return null;
  };
  Course.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    if (!this.courseId) this.courseId = `CRS-${String(seq++).padStart(6, '0')}`;
    if (this.isDraft === true) this.status = 'Draft';
    else if (this.status === 'Published') this.isDraft = false;
    savedCourses.set(String(this._id), this);
    return this;
  };

  // 1. Prefill template
  const tplRes = makeRes();
  await batchController.getBatchTemplate({ params: { sourceCourseId: String(sourceId) } }, tplRes);
  assert.equal(tplRes.statusCode, 200);
  assert.equal(tplRes.body.data.moduleCount, 2);
  assert.equal(tplRes.body.data.lessonCount, 2);
  assert.equal(tplRes.body.data.modules[0].lessons[0].mediaRefBadge, 'Reused media');

  // 2. Reject invalid price < 0 or scheduled without unlockAt
  const badPriceRes = makeRes();
  await batchController.cloneCourseAsBatch(
    { params: { sourceCourseId: String(sourceId) }, body: { courseTitle: 'Bad', price: -5 } },
    badPriceRes
  );
  assert.equal(badPriceRes.statusCode, 400);

  const badSchedRes = makeRes();
  await batchController.cloneCourseAsBatch(
    {
      params: { sourceCourseId: String(sourceId) },
      body: {
        courseTitle: 'Bad Sched',
        modules: [{ moduleId: String(sourceCourse.modules[0]._id), accessState: 'scheduled' }],
      },
    },
    badSchedRes
  );
  assert.equal(badSchedRes.statusCode, 400);

  // 3. Clone with saveAsDraft: true + unlock_m1_only
  const cloneRes = makeRes();
  await batchController.cloneCourseAsBatch(
    {
      params: { sourceCourseId: String(sourceId) },
      body: {
        courseTitle: 'AIAPGET — Batch 2',
        batchTag: 'Batch 2 · Jan 2027',
        price: 5999,
        duration: '6 Months',
        saveAsDraft: true,
        bulkAccessMode: 'unlock_m1_only',
      },
    },
    cloneRes
  );
  assert.equal(cloneRes.statusCode, 201);
  assert.equal(cloneRes.body.data.isDraft, true);
  assert.equal(cloneRes.body.data.status, 'Draft');
  assert.equal(cloneRes.body.data.batchStartDate, null);
  assert.equal(cloneRes.body.data.batchEndDate, null);
  assert.equal(cloneRes.body.data.mediaRefCount, 3);
  assert.equal(s3DeleteCalls, 0);

  const cloned = savedCourses.get(cloneRes.body.data.batchId);
  assert.equal(cloned.modules[0].accessState, 'unlocked');
  assert.equal(cloned.modules[1].accessState, 'locked');
  assert.equal(cloned.modules[0].lessons[0].videoS3Key, 'videos/shared-organon-1.mp4');
  assert.equal(cloned.modules[0].lessons[0].pdfNotes[0].s3Key, 'pdfs/shared-notes-1.pdf');

  // Dates are accepted and persisted on a fresh draft course by default.
  const datedCloneRes = makeRes();
  await batchController.cloneCourseAsBatch(
    {
      params: { sourceCourseId: String(sourceId) },
      body: {
        courseTitle: 'AIAPGET — Batch 3',
        batchTag: 'Batch 3',
        batchStartDate: '2027-01-01',
        batchEndDate: '2027-06-30',
      },
    },
    datedCloneRes
  );
  assert.equal(datedCloneRes.statusCode, 201);
  assert.equal(datedCloneRes.body.data.status, 'Draft');
  const datedClone = savedCourses.get(datedCloneRes.body.data.courseId);
  assert.equal(datedClone.batchTag, 'Batch 3');
  assert.equal(datedClone.batchStartDate.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(datedClone.batchEndDate.toISOString(), '2027-06-30T00:00:00.000Z');

  const badDatesRes = makeRes();
  await batchController.cloneCourseAsBatch(
    {
      params: { sourceCourseId: String(sourceId) },
      body: { courseTitle: 'Bad dates', batchTag: 'Batch X', batchStartDate: '2027-07-01', batchEndDate: '2027-06-01' },
    },
    badDatesRes
  );
  assert.equal(badDatesRes.statusCode, 400);

  // 4. Publish draft batch
  const pubRes = makeRes();
  await batchController.publishCourseBatch(
    { params: { courseId: String(cloned._id) }, body: { publish: true } },
    pubRes
  );
  assert.equal(pubRes.statusCode, 200);
  assert.equal(pubRes.body.data.isDraft, false);
  assert.equal(pubRes.body.data.status, 'Published');

  // 5. Update module 2 to scheduled in IST
  const m2Id = String(cloned.modules[1]._id);
  const modRes = makeRes();
  await batchController.updateModuleAccess(
    {
      params: { courseId: String(cloned._id), moduleId: m2Id },
      body: { accessState: 'scheduled', unlockAt: '2027-01-15T09:00:00' },
    },
    modRes
  );
  assert.equal(modRes.statusCode, 200);
  assert.equal(modRes.body.data.accessState, 'scheduled');
  assert.equal(modRes.body.data.unlockAt, '2027-01-15T09:00:00.000+05:30');
});

test('shared course media references prevent S3 and Cloudinary deletion', async (t) => {
  const originalFind = Course.find;
  const originalDeleteFile = s3Service.deleteFile;
  let s3Deletes = 0;
  Course.find = () => ({
    select: () => ({
      lean: async () => [{
        thumbnail: '',
        bannerUrl: '',
        courseBanner: '',
        thumbnailMedia: null,
        modules: [{ lessons: [{
          videoUrl: 'https://res.cloudinary.com/demo/video/upload/v123/videos/shared.mp4',
          videoS3Key: 'videos/shared.mp4',
          s3Key: 'videos/shared.mp4',
        }] }],
      }],
    }),
  });
  s3Service.deleteFile = async () => { s3Deletes += 1; };
  t.after(() => {
    Course.find = originalFind;
    s3Service.deleteFile = originalDeleteFile;
  });

  const s3Result = await safeDeleteUnreferencedS3Keys(['videos/shared.mp4']);
  const cloudinaryResult = await safeDeleteUnreferencedCloudinaryUrls([
    'https://res.cloudinary.com/demo/video/upload/v999/videos/shared.mp4',
  ]);
  assert.equal(s3Result.skipped.length, 1);
  assert.equal(cloudinaryResult.skipped.length, 1);
  assert.equal(s3Deletes, 0);
});

test('clone -> publish -> assign one or multiple students -> student course list', async (t) => {
  const sourceId = new mongoose.Types.ObjectId();
  const source = new Course({
    _id: sourceId,
    courseId: 'CRS-000699',
    courseTitle: 'Foundation',
    instructor: 'Dr. Test',
    price: 1000,
    status: 'Published',
    isDraft: false,
    modules: [],
  });
  const savedCourses = new Map([[String(sourceId), source]]);
  const students = new Map();
  const users = new Map();
  let nextCourseNumber = 700;

  const originals = {
    findById: Course.findById,
    findOne: Course.findOne,
    find: Course.find,
    findOneAndUpdate: Course.findOneAndUpdate,
    save: Course.prototype.save,
    counter: Counter.findByIdAndUpdate,
    studentFindById: Student.findById,
    studentFindByIdAndUpdate: Student.findByIdAndUpdate,
    userFindByIdAndUpdate: User.findByIdAndUpdate,
    contentFind: ContentItemProgress.find,
    courseProgressFindOne: CourseProgress.findOne,
  };
  t.after(() => {
    Course.findById = originals.findById;
    Course.findOne = originals.findOne;
    Course.find = originals.find;
    Course.findOneAndUpdate = originals.findOneAndUpdate;
    Course.prototype.save = originals.save;
    Counter.findByIdAndUpdate = originals.counter;
    Student.findById = originals.studentFindById;
    Student.findByIdAndUpdate = originals.studentFindByIdAndUpdate;
    User.findByIdAndUpdate = originals.userFindByIdAndUpdate;
    ContentItemProgress.find = originals.contentFind;
    CourseProgress.findOne = originals.courseProgressFindOne;
  });

  Counter.findByIdAndUpdate = async () => ({ _id: 'courseId', seq: nextCourseNumber++ });
  Course.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    if (!this.courseId) this.courseId = `CRS-${String(nextCourseNumber++).padStart(6, '0')}`;
    savedCourses.set(String(this._id), this);
    return this;
  };
  Course.findById = async (id) => savedCourses.get(String(id)) || null;
  Course.findOne = (filter) => {
    if (filter?.$or) {
      const values = filter.$or.flatMap((condition) => [condition.courseId, condition.courseTitle, condition._id]).flat();
      const match = [...savedCourses.values()].find((course) =>
        values.some((value) => String(value?._id || value) === String(course._id) || String(value) === String(course.courseId) || String(value) === course.courseTitle)
      );
      return { select: () => ({ lean: async () => match || null }) };
    }
    const id = filter?._id ? String(filter._id) : '';
    return Promise.resolve([...savedCourses.values()].find((course) => String(course._id) === id) || null);
  };
  Course.find = (filter) => {
    if (filter?.$or) {
      const requested = filter.$or.flatMap((condition) => [condition.courseId?.$in, condition.courseTitle?.$in, condition._id?.$in]).flat().filter(Boolean).map(String);
      const matches = [...savedCourses.values()].filter((course) => requested.includes(String(course._id)) || requested.includes(String(course.courseId)) || requested.includes(String(course.courseTitle)));
      return { select: () => ({ lean: async () => matches }) };
    }
    if (filter?.$and) {
      const requested = filter.$and[0]?.$or?.flatMap((condition) => [condition.courseId?.$in, condition._id?.$in, condition.courseTitle]).flat().filter(Boolean).map(String) || [];
      const matches = [...savedCourses.values()].filter((course) =>
        requested.includes(String(course._id)) || requested.includes(String(course.courseId)) || requested.includes(String(course.courseTitle))
      ).filter((course) => /^published$/i.test(course.status) && course.isDraft !== true);
      return Promise.resolve(matches);
    }
    return Promise.resolve([]);
  };
  Course.findOneAndUpdate = async (filter, update) => {
    const course = savedCourses.get(String(filter._id));
    if (!course) return null;
    course.set(update);
    return course;
  };
  Student.findById = async (id) => students.get(String(id)) || null;
  Student.findByIdAndUpdate = async (id, update) => {
    const student = students.get(String(id));
    if (student) student.set(update.$set);
    return student || null;
  };
  User.findByIdAndUpdate = async (id, update) => {
    const user = users.get(String(id));
    if (user) user.set(update.$set);
    return user || null;
  };
  ContentItemProgress.find = () => ({ lean: async () => [] });
  CourseProgress.findOne = () => ({ lean: async () => null });

  const cloneRes = makeRes();
  await batchController.cloneCourseAsBatch(
    { params: { sourceCourseId: String(sourceId) }, body: { courseTitle: 'Foundation Batch Copy', batchTag: 'Batch 2' } },
    cloneRes
  );
  assert.equal(cloneRes.statusCode, 201);
  const clone = savedCourses.get(cloneRes.body.data.courseId);
  assert.equal(clone.status, 'Draft');
  assert.equal(clone.isDraft, true);

  // The admin editor's publication flag is accepted and synchronized with the persisted fields.
  const publishRes = makeRes();
  await courseController.updateCourse(
    { params: { id: String(clone._id) }, body: { status: 'Published', isDraft: true }, user: { role: 'admin' } },
    publishRes
  );
  assert.equal(publishRes.statusCode, 200);
  assert.equal(clone.status, 'Published');
  assert.equal(clone.isDraft, false);
  assert.equal(clone.isPublished, undefined);

  const publishAliasRes = makeRes();
  await courseController.updateCourse(
    { params: { id: String(clone._id) }, body: { isPublished: true, isDraft: true }, user: { role: 'admin' } },
    publishAliasRes
  );
  assert.equal(publishAliasRes.statusCode, 200);
  assert.equal(clone.status, 'Published');
  assert.equal(clone.isDraft, false);

  const makeStudent = () => {
    const student = new Student({ _id: new mongoose.Types.ObjectId(), userId: new mongoose.Types.ObjectId(), email: 'student@example.test' });
    students.set(String(student._id), student);
    users.set(String(student.userId), new User({ _id: student.userId, email: student.email, role: 'student' }));
    return student;
  };
  const singleAssignedStudent = makeStudent();
  const multipleAssignedStudent = makeStudent();
  for (const [student, requestBody] of [
    [singleAssignedStudent, { courseId: clone.courseId }],
    [multipleAssignedStudent, { courseIds: [clone.courseId] }],
  ]) {
    const assignmentRes = makeRes();
    await adminStudentController.updateAdminStudent(
      { params: { id: String(student._id) }, body: requestBody, user: { role: 'admin' } },
      assignmentRes
    );
    assert.equal(assignmentRes.statusCode, 200);
    const user = users.get(String(student.userId));
    assert.equal(String(user.courseRef), String(clone._id));
    assert.equal(user.courseId, clone.courseId);
    assert.deepEqual(user.courseIds, [clone.courseId]);
  }
  assert.equal(clone.enrolledStudents.length, 0);

  for (const student of [singleAssignedStudent, multipleAssignedStudent]) {
    const listRes = makeRes();
    await studentCurriculumController.getMyCourses(
      { user: { id: String(student.userId), studentId: String(student._id), role: 'student', email: student.email } },
      listRes
    );
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.count, 1);
    assert.equal(listRes.body.data[0].courseId, clone.courseId);
  }
});

test('IST drip evaluation unlocks scheduled modules at/after unlockAt and blocks before unlockAt', () => {
  const unlockAt = batchController.parseIstUnlockAt('2027-01-15T09:00:00');
  assert.equal(unlockAt.toISOString(), '2027-01-15T03:30:00.000Z');

  const before = new Date('2027-01-15T03:29:59.000Z');
  const at = new Date('2027-01-15T03:30:00.000Z');

  assert.equal(batchController.resolveEffectiveModuleAccess({ accessState: 'locked' }, at).isLocked, true);
  assert.equal(batchController.resolveEffectiveModuleAccess({ accessState: 'scheduled', unlockAt }, before).isLocked, true);
  assert.equal(batchController.resolveEffectiveModuleAccess({ accessState: 'scheduled', unlockAt }, at).isLocked, false);
});

test('getCourses hides isDraft:true batches from non-staff students', async (t) => {
  const origFind = Course.find;
  const origCount = Course.countDocuments;
  let capturedFilter = null;

  t.after(() => {
    Course.find = origFind;
    Course.countDocuments = origCount;
  });

  Course.countDocuments = async () => 0;
  Course.find = (filter) => {
    capturedFilter = filter;
    return {
      sort: function () { return this; },
      skip: function () { return this; },
      limit: function () { return this; },
      select: function () { return this; },
      lean: async () => [],
      then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
    };
  };

  const res = makeRes();
  await courseController.getCourses({ query: {}, user: { role: 'student' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(capturedFilter.isDraft, { $ne: true });
});

test('Safe media deletion skips S3 keys still referenced by another batch and deletes once unreferenced', async (t) => {
  const c1 = buildSourceCourse(new mongoose.Types.ObjectId());
  const c2 = buildSourceCourse(new mongoose.Types.ObjectId());
  let remainingCourses = [c1, c2];
  const deletedKeys = [];

  const origFind = Course.find;
  const origS3Delete = s3Service.deleteFile;

  t.after(() => {
    Course.find = origFind;
    s3Service.deleteFile = origS3Delete;
  });

  Course.find = (filter) => ({
    select: () => ({
      lean: async () => {
        const exclude = filter?._id?.$ne ? String(filter._id.$ne) : null;
        return remainingCourses.filter((c) => String(c._id) !== exclude);
      },
    }),
  });
  s3Service.deleteFile = async (key) => { deletedKeys.push(key); };

  // Deleting c1 while c2 still references the shared S3 keys -> 0 deleted
  const firstPass = await safeDeleteUnreferencedS3Keys(
    ['videos/shared-organon-1.mp4', 'pdfs/shared-notes-1.pdf'],
    { excludeCourseId: c1._id }
  );
  assert.equal(firstPass.deleted.length, 0);
  assert.equal(firstPass.skipped.length, 2);
  assert.equal(deletedKeys.length, 0);

  // Now c1 is gone and we delete c2 -> both keys are unreferenced -> deleted
  remainingCourses = [c2];
  const secondPass = await safeDeleteUnreferencedS3Keys(
    ['videos/shared-organon-1.mp4', 'pdfs/shared-notes-1.pdf'],
    { excludeCourseId: c2._id }
  );
  assert.equal(secondPass.deleted.length, 2);
  assert.deepEqual(deletedKeys, ['videos/shared-organon-1.mp4', 'pdfs/shared-notes-1.pdf']);
});

test('getMyCourseContent enforces unlocked, locked, future scheduled, and past scheduled modules without ReferenceError', async (t) => {
  const courseId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const futureUnlock = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const pastUnlock = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const courseDoc = new Course({
    _id: courseId,
    courseId: 'CRS-000555',
    courseTitle: 'Drip Test Batch',
    instructor: 'Dr. Kent',
    price: 1999,
    status: 'Published',
    isDraft: false,
    modules: [
      {
        _id: new mongoose.Types.ObjectId(),
        moduleName: 'M1 Unlocked',
        accessState: 'unlocked',
        lessons: [{
          _id: new mongoose.Types.ObjectId(),
          lessonTitle: 'L1',
          lessonType: 'Recorded Video',
          videoUrl: 'https://cdn.example.com/v1.mp4',
          videoParts: [{ title: 'V1', url: 'https://cdn.example.com/v1.mp4' }],
        }],
      },
      {
        _id: new mongoose.Types.ObjectId(),
        moduleName: 'M2 Locked',
        accessState: 'locked',
        lessons: [{
          _id: new mongoose.Types.ObjectId(),
          lessonTitle: 'L2',
          lessonType: 'Recorded Video',
          videoUrl: 'https://cdn.example.com/v2.mp4',
          videoParts: [{ title: 'V2', url: 'https://cdn.example.com/v2.mp4' }],
          pdfNotes: [{ title: 'P2', url: 'https://cdn.example.com/p2.pdf' }],
        }],
      },
      {
        _id: new mongoose.Types.ObjectId(),
        moduleName: 'M3 Scheduled Future',
        accessState: 'scheduled',
        unlockAt: futureUnlock,
        lessons: [{
          _id: new mongoose.Types.ObjectId(),
          lessonTitle: 'L3',
          lessonType: 'Recorded Video',
          videoUrl: 'https://cdn.example.com/v3.mp4',
          videoParts: [{ title: 'V3', url: 'https://cdn.example.com/v3.mp4' }],
        }],
      },
      {
        _id: new mongoose.Types.ObjectId(),
        moduleName: 'M4 Scheduled Past',
        accessState: 'scheduled',
        unlockAt: pastUnlock,
        lessons: [{
          _id: new mongoose.Types.ObjectId(),
          lessonTitle: 'L4',
          lessonType: 'Recorded Video',
          videoUrl: 'https://cdn.example.com/v4.mp4',
          videoParts: [{ title: 'V4', url: 'https://cdn.example.com/v4.mp4' }],
        }],
      },
    ],
  });

  const origCourseFindById = Course.findById;
  const origCourseFindOne = Course.findOne;
  const origStudentFindById = Student.findById;
  const origLpFind = LessonProgress.find;
  const origCipFind = ContentItemProgress.find;
  const origCpFindOne = CourseProgress.findOne;
  const origCpFindOneAndUpdate = CourseProgress.findOneAndUpdate;
  const origCpCreate = CourseProgress.create;

  t.after(() => {
    Course.findById = origCourseFindById;
    Course.findOne = origCourseFindOne;
    Student.findById = origStudentFindById;
    LessonProgress.find = origLpFind;
    ContentItemProgress.find = origCipFind;
    CourseProgress.findOne = origCpFindOne;
    CourseProgress.findOneAndUpdate = origCpFindOneAndUpdate;
    CourseProgress.create = origCpCreate;
  });

  Course.findById = async () => courseDoc;
  Course.findOne = () => ({
    select: () => ({ lean: async () => ({ _id: courseId, courseId: 'CRS-000555', courseTitle: 'Drip Test Batch' }) }),
    lean: async () => ({ _id: courseId, courseId: 'CRS-000555', courseTitle: 'Drip Test Batch' }),
    then: (resolve, reject) => Promise.resolve({ _id: courseId, courseId: 'CRS-000555', courseTitle: 'Drip Test Batch' }).then(resolve, reject),
  });
  Student.findById = () => ({
    lean: async () => ({
      _id: studentId,
      name: 'Student One',
      status: 'Active',
      isApproved: true,
      subscriptionStatus: 'Active',
      courseRef: courseId,
      courseIds: [String(courseId)],
    }),
    then: (resolve, reject) => Promise.resolve({
      _id: studentId,
      name: 'Student One',
      status: 'Active',
      isApproved: true,
      subscriptionStatus: 'Active',
      courseRef: courseId,
      courseIds: [String(courseId)],
    }).then(resolve, reject),
  });
  LessonProgress.find = async () => [];
  ContentItemProgress.find = () => ({ lean: async () => [] });
  CourseProgress.findOne = () => ({ lean: async () => null });
  CourseProgress.findOneAndUpdate = async () => ({});
  CourseProgress.create = async (doc) => doc;

  const res = makeRes();
  await studentCurriculumController.getMyCourseContent(
    {
      params: { courseId: String(courseId) },
      user: { id: String(studentId), studentId: String(studentId), role: 'student', courseRef: String(courseId) },
    },
    res
  );

  assert.equal(res.statusCode, 200);
  const mods = res.body.data.course.modules;
  assert.equal(mods.length, 4);

  // M1 unlocked
  assert.equal(mods[0].isLocked, false);
  assert.equal(mods[0].accessState, 'unlocked');
  assert.equal(mods[0].lessons[0].videoParts.length, 1);

  // M2 locked -> redacted
  assert.equal(mods[1].isLocked, true);
  assert.equal(mods[1].accessState, 'locked');
  assert.equal(mods[1].lessons[0].videoUrl, '');
  assert.equal(mods[1].lessons[0].videoParts.length, 0);
  assert.equal(mods[1].lessons[0].pdfNotes.length, 0);

  // M3 future scheduled -> redacted
  assert.equal(mods[2].isLocked, true);
  assert.equal(mods[2].accessState, 'scheduled');
  assert.equal(mods[2].lessons[0].videoParts.length, 0);

  // M4 past scheduled -> unlocked
  assert.equal(mods[3].isLocked, false);
  assert.equal(mods[3].accessState, 'unlocked');
  assert.equal(mods[3].lessons[0].videoParts.length, 1);
});

test('Lesson-wise access: updateLessonAccess persists state, cloning preserves it, and /learn redacts locked/scheduled lessons', async (t) => {
  const courseId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const courseDoc = buildSourceCourse(courseId);
  const savedCourses = new Map([[String(courseId), courseDoc]]);
  let seq = 600;

  const origFindById = Course.findById;
  const origFindOne = Course.findOne;
  const origSave = Course.prototype.save;
  const origCounter = Counter.findByIdAndUpdate;
  const origStudentFindById = Student.findById;
  const origLpFind = LessonProgress.find;
  const origCipFind = ContentItemProgress.find;
  const origCpFindOne = CourseProgress.findOne;
  const origCpFindOneAndUpdate = CourseProgress.findOneAndUpdate;
  const origCpCreate = CourseProgress.create;

  t.after(() => {
    Course.findById = origFindById;
    Course.findOne = origFindOne;
    Course.prototype.save = origSave;
    Counter.findByIdAndUpdate = origCounter;
    Student.findById = origStudentFindById;
    LessonProgress.find = origLpFind;
    ContentItemProgress.find = origCipFind;
    CourseProgress.findOne = origCpFindOne;
    CourseProgress.findOneAndUpdate = origCpFindOneAndUpdate;
    CourseProgress.create = origCpCreate;
  });

  Counter.findByIdAndUpdate = async () => ({ _id: 'courseId', seq: seq++ });
  Course.findById = async (id) => savedCourses.get(String(id)) || null;
  Course.findOne = () => ({
    select: () => ({ lean: async () => ({ _id: courseId, courseId: 'CRS-000101', courseTitle: 'AIAPGET Foundation' }) }),
    lean: async () => ({ _id: courseId, courseId: 'CRS-000101', courseTitle: 'AIAPGET Foundation' }),
    then: (resolve, reject) => Promise.resolve(null).then(resolve, reject),
  });
  Course.prototype.save = async function () {
    if (!this._id) this._id = new mongoose.Types.ObjectId();
    savedCourses.set(String(this._id), this);
    return this;
  };
  Student.findById = () => ({
    lean: async () => ({
      _id: studentId,
      name: 'Student',
      status: 'Active',
      isApproved: true,
      subscriptionStatus: 'Active',
      courseRef: courseId,
      courseIds: [String(courseId)],
    }),
    then: (resolve, reject) => Promise.resolve({
      _id: studentId,
      name: 'Student',
      status: 'Active',
      isApproved: true,
      subscriptionStatus: 'Active',
      courseRef: courseId,
      courseIds: [String(courseId)],
    }).then(resolve, reject),
  });
  LessonProgress.find = async () => [];
  ContentItemProgress.find = () => ({ lean: async () => [] });
  CourseProgress.findOne = () => ({ lean: async () => null });
  CourseProgress.findOneAndUpdate = async () => ({});
  CourseProgress.create = async (doc) => doc;

  const m1Id = String(courseDoc.modules[0]._id);
  const l1Id = String(courseDoc.modules[0].lessons[0]._id);
  const m2Id = String(courseDoc.modules[1]._id);
  const l2Id = String(courseDoc.modules[1].lessons[0]._id);

  // 1. Lock Lesson 1 inside unlocked Module 1
  const lockRes = makeRes();
  await batchController.updateLessonAccess(
    {
      params: { courseId: String(courseId), moduleId: m1Id, lessonId: l1Id },
      body: { accessState: 'locked' },
    },
    lockRes
  );
  assert.equal(lockRes.statusCode, 200);
  assert.equal(lockRes.body.data.accessState, 'locked');
  assert.equal(lockRes.body.data.isLocked, true);
  assert.equal(courseDoc.modules[0].lessons[0].isLocked, true);

  // 2. Schedule Lesson 2 in IST inside unlocked Module 2
  const schedRes = makeRes();
  await batchController.updateLessonAccess(
    {
      params: { courseId: String(courseId), moduleId: m2Id, lessonId: l2Id },
      body: { accessState: 'scheduled', unlockAt: '2028-01-15T09:00:00' },
    },
    schedRes
  );
  assert.equal(schedRes.statusCode, 200);
  assert.equal(schedRes.body.data.accessState, 'scheduled');
  assert.equal(schedRes.body.data.isLocked, true);

  // 3. Clone course -> preserves lesson lock/access states & S3 keys
  const cloneRes = makeRes();
  await batchController.cloneCourseAsBatch(
    {
      params: { sourceCourseId: String(courseId) },
      body: { courseTitle: 'Cloned Lesson Locks', bulkAccessMode: 'all_unlocked' },
    },
    cloneRes
  );
  assert.equal(cloneRes.statusCode, 201);
  const cloned = savedCourses.get(cloneRes.body.data.batchId);
  assert.equal(cloned.modules[0].lessons[0].accessState, 'locked');
  assert.equal(cloned.modules[0].lessons[0].isLocked, true);
  assert.equal(cloned.modules[0].lessons[0].videoS3Key, 'videos/shared-organon-1.mp4');
  assert.equal(cloned.modules[1].lessons[0].accessState, 'scheduled');

  // 4. Student /learn redacts locked Lesson 1 & future-scheduled Lesson 2 even though Modules 1 & 2 are unlocked
  const learnRes = makeRes();
  await studentCurriculumController.getMyCourseContent(
    {
      params: { courseId: String(courseId) },
      user: { id: String(studentId), studentId: String(studentId), role: 'student', courseRef: String(courseId) },
    },
    learnRes
  );
  assert.equal(learnRes.statusCode, 200);
  const mods = learnRes.body.data.course.modules;
  assert.equal(mods[0].isLocked, false);
  assert.equal(mods[0].lessons[0].isLocked, true);
  assert.equal(mods[0].lessons[0].accessState, 'locked');
  assert.equal(mods[0].lessons[0].videoParts.length, 0);
  assert.equal(mods[0].lessons[0].pdfNotes.length, 0);
  assert.equal(mods[1].isLocked, false);
  assert.equal(mods[1].lessons[0].isLocked, true);
  assert.equal(mods[1].lessons[0].accessState, 'scheduled');
  assert.equal(mods[1].lessons[0].videoParts.length, 0);
});
