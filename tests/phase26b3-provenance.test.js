const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Exam = require('../models/Exam');
const ExtractionSession = require('../models/ExtractionSession');
const examController = require('../controllers/examController');
const adminController = require('../src/admin/admin.controller');
const { createExtractionProvenanceSession } = require('../utils/examQuestionFormats');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function baseQ(overrides = {}) {
  return {
    questionText: 'Which remedy has marked 4-8 PM aggravation?',
    options: { A: 'Lycopodium', B: 'Pulsatilla', C: 'Sulphur', D: 'Bryonia' },
    correctOption: 'A',
    ...overrides,
  };
}

test('Phase 2.6B.3: Trusted extraction provenance, anti-stripping, server-side review, and manual compatibility', async (t) => {
  const sessionsDb = [];
  const orig = {
    sessionCreate: ExtractionSession.create,
    sessionFindOne: ExtractionSession.findOne,
    sessionFind: ExtractionSession.find,
    examCreate: Exam.create,
    examFindById: Exam.findById,
    examFindByIdAndUpdate: Exam.findByIdAndUpdate,
  };
  t.after(() => {
    ExtractionSession.create = orig.sessionCreate;
    ExtractionSession.findOne = orig.sessionFindOne;
    ExtractionSession.find = orig.sessionFind;
    Exam.create = orig.examCreate;
    Exam.findById = orig.examFindById;
    Exam.findByIdAndUpdate = orig.examFindByIdAndUpdate;
  });

  ExtractionSession.create = async (doc) => {
    sessionsDb.push(doc);
    return doc;
  };
  ExtractionSession.findOne = async ({ extractionSessionId }) =>
    sessionsDb.find((s) => s.extractionSessionId === extractionSessionId) || null;
  ExtractionSession.find = async () =>
    sessionsDb.filter((s) => !s.expiresAt || new Date(s.expiresAt) > new Date());

  // Create server-controlled extraction session
  const provenance = await createExtractionProvenanceSession({
    questions: [
      baseQ({
        questionText: 'Extracted Q1',
        questionNumber: 41,
        sourceQuestionId: 'NTET-2041',
        needsReview: true,
        reviewReasons: ['missing_correct_answer'],
        uncertainFields: ['correctOption'],
        extractionConfidence: 0.62,
      }),
    ],
    user: { id: 'admin-1', role: 'admin' },
    fileName: 'ntet.pdf',
    ExtractionSession,
  });

  assert.ok(provenance.extractionSessionId.length >= 32);
  const extractedQ = provenance.questions[0];
  assert.ok(extractedQ.extractedQuestionId);
  assert.equal(extractedQ.approved, false);

  // 1 & 6. Extracted question submitted WITHOUT provenance or ANY extraction metadata -> caught by contentHash & blocked from Published!
  let createdExam = null;
  Exam.create = async (doc) => {
    createdExam = new Exam({ _id: new mongoose.Types.ObjectId(), ...doc });
    return createdExam;
  };

  const strippedPublishRes = makeRes();
  await examController.createGrandMockExam({
    user: { id: 'admin-1', role: 'admin' },
    body: {
      title: 'Stripped Metadata Exam',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Published',
      questions: [baseQ({ questionText: 'Extracted Q1' })], // all metadata stripped
    },
  }, strippedPublishRes);
  assert.equal(strippedPublishRes.statusCode, 400);
  assert.match(strippedPublishRes.body.message, /needs review/i);

  // 2 & 14. Forged or unknown extractionSessionId -> rejected 400
  const forgedSessionRes = makeRes();
  await examController.createGrandMockExam({
    user: { id: 'admin-1', role: 'admin' },
    body: {
      title: 'Forged Session',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Draft',
      questions: [{ ...extractedQ, extractionSessionId: 'forged-session-id' }],
    },
  }, forgedSessionRes);
  assert.equal(forgedSessionRes.statusCode, 400);
  assert.match(forgedSessionRes.body.message, /unknown or invalid extractionSessionId/i);

  // 3, 4, 5. Client sends forged sourceQuestionId, approved=true, needsReview=false -> server overrides from ExtractionSession!
  const draftRes = makeRes();
  await adminController.createGrandMockExam({
    user: { id: 'admin-1', role: 'admin' },
    body: {
      title: 'Tampered Draft',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Draft',
      questions: [{
        ...extractedQ,
        sourceQuestionId: 'FORGED-9999',
        approved: true,
        needsReview: false,
      }],
    },
  }, draftRes);
  assert.equal(draftRes.statusCode, 201);
  assert.equal(createdExam.questions[0].sourceQuestionId, 'NTET-2041');
  assert.equal(createdExam.questions[0].approved, false);
  assert.equal(createdExam.questions[0].needsReview, true);

  createdExam.save = async () => createdExam;
  Exam.findById = async () => createdExam;
  Exam.findByIdAndUpdate = async (_id, update) => ({ ...createdExam.toObject(), ...update.$set });

  const qId = createdExam.questions[0]._id;

  // 7 & 8. Bulk update omitting _id or attempting to replace tracked extracted question -> rejected 400
  const bulkReplaceRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(createdExam._id) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [baseQ({ questionText: 'Completely replaced manual-looking Q' })],
    },
  }, bulkReplaceRes);
  assert.equal(bulkReplaceRes.statusCode, 400);

  // 11. Publishing with unapproved extracted question -> rejected 400
  const unapprovedPubRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(createdExam._id) },
    user: { id: 'admin-1', role: 'admin' },
    body: { status: 'Published' },
  }, unapprovedPubRes);
  assert.equal(unapprovedPubRes.statusCode, 400);

  // 14. Unknown extractionSessionId on reviewExamQuestion -> rejected 400
  const badReviewRes = makeRes();
  const origSid = createdExam.questions[0].extractionSessionId;
  createdExam.questions[0].extractionSessionId = 'unknown-session';
  await examController.reviewExamQuestion({
    params: { id: String(createdExam._id), questionId: String(qId) },
    user: { id: 'reviewer-1', role: 'admin' },
    body: { approved: true },
  }, badReviewRes);
  assert.equal(badReviewRes.statusCode, 400);
  createdExam.questions[0].extractionSessionId = origSid;

  // 12 & 15. Server-side review approves with reviewer identity, duplicate review succeeds idempotently, then publish succeeds
  const reviewRes1 = makeRes();
  await examController.reviewExamQuestion({
    params: { id: String(createdExam._id), questionId: String(qId) },
    user: { id: 'reviewer-1', role: 'admin' },
    body: { approved: true },
  }, reviewRes1);
  assert.equal(reviewRes1.statusCode, 200);
  assert.equal(createdExam.questions[0].approved, true);
  assert.equal(createdExam.questions[0].reviewedBy, 'reviewer-1');

  const reviewResDup = makeRes();
  await examController.reviewExamQuestion({
    params: { id: String(createdExam._id), questionId: String(qId) },
    user: { id: 'reviewer-2', role: 'superadmin' },
    body: { approved: true },
  }, reviewResDup);
  assert.equal(reviewResDup.statusCode, 200);
  assert.equal(createdExam.questions[0].reviewedBy, 'reviewer-2');

  const pubRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(createdExam._id) },
    user: { id: 'admin-1', role: 'admin' },
    body: { status: 'Published' },
  }, pubRes);
  assert.equal(pubRes.statusCode, 200);

  // 9 & 15. Substantive edit invalidates approval; replaying approved=true in bulk PUT cannot restore it
  const replayEditRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(createdExam._id) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [{
        _id: qId,
        ...baseQ({ questionText: 'Edited after approval' }),
        approved: true,
        needsReview: false,
      }],
    },
  }, replayEditRes);
  assert.equal(replayEditRes.statusCode, 400);

  // 10. Re-approval after invalidation succeeds cleanly
  createdExam.questions[0].approved = false;
  createdExam.status = 'Draft';
  const reapproveRes = makeRes();
  await examController.reviewExamQuestion({
    params: { id: String(createdExam._id), questionId: String(qId) },
    user: { id: 'reviewer-3', role: 'admin' },
    body: { approved: true },
  }, reapproveRes);
  assert.equal(reapproveRes.statusCode, 200);
  assert.equal(createdExam.questions[0].approved, true);
  assert.equal(createdExam.questions[0].reviewedBy, 'reviewer-3');

  // 13. Normal manual question creation and publishing still work without extraction provenance
  const manualRes = makeRes();
  await examController.createGrandMockExam({
    user: { id: 'admin-1', role: 'admin' },
    body: {
      title: 'Genuine Manual Exam',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Published',
      questions: [baseQ({ questionText: 'Brand new manual question never extracted' })],
    },
  }, manualRes);
  assert.equal(manualRes.statusCode, 201);
});

test('Phase D: extractMCQs accepts text/plain MIME and rejects title-only / zero-valid-question payloads with 422', async (t) => {
  const ExtractionLock = require('../models/ExtractionLock');
  const origFindAndUpdate = ExtractionLock.findOneAndUpdate;
  const origUpdateOne = ExtractionLock.updateOne;
  let lockDoc = null;
  ExtractionLock.findOneAndUpdate = async (filter, update) => {
    const now = new Date();
    if (lockDoc && lockDoc.holderId && lockDoc.leaseExpiresAt > now) {
      const err = new Error('E11000');
      err.code = 11000;
      throw err;
    }
    lockDoc = { ...update.$set };
    return { ...lockDoc };
  };
  ExtractionLock.updateOne = async (filter, update) => {
    if (!lockDoc || lockDoc.holderId !== filter.holderId) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(lockDoc, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  t.after(() => {
    ExtractionLock.findOneAndUpdate = origFindAndUpdate;
    ExtractionLock.updateOne = origUpdateOne;
  });

  const txtRes = makeRes();
  txtRes.set = () => txtRes;
  await examController.extractMCQs({
    user: { id: 'admin-1', role: 'admin' },
    file: {
      originalname: 'statement-upload-no-ext',
      mimetype: 'text/plain; charset=utf-8',
      size: 200,
      buffer: Buffer.from(
        '1. Which remedy is indicated?\nA. Sulphur\nB. Bryonia\nC. Pulsatilla\nD. Aconite\nAnswer: A\n',
        'utf8'
      ),
    },
    body: { useAi: 'false' },
    query: {},
  }, txtRes);
  assert.equal(txtRes.statusCode, 200);
  assert.equal(txtRes.body.success, true);
  assert.equal(txtRes.body.questions.length, 1);

  const emptyTitleRes = makeRes();
  emptyTitleRes.set = () => emptyTitleRes;
  await examController.extractMCQs({
    user: { id: 'admin-1', role: 'admin' },
    file: {
      originalname: 'title-only.txt',
      mimetype: 'text/plain',
      size: 64,
      buffer: Buffer.from('NATIONAL TEACHERS ELIGIBILITY TEST\nRoll No: 12345\n', 'utf8'),
    },
    body: { useAi: 'false' },
    query: {},
  }, emptyTitleRes);
  assert.equal(emptyTitleRes.statusCode, 422);
  assert.equal(emptyTitleRes.body.success, false);
});
