const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');

const UnaniExam = require('../src/unani/exams/models/unaniExam.model');
const UnaniExamResult = require('../src/unani/exams/models/unaniExamResult.model');
const Student = require('../models/Student');
const unaniExamService = require('../src/unani/exams/services/unaniExam.service');
const unaniExamController = require('../src/unani/exams/controllers/unaniExam.controller');
const {
  validateUnaniExamCreateOrUpdate,
  validateUnaniQuestion,
} = require('../src/unani/exams/validators/unaniExam.validator');
const {
  UNANI_QUESTION_TYPES,
  sanitizeUnaniQuestionForStudent,
} = require('../src/unani/exams/validators/unaniQuestionFormats');

function makeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (data) => { res.body = data; return res; };
  return res;
}

function buildNineCanonicalQuestions() {
  return [
    {
      questionNumber: 1,
      questionType: 'standard_mcq',
      questionText: 'Which Mizaj corresponds to Dam (Blood)?',
      options: { A: 'Hot & Moist', B: 'Cold & Dry', C: 'Hot & Dry', D: 'Cold & Moist' },
      optionLabels: { A: '1', B: '2', C: '3', D: '4' },
      optionLabelStyle: 'numeric',
      correctOption: 'A',
      explanation: 'Dam is Hot and Moist.',
    },
    {
      questionNumber: 2,
      questionType: 'two_statement',
      questionText: 'Given below are two statements:',
      questionData: {
        statement1Label: 'Statement I',
        statement1: 'Akhlat are four in number.',
        statement2Label: 'Statement II',
        statement2: 'Balgham is Cold and Moist.',
      },
      options: { A: 'Both true', B: 'Both false', C: 'I true', D: 'II true' },
      correctOption: 'A',
    },
    {
      questionNumber: 3,
      questionType: 'Assertion & Reason',
      questionText: 'Evaluate Assertion and Reason:',
      questionData: {
        assertion: 'Ilaj bil Zid is the primary Unani treatment principle.',
        reason: 'Opposite temperament restores equilibrium.',
      },
      options: { A: 'Both true & R explains A', B: 'Both true', C: 'A true R false', D: 'Both false' },
      correctOption: 'A',
    },
    {
      questionNumber: 4,
      questionType: 'multiple_statement',
      questionText: 'Match and select correct statements:',
      questionData: {
        statements: [
          { label: 'I', text: 'Asbab-e-Sitta Zarooriya has six factors.' },
          { label: 'II', text: 'Hawa-e-Muheet is one of them.' },
        ],
      },
      tableData: {
        headers: ['List I', 'List II'],
        rows: [{ label: 'A', left: 'Dam', rightLabel: 'I', right: 'Hot & Moist' }],
      },
      options: { A: 'I only', B: 'II only', C: 'Both I & II', D: 'Neither' },
      correctOption: 'C',
    },
    {
      questionNumber: 5,
      questionType: 'statement_assumption',
      questionText: 'Evaluate the statement and assumptions:',
      questionData: {
        mainStatement: 'Regular Riyazat maintains Mizaj.',
        subStatements: [{ label: 'I', text: 'Exercise balances humors.' }],
      },
      options: { A: 'Only I', B: 'Only II', C: 'Both', D: 'Neither' },
      correctOption: 'A',
    },
    {
      questionNumber: 6,
      questionType: 'statement_conclusion',
      questionText: 'Evaluate the statement and conclusions:',
      questionData: {
        mainStatement: 'All Arkan are four basic elements.',
        subStatements: [{ label: 'I', text: 'Nar is one of the Arkan.' }],
      },
      options: { A: 'Only I', B: 'Only II', C: 'Both', D: 'Neither' },
      correctOption: 'A',
    },
    {
      questionNumber: 7,
      questionType: 'statement_argument',
      questionText: 'Evaluate the statement and arguments:',
      questionData: {
        mainStatement: 'Should Ilaj bil Tadbeer be integrated into clinics?',
        subStatements: [{ label: 'I', text: 'Yes, Hijama is widely beneficial.' }],
      },
      options: { A: 'Only I', B: 'Only II', C: 'Both', D: 'Neither' },
      correctOption: 'A',
    },
    {
      questionNumber: 8,
      questionType: 'clinical_case',
      questionText: 'What is the most likely diagnosis?',
      passage: 'A 40-year-old patient presents with excess yellow bile.',
      questionData: {
        caseDescription: 'A 40-year-old patient presents with excess yellow bile.',
        patientMeta: { age: 40, temperament: 'Safrawi' },
        attachments: [{ url: 'https://cdn.example.com/unani/case1.png', caption: 'Tongue exam' }],
      },
      options: { A: 'Ghalba-e-Safra', B: 'Ghalba-e-Dam', C: 'Ghalba-e-Balgham', D: 'Ghalba-e-Sauda' },
      correctOption: 'A',
    },
    {
      questionNumber: 9,
      questionType: 'image_based',
      questionText: 'Identify the Unani medicinal herb shown:',
      imageUrl: 'https://cdn.example.com/unani/herb.jpg',
      imageCaption: 'Unani Herb Specimen',
      optionImages: {
        A: { url: 'https://cdn.example.com/unani/optA.jpg', caption: 'Leaf' },
      },
      options: { A: 'Asgand', B: 'Sana', C: 'Amla', D: 'Halela' },
      correctOption: 'A',
    },
  ];
}

test('Unani isolation: unaniExam.service.js does not reference WCA Exam or TestResult models', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../src/unani/exams/services/unaniExam.service.js'),
    'utf8'
  );
  assert.equal(/\bmodels\/Exam\b/.test(src), false);
  assert.equal(/\btestResult\.model\b/.test(src), false);
});

test('Unani validator enforces courseId=unani, examType=grand_mock_test, all 9 questionTypes, and rejects Base64/missing correctOption', () => {
  assert.equal(UNANI_QUESTION_TYPES.length, 9);

  const nonUnani = validateUnaniExamCreateOrUpdate({
    title: 'Bad',
    courseId: 'homeopathy',
    examType: 'course_test',
    marksPerQuestion: 4,
    durationMinutes: 60,
  });
  assert.equal(nonUnani.isValid, false);
  assert.equal(nonUnani.errors.length, 2);

  const validAll9 = validateUnaniExamCreateOrUpdate({
    title: 'Unani Grand Mock 1',
    courseId: 'unani',
    examType: 'grand_mock_test',
    marksPerQuestion: 4,
    durationMinutes: 90,
    questions: buildNineCanonicalQuestions(),
  });
  assert.equal(validAll9.isValid, true);
  assert.equal(validAll9.questions.length, 9);
  assert.equal(validAll9.questions[2].questionType, 'assertion_reason');
  assert.equal(validAll9.questions[8].imageCaption, 'Unani Herb Specimen');

  const missingCorrect = validateUnaniQuestion({
    questionType: 'two_statement',
    questionText: 'Prompt',
    questionData: { statement1: 'S1', statement2: 'S2' },
    options: { A: '1', B: '2', C: '3', D: '4' },
  });
  assert.equal(missingCorrect.isValid, false);

  const base64Rejected = validateUnaniQuestion({
    questionType: 'image_based',
    questionText: 'Identify:',
    imageUrl: 'data:image/png;base64,iVBORw0KGgo=',
    options: { A: '1', B: '2', C: '3', D: '4' },
    correctOption: 'A',
  });
  assert.equal(base64Rejected.isValid, false);
  assert.match(base64Rejected.errors[0], /Base64/i);
});

test('Unani round-trip: create -> updateQuestion -> startExam/getStudentExamById (sanitized) -> result/answerKey (structured preserved)', async (t) => {
  const examId = new mongoose.Types.ObjectId();
  const studentId = new mongoose.Types.ObjectId();
  const resultId = new mongoose.Types.ObjectId();
  let storedExam = null;

  const origSave = UnaniExam.prototype.save;
  const origFindOne = UnaniExam.findOne;
  const origFindById = UnaniExam.findById;
  const origCountDocs = UnaniExamResult.countDocuments;
  const origResultFindOne = UnaniExamResult.findOne;
  const origStudentFindOne = Student.findOne;
  const origStudentFindById = Student.findById;

  t.after(() => {
    UnaniExam.prototype.save = origSave;
    UnaniExam.findOne = origFindOne;
    UnaniExam.findById = origFindById;
    UnaniExamResult.countDocuments = origCountDocs;
    UnaniExamResult.findOne = origResultFindOne;
    Student.findOne = origStudentFindOne;
    Student.findById = origStudentFindById;
  });

  Student.findOne = async () => ({ _id: studentId });
  Student.findById = async () => ({ _id: studentId });

  UnaniExam.prototype.save = async function () {
    if (!this._id) this._id = examId;
    this.questions.forEach((q) => {
      if (!q._id) q._id = new mongoose.Types.ObjectId();
    });
    storedExam = this;
    return this;
  };
  UnaniExam.findOne = () => {
    const q = {
      lean: async () => (storedExam ? storedExam.toObject({ transform: false }) : null),
      then: (resolve, reject) => Promise.resolve(storedExam).then(resolve, reject),
    };
    return q;
  };
  UnaniExam.findById = () => ({
    select: () => ({
      lean: async () => (storedExam ? storedExam.toObject({ transform: false }) : null),
    }),
  });
  UnaniExamResult.countDocuments = async () => 0;

  // 1. Create via controller with 9 canonical formats
  const createReq = {
    body: {
      title: 'Unani Structured Test',
      courseId: 'unani',
      examType: 'grand_mock_test',
      marksPerQuestion: 4,
      durationMinutes: 60,
      questions: buildNineCanonicalQuestions(),
    },
  };
  const createRes = makeRes();
  await unaniExamController.createExam(createReq, createRes);
  assert.equal(createRes.statusCode, 201);
  assert.equal(storedExam.questions.length, 9);
  assert.equal(storedExam.questions[1].questionType, 'two_statement');
  assert.equal(storedExam.questions[1].questionData.statement1, 'Akhlat are four in number.');

  // 2. Update single question via controller & verify structured data preserved
  const q2Id = storedExam.questions[1]._id.toString();
  const updRes = makeRes();
  await unaniExamController.updateQuestion(
    {
      params: { examId: examId.toString(), questionId: q2Id },
      body: {
        questionType: 'two_statement',
        questionText: 'Updated two-statement prompt:',
        questionData: {
          statement1: 'Updated Statement I',
          statement2: 'Updated Statement II',
        },
        options: { A: 'Both true', B: 'Both false', C: 'I true', D: 'II true' },
        correctOption: 'B',
      },
    },
    updRes
  );
  assert.equal(updRes.statusCode, 200);
  assert.equal(storedExam.questions[1].questionData.statement1, 'Updated Statement I');
  assert.equal(storedExam.questions[1].correctOption, 'B');

  // 3. Active exam sanitization strips answers & preserves structured fields
  const started = await unaniExamService.getStudentExamById(examId.toString(), {
    id: studentId.toString(),
    role: 'student',
  });
  assert.equal(started.questions.length, 9);
  for (const sq of started.questions) {
    assert.equal(sq.correctOption, undefined);
    assert.equal(sq.explanation, undefined);
  }
  assert.equal(started.questions[1].questionType, 'two_statement');
  assert.equal(started.questions[1].questionData.statement1, 'Updated Statement I');
  assert.equal(started.questions[0].optionLabelStyle, 'numeric');
  assert.deepEqual(started.questions[0].optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(started.questions[3].tableData.rows[0].left, 'Dam');
  assert.equal(started.questions[8].imageCaption, 'Unani Herb Specimen');

  // 4. Result & Answer Key preserve structured fields + correctOption + explanation
  const fakeResult = {
    _id: resultId,
    examId,
    studentId,
    score: 4,
    totalMarks: 36,
    percentage: 11.11,
    correctAnswers: 1,
    wrongAnswers: 0,
    unanswered: 8,
    status: 'Completed',
    attemptNumber: 1,
    answers: [{ questionId: storedExam.questions[0]._id, selectedOption: 'A', isCorrect: true }],
  };
  UnaniExamResult.findOne = () => ({
    sort: async () => fakeResult,
    then: (resolve, reject) => Promise.resolve(fakeResult).then(resolve, reject),
  });

  const resultPayload = await unaniExamService.getStudentResultByExam(examId.toString(), {
    id: studentId.toString(),
    role: 'student',
  });
  assert.equal(resultPayload.questions.length, 9);
  assert.equal(resultPayload.questions[1].questionType, 'two_statement');
  assert.equal(resultPayload.questions[1].questionData.statement2, 'Updated Statement II');
  assert.equal(resultPayload.questions[1].correctOption, 'B');
  assert.equal(resultPayload.questions[7].passage, 'A 40-year-old patient presents with excess yellow bile.');
  assert.equal(resultPayload.questions[8].optionImages.A.url, 'https://cdn.example.com/unani/optA.jpg');

  // 5. Direct sanitizeUnaniQuestionForStudent recursively removes nested answer keys
  const nestedSanitized = sanitizeUnaniQuestionForStudent({
    questionType: 'assertion_reason',
    questionData: { assertion: 'A', reason: 'R', correctAnswer: 'LEAK' },
    correctOption: 'A',
    explanation: 'Secret',
  });
  assert.equal(nestedSanitized.correctOption, undefined);
  assert.equal(nestedSanitized.explanation, undefined);
  assert.equal(nestedSanitized.questionData.correctAnswer, undefined);
  assert.equal(nestedSanitized.questionData.assertion, 'A');
});
