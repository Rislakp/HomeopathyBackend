const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');

const Exam = require('../models/Exam');
const adminRoutes = require('../src/admin/admin.routes');
const examController = require('../controllers/examController');
const adminController = require('../src/admin/admin.controller');
const { validateAndSanitizeQuestion } = require('../utils/examQuestionFormats');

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

// =============================================================================
// 1. Approval Bypass Remediation Tests
// =============================================================================

test('1A: approved=true + needsReview=false with non-empty reviewReasons or uncertainFields is rejected', () => {
  const resReasons = validateAndSanitizeQuestion(baseQ({
    approved: true,
    needsReview: false,
    reviewReasons: ['missing_correct_answer'],
  }), 0);
  assert.equal(resReasons.valid, false);
  assert.match(resReasons.error, /reviewReasons|uncertainFields/i);

  const resUncertain = validateAndSanitizeQuestion(baseQ({
    approved: true,
    needsReview: false,
    uncertainFields: ['correctOption'],
  }), 0);
  assert.equal(resUncertain.valid, false);
  assert.match(resUncertain.error, /reviewReasons|uncertainFields/i);
});

test('1B/1C/1D: extracted question cannot self-approve on create, strip tracking without _id, or reuse approval after content edits or reordering', async (t) => {
  const examId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();
  const q2Id = new mongoose.Types.ObjectId();

  const orig = {
    create: Exam.create,
    findById: Exam.findById,
    findByIdAndUpdate: Exam.findByIdAndUpdate,
  };
  t.after(() => {
    Exam.create = orig.create;
    Exam.findById = orig.findById;
    Exam.findByIdAndUpdate = orig.findByIdAndUpdate;
  });

  // 1. Ordinary create/import CANNOT self-approve extracted questions
  let savedOnCreate = null;
  Exam.create = async (doc) => {
    savedOnCreate = doc;
    return { _id: examId, ...doc };
  };

  for (const ctrl of [examController, adminController]) {
    const pubSelfApprove = makeRes();
    await ctrl.createGrandMockExam({
      user: { id: 'admin-1', role: 'admin' },
      body: {
        title: 'Self Approve Attempt',
        marksPerQuestion: 4,
        durationMinutes: 60,
        totalQuestions: 1,
        status: 'Published',
        questions: [baseQ({ isExtracted: true, approved: true, needsReview: false })],
      },
    }, pubSelfApprove);
    assert.equal(pubSelfApprove.statusCode, 400);

    // Draft create coerces extracted approved -> false
    const draftCreate = makeRes();
    await ctrl.createGrandMockExam({
      user: { id: 'admin-1', role: 'admin' },
      body: {
        title: 'Extracted Draft',
        marksPerQuestion: 4,
        durationMinutes: 60,
        totalQuestions: 1,
        status: 'Draft',
        questions: [baseQ({ isExtracted: true, approved: true, needsReview: false, sourceQuestionId: 'NTET-41' })],
      },
    }, draftCreate);
    assert.equal(draftCreate.statusCode, 201);
    assert.equal(savedOnCreate.questions[0].approved, false);
  }

  // Persisted Draft exam with Q1 (approved via review) and Q2 (needsReview: true, unapproved)
  const persistedExam = new Exam({
    _id: examId,
    title: 'Remediation Draft Exam',
    status: 'Draft',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 2,
    questions: [
      {
        _id: q1Id,
        ...baseQ({ questionText: 'Q1 original' }),
        sourceQuestionId: '2001',
        questionNumber: 1,
        isExtracted: true,
        approved: true,
        needsReview: false,
        reviewedBy: 'admin-1',
        reviewedAt: new Date(),
      },
      {
        _id: q2Id,
        ...baseQ({ questionText: 'Q2 flagged' }),
        sourceQuestionId: '2002',
        questionNumber: 2,
        isExtracted: true,
        approved: false,
        needsReview: true,
        reviewReasons: ['low_ocr_confidence'],
      },
    ],
  });
  persistedExam.save = async () => persistedExam;
  Exam.findById = async () => persistedExam;
  Exam.findByIdAndUpdate = async (_id, update) => ({ ...persistedExam.toObject(), ...update.$set });

  // 2. Bulk PUT replacing without _id and without matching metadata is rejected
  const replaceRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [baseQ({ questionText: 'Brand new untracked replacement' })],
    },
  }, replaceRes);
  assert.equal(replaceRes.statusCode, 400);
  assert.match(replaceRes.body.message, /without preserving question _id/i);

  // 3. Removing isExtracted & sourceQuestionId on existing _id cannot bypass tracking or drop sourceQuestionId
  const stripFieldsRes = makeRes();
  await adminController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [
        { _id: q1Id, ...baseQ({ questionText: 'Q1 original' }), approved: true },
        { _id: q2Id, ...baseQ({ questionText: 'Q2 flagged' }), approved: true }, // omits isExtracted & sourceQuestionId
      ],
    },
  }, stripFieldsRes);
  assert.equal(stripFieldsRes.statusCode, 400);

  // 4. Bulk PUT changing content on approved Q1 invalidates Q1's approval
  const editQ1Res = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [
        { _id: q1Id, ...baseQ({ questionText: 'Q1 MODIFIED CONTENT' }), approved: true, needsReview: false },
        { _id: q2Id, ...baseQ({ questionText: 'Q2 flagged' }) },
      ],
    },
  }, editQ1Res);
  assert.equal(editQ1Res.statusCode, 400);
  assert.match(editQ1Res.body.message, /Question 1.*not approved/i);

  // 5. Reordering questions with Q1's _id cannot transfer approval onto Q2's content
  const reorderRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [
        { _id: q2Id, ...baseQ({ questionText: 'Q2 flagged' }), approved: true },
        { _id: q1Id, ...baseQ({ questionText: 'Q2 flagged' }), approved: true },
      ],
    },
  }, reorderRes);
  assert.equal(reorderRes.statusCode, 400);

  // 6. Dedicated authorized review workflow approves Q2 cleanly with reviewer identity, and unchanged approved Q1+Q2 publish!
  const studentReviewRes = makeRes();
  await examController.reviewExamQuestion({
    params: { id: String(examId), questionId: String(q2Id) },
    user: { id: 'stu-1', role: 'student' },
    body: { approved: true },
  }, studentReviewRes);
  assert.equal(studentReviewRes.statusCode, 403);

  const adminReviewRes = makeRes();
  await examController.reviewExamQuestion({
    params: { id: String(examId), questionId: String(q2Id) },
    user: { id: 'admin-reviewer-99', role: 'admin' },
    body: { approved: true },
  }, adminReviewRes);
  assert.equal(adminReviewRes.statusCode, 200);
  assert.equal(persistedExam.questions[1].approved, true);
  assert.equal(persistedExam.questions[1].needsReview, false);
  assert.equal(persistedExam.questions[1].reviewedBy, 'admin-reviewer-99');
  assert.ok(persistedExam.questions[1].reviewedAt instanceof Date);

  const validPubRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { id: 'admin-1', role: 'admin' },
    body: {
      status: 'Published',
      questions: [
        { _id: q1Id, ...baseQ({ questionText: 'Q1 original' }) },
        { _id: q2Id, ...baseQ({ questionText: 'Q2 flagged' }) },
      ],
    },
  }, validPubRes);
  assert.equal(validPubRes.statusCode, 200);
});

// =============================================================================
// 2. Media Validation Bypass Remediation Tests
// =============================================================================

test('Media remediation: blocks Base64 in patientMeta, passage, imageCaption, explanation, and embedded text while allowing educational "data:" prose', () => {
  const b64 = 'data:image/png;base64,iVBORw0KGgo=';

  assert.equal(validateAndSanitizeQuestion(baseQ({
    questionType: 'clinical_case',
    caseDescription: 'Vignette',
    patientMeta: { avatar: b64 },
  }), 0).valid, false);

  assert.equal(validateAndSanitizeQuestion(baseQ({ passage: b64 }), 0).valid, false);
  assert.equal(validateAndSanitizeQuestion(baseQ({ imageCaption: b64 }), 0).valid, false);
  assert.equal(validateAndSanitizeQuestion(baseQ({ explanation: b64 }), 0).valid, false);
  assert.equal(validateAndSanitizeQuestion(baseQ({
    options: { A: `See ${b64}`, B: 'B', C: 'C', D: 'D' },
  }), 0).valid, false);
  assert.equal(validateAndSanitizeQuestion(baseQ({
    tableData: { headers: ['Col'], rows: [[`Cell ${b64}`]] },
  }), 0).valid, false);
  assert.equal(validateAndSanitizeQuestion(baseQ({
    questionType: 'two_statement',
    questionData: { statement1: `S1 ${b64}`, statement2: 'S2' },
  }), 0).valid, false);

  // Ordinary educational text mentioning "data:" without a base64 URI MUST pass
  const educational = validateAndSanitizeQuestion(baseQ({
    questionText: 'Review the clinical data: fever 102F and thirstlessness.',
    passage: 'Experimental data: Pulsatilla showed marked improvement.',
    explanation: 'Clinical data: consistent with Hahnemann Organon.',
  }), 0);
  assert.equal(educational.valid, true, educational.error);
});

// =============================================================================
// 3. Admin GET Routes Security Tests
// =============================================================================

test('Admin GET routes: unauthenticated and student callers are rejected (401/403), while admin routes remain protected', async () => {
  const routes = [
    '/api/exams',
    '/api/exams/grand-mock',
    `/api/exams/${new mongoose.Types.ObjectId()}`,
    `/api/exams/grand-mock/${new mongoose.Types.ObjectId()}`,
  ];

  const dispatchRoute = (path, headers = {}, user = undefined) => new Promise((resolve) => {
    const req = {
      method: 'GET',
      url: path,
      originalUrl: path,
      headers,
      user,
      params: {},
      query: {},
    };
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; resolve(this); return this; },
    };
    adminRoutes.handle(req, res, () => resolve(res));
  });

  for (const path of routes) {
    const unauth = await dispatchRoute(path, {});
    assert.equal(unauth.statusCode, 401, `Unauthenticated ${path} should return 401`);

    const student = await dispatchRoute(path, {}, { id: 'stu-1', role: 'student' });
    assert.equal(student.statusCode, 403, `Student ${path} should return 403`);
  }
});
