const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Course = require('../models/Course');
const Counter = require('../models/Counter');
const s3Service = require('../services/s3Service');
const batchController = require('../controllers/batchController');
const courseController = require('../controllers/courseController');
const { safeDeleteUnreferencedS3Keys } = require('../utils/courseMediaRefHelper');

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
  assert.equal(cloneRes.body.data.mediaRefCount, 3);
  assert.equal(s3DeleteCalls, 0);

  const cloned = savedCourses.get(cloneRes.body.data.batchId);
  assert.equal(cloned.modules[0].accessState, 'unlocked');
  assert.equal(cloned.modules[1].accessState, 'locked');
  assert.equal(cloned.modules[0].lessons[0].videoS3Key, 'videos/shared-organon-1.mp4');
  assert.equal(cloned.modules[0].lessons[0].pdfNotes[0].s3Key, 'pdfs/shared-notes-1.pdf');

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
