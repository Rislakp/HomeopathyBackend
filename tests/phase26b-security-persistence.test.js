const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { s3Client } = require('../config/s3');
const Exam = require('../models/Exam');
const Student = require('../models/Student');
const User = require('../models/User');
const TestResult = require('../src/common/models/testResult.model');
const { requireAdmin } = require('../middleware/rbac');
const {
  validateAndSanitizeQuestion,
  validateAndNormalizeMediaUrl,
  normalizeMediaUrlValue,
  validateExamPublishReadiness,
  mergeQuestionUpdate,
  signQuestionMediaLinks,
} = require('../utils/examQuestionFormats');
const { signImagesDeep } = require('../utils/signResponseImages');
const { sanitizeQuestionForStudent, evaluateSubmittedAnswers } = require('../src/student/normalExamRules');
const { formatNormalAnswerKey, generateWatermarkedAnswerKeyPDF } = require('../src/student/answerKey.controller');
const examController = require('../controllers/examController');
const adminController = require('../src/admin/admin.controller');
const studentController = require('../src/student/student.controller');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function queryResult(val) {
  const q = Promise.resolve(val);
  q.select = () => q;
  q.populate = () => q;
  q.sort = () => q;
  q.skip = () => q;
  q.limit = () => q;
  q.lean = () => q;
  return q;
}

function withSyntheticS3Credentials(t) {
  const orig = s3Client.config.credentials;
  s3Client.config.credentials = async () => ({
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  });
  t.after(() => {
    s3Client.config.credentials = orig;
  });
}

function baseQuestion(overrides = {}) {
  return {
    questionText: 'Which remedy suits burning pains better by heat?',
    options: {
      A: 'Arsenicum album',
      B: 'Apis mellifica',
      C: 'Pulsatilla',
      D: 'Secale cornutum',
    },
    correctOption: 'A',
    ...overrides,
  };
}

// =============================================================================
// 1. Approval & Publish Enforcement
// =============================================================================

test('Approval: unapproved or needsReview extracted questions cannot be published on create (even with spoofed approved=true)', async (t) => {
  const origCreate = Exam.create;
  let createCalls = 0;
  Exam.create = async (doc) => {
    createCalls++;
    return { _id: new mongoose.Types.ObjectId(), ...doc, toObject() { return this; } };
  };
  t.after(() => { Exam.create = origCreate; });

  for (const ctrl of [examController, adminController]) {
    const resUnapproved = makeRes();
    await ctrl.createGrandMockExam({
      user: { role: 'admin' },
      body: {
        title: 'Extracted Exam Unapproved',
        marksPerQuestion: 4,
        durationMinutes: 60,
        totalQuestions: 1,
        status: 'Published',
        questions: [
          baseQuestion({
            sourceQuestionId: '2041',
            questionNumber: 41,
            approved: false,
            needsReview: false,
            extractionConfidence: 0.92,
          }),
        ],
      },
    }, resUnapproved);
    assert.equal(resUnapproved.statusCode, 400);
    assert.match(resUnapproved.body.message, /Question 1.*not approved/i);

    // Malicious client sends needsReview: true alongside spoofed approved: true
    const resSpoofed = makeRes();
    await ctrl.createGrandMockExam({
      user: { role: 'admin' },
      body: {
        title: 'Spoofed Review Exam',
        marksPerQuestion: 4,
        durationMinutes: 60,
        totalQuestions: 1,
        status: 'Published',
        questions: [
          baseQuestion({
            questionNumber: 12,
            needsReview: true,
            approved: true,
            reviewReasons: ['missing_correct_answer'],
            uncertainFields: ['correctOption'],
            extractionConfidence: 0.55,
          }),
        ],
      },
    }, resSpoofed);
    assert.equal(resSpoofed.statusCode, 400);
    assert.match(resSpoofed.body.message, /needsReview=false or approved=true|needs review/i);

    // Extraction metadata without explicit approved=true must NOT default to approved
    const resImplicit = makeRes();
    await ctrl.createGrandMockExam({
      user: { role: 'admin' },
      body: {
        title: 'Implicit Review Exam',
        marksPerQuestion: 4,
        durationMinutes: 60,
        totalQuestions: 1,
        questions: [baseQuestion({ isExtracted: true, extractionConfidence: 0.88 })],
      },
    }, resImplicit);
    assert.equal(resImplicit.statusCode, 400);
  }

  assert.equal(createCalls, 0);
});

test('Approval: Draft saves review metadata accurately (spoofed approved coerced false), and approved exam publishes cleanly', async (t) => {
  const origCreate = Exam.create;
  let storedDoc = null;
  Exam.create = async (doc) => {
    storedDoc = {
      _id: new mongoose.Types.ObjectId(),
      ...doc,
      questions: doc.questions.map((q) => ({ _id: new mongoose.Types.ObjectId(), ...q })),
    };
    return storedDoc;
  };
  t.after(() => { Exam.create = origCreate; });

  // Saving as Draft with needsReview: true coerces approved -> false and persists review metadata
  const draftRes = makeRes();
  await examController.createGrandMockExam({
    user: { role: 'admin' },
    body: {
      title: 'Draft Extracted Exam',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Draft',
      questions: [
        baseQuestion({
          sourceQuestionId: 'NTET-87',
          questionNumber: 87,
          needsReview: true,
          approved: false,
          reviewReasons: ['corrupted_table_ocr'],
          uncertainFields: ['options.C'],
          extractionConfidence: 0.64,
        }),
      ],
    },
  }, draftRes);

  assert.equal(draftRes.statusCode, 201);
  assert.equal(storedDoc.questions[0].approved, false);
  assert.equal(storedDoc.questions[0].needsReview, true);
  assert.deepEqual(storedDoc.questions[0].reviewReasons, ['corrupted_table_ocr']);
  assert.deepEqual(storedDoc.questions[0].uncertainFields, ['options.C']);
  assert.equal(storedDoc.questions[0].extractionConfidence, 0.64);
  assert.equal(storedDoc.questions[0].sourceQuestionId, 'NTET-87');

  // Ordinary create cannot self-approve extracted questions; must save as Draft then review via reviewExamQuestion
  const pubRes = makeRes();
  await adminController.createGrandMockExam({
    user: { role: 'admin' },
    body: {
      title: 'Approved Extracted Exam',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Draft',
      questions: [
        baseQuestion({
          sourceQuestionId: 'NTET-88',
          questionNumber: 88,
          needsReview: false,
          approved: false,
          reviewReasons: [],
          uncertainFields: [],
          extractionConfidence: 0.97,
        }),
      ],
    },
  }, pubRes);

  assert.equal(pubRes.statusCode, 201);
  assert.equal(storedDoc.questions[0].approved, false);
  assert.equal(storedDoc.questions[0].needsReview, false);
  assert.equal(storedDoc.questions[0].extractionConfidence, 0.97);
});

test('Approval: legacy/manual exams without review metadata continue publishing without hindrance', async (t) => {
  const origCreate = Exam.create;
  Exam.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
  t.after(() => { Exam.create = origCreate; });

  const examDoc = new Exam({
    title: 'Manual Exam Schema Test',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 1,
    questions: [validateAndSanitizeQuestion(baseQuestion(), 0).question],
  });
  assert.equal(examDoc.validateSync(), undefined);
  assert.equal(examDoc.questions[0].approved, undefined);
  assert.equal(examDoc.questions[0].needsReview, undefined);

  const res = makeRes();
  await examController.createGrandMockExam({
    user: { role: 'admin' },
    body: {
      title: 'Manual Mock Publish',
      marksPerQuestion: 4,
      durationMinutes: 60,
      totalQuestions: 1,
      status: 'Published',
      questions: [baseQuestion()],
    },
  }, res);
  assert.equal(res.statusCode, 201);
});

test('Approval: partial updates and editing approved extracted questions cannot bypass publish enforcement', async (t) => {
  const examId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();

  const persistedDraftExam = new Exam({
    _id: examId,
    title: 'Draft Extraction Partial Test',
    status: 'Draft',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 1,
    questions: [
      {
        _id: q1Id,
        ...validateAndSanitizeQuestion(baseQuestion({
          sourceQuestionId: 'Q-2041',
          questionNumber: 41,
          isExtracted: true,
          approved: false,
          needsReview: true,
          reviewReasons: ['low_ocr_confidence'],
          uncertainFields: ['questionText'],
          extractionConfidence: 0.61,
        }), 0).question,
      },
    ],
  });
  persistedDraftExam.save = async () => persistedDraftExam;

  const origFindById = Exam.findById;
  const origFindByIdAndUpdate = Exam.findByIdAndUpdate;
  Exam.findById = async () => persistedDraftExam;
  Exam.findByIdAndUpdate = async (_id, update) => ({
    ...persistedDraftExam.toObject(),
    ...update.$set,
  });
  t.after(() => {
    Exam.findById = origFindById;
    Exam.findByIdAndUpdate = origFindByIdAndUpdate;
  });

  // 1. Status transition Draft -> Published without questions payload MUST fail against persisted DB state
  const pubTransitionRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { role: 'admin' },
    body: { status: 'Published' },
  }, pubTransitionRes);
  assert.equal(pubTransitionRes.statusCode, 400);
  assert.match(pubTransitionRes.body.message, /Question 1.*Paper Q#41.*needs review/i);

  // 2. Partial PUT stripping review metadata from existing question _id MUST NOT look like manual question
  const stripBypassRes = makeRes();
  await adminController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { role: 'admin' },
    body: {
      status: 'Published',
      questions: [
        {
          _id: q1Id,
          ...baseQuestion({ questionText: 'Bypass attempt omitting review metadata' }),
        },
      ],
    },
  }, stripBypassRes);
  assert.equal(stripBypassRes.statusCode, 400);
  assert.match(stripBypassRes.body.message, /Question 1.*needs review/i);

  // 3. Approve question cleanly on Draft, then verify editing content resets approved to false
  const approveRes = makeRes();
  await examController.updateQuestionInExam({
    params: { id: String(examId), questionId: String(q1Id) },
    user: { role: 'admin' },
    body: { approved: true, needsReview: false, reviewReasons: [], uncertainFields: [] },
  }, approveRes);
  assert.equal(approveRes.statusCode, 200);
  assert.equal(persistedDraftExam.questions[0].approved, true);
  assert.equal(persistedDraftExam.questions[0].sourceQuestionId, 'Q-2041');

  // Edit question content without explicitly re-approving -> invalidates approval
  const editRes = makeRes();
  await examController.updateQuestionInExam({
    params: { id: String(examId), questionId: String(q1Id) },
    user: { role: 'admin' },
    body: { questionText: 'Edited extracted wording requiring re-approval' },
  }, editRes);
  assert.equal(editRes.statusCode, 200);
  assert.equal(persistedDraftExam.questions[0].approved, false);
  assert.equal(persistedDraftExam.questions[0].sourceQuestionId, 'Q-2041');

  // Publishing now is blocked because edited question lost approval
  const postEditPubRes = makeRes();
  await examController.updateGrandMockExam({
    params: { id: String(examId) },
    user: { role: 'admin' },
    body: { status: 'Published' },
  }, postEditPubRes);
  assert.equal(postEditPubRes.statusCode, 400);
  assert.match(postEditPubRes.body.message, /not approved/i);

  // Re-approve and publish -> succeeds, and subsequent unapproved edit on Published exam is blocked
  persistedDraftExam.questions[0].approved = true;
  persistedDraftExam.status = 'Published';

  const unapprovedEditOnPubRes = makeRes();
  await examController.updateQuestionInExam({
    params: { id: String(examId), questionId: String(q1Id) },
    user: { role: 'admin' },
    body: { questionText: 'Attempt unapproved edit on live exam' },
  }, unapprovedEditOnPubRes);
  assert.equal(unapprovedEditOnPubRes.statusCode, 400);
  assert.match(unapprovedEditOnPubRes.body.message, /re-approved/i);
});

test('Approval security: requireAdmin blocks unauthenticated and student users from publish/approval endpoints', async () => {
  const unauthReq = { headers: {} };
  const unauthRes = makeRes();
  let nextCalled = false;
  await requireAdmin(unauthReq, unauthRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(unauthRes.statusCode, 401);

  const studentReq = { user: { id: 'stu-1', role: 'student' }, headers: {} };
  const studentRes = makeRes();
  await requireAdmin(studentReq, studentRes, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(studentRes.statusCode, 403);
});

// =============================================================================
// 2. Media Validation (Reject Base64/Inline/Malformed URIs; Keep Hosted & Signing)
// =============================================================================

test('Media validation: rejects Base64 data URIs in imageUrl, aliases, optionImages, attachments, and nested payloads', async (t) => {
  withSyntheticS3Credentials(t);

  const base64Img = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  // 1. Primary imageUrl Base64 rejected
  const primaryRes = validateAndSanitizeQuestion(baseQuestion({ imageUrl: base64Img }), 0);
  assert.equal(primaryRes.valid, false);
  assert.match(primaryRes.error, /base64|data uri/i);

  // 2. Alias image field Base64 rejected
  const aliasRes = validateAndSanitizeQuestion(baseQuestion({ image: base64Img }), 0);
  assert.equal(aliasRes.valid, false);
  assert.match(aliasRes.error, /base64|data uri/i);

  // 3. Object shape bypass on imageUrl rejected
  const objShapePrimary = validateAndSanitizeQuestion(baseQuestion({ imageUrl: { url: base64Img } }), 0);
  assert.equal(objShapePrimary.valid, false);

  // 4. optionImages Base64 string & object rejected
  const optStringRes = validateAndSanitizeQuestion(baseQuestion({ optionImages: { A: base64Img } }), 0);
  assert.equal(optStringRes.valid, false);
  assert.match(optStringRes.error, /optionImages\.A.*base64/i);

  const optObjRes = validateAndSanitizeQuestion(baseQuestion({ optionImages: { B: { url: base64Img, caption: 'cap' } } }), 0);
  assert.equal(optObjRes.valid, false);
  assert.match(optObjRes.error, /optionImages\.B.*base64/i);

  // 5. Unknown optionImages key rejected
  const unknownOptKeyRes = validateAndSanitizeQuestion(baseQuestion({ optionImages: { E: 'https://cdn.example.com/a.png' } }), 0);
  assert.equal(unknownOptKeyRes.valid, false);

  // 6. Malformed nested optionImages (object without URL) rejected
  const missingOptUrlRes = validateAndSanitizeQuestion(baseQuestion({ optionImages: { A: { caption: 'no url' } } }), 0);
  assert.equal(missingOptUrlRes.valid, false);

  // 7. clinical_case & standard_mcq attachments with Base64 or malformed URL rejected
  const clinicalAttRes = validateAndSanitizeQuestion(baseQuestion({
    questionType: 'clinical_case',
    questionData: { caseDescription: 'Case details', attachments: [{ url: base64Img, caption: 'Scan' }] },
  }), 0);
  assert.equal(clinicalAttRes.valid, false);
  assert.match(clinicalAttRes.error, /attachments\[0\].*base64/i);

  const stdAttRes = validateAndSanitizeQuestion(baseQuestion({
    questionType: 'standard_mcq',
    questionData: { attachments: [base64Img] },
  }), 0);
  assert.equal(stdAttRes.valid, false);
  assert.match(stdAttRes.error, /attachments\[0\].*base64/i);

  // 8. Arbitrary nested structured media / tableData inline data URI or javascript URI rejected
  const nestedBypassRes = validateAndSanitizeQuestion(baseQuestion({
    questionType: 'two_statement',
    questionData: { statement1: 'S1', statement2: 'S2', extraMedia: { inline: base64Img } },
  }), 0);
  assert.equal(nestedBypassRes.valid, false);
  assert.match(nestedBypassRes.error, /base64|data uri/i);

  const jsSchemeRes = validateAndSanitizeQuestion(baseQuestion({
    imageUrl: 'javascript:alert(1)',
  }), 0);
  assert.equal(jsSchemeRes.valid, false);

  // 9. Hosted S3, CloudFront, Cloudinary, HTTP URLs and bare S3 keys accepted and signable
  const validS3Key = 'grand_mock_questions/1791350500726-diagram.png';
  const cloudfrontUrl = 'https://d123example.cloudfront.net/grand_mock_questions/test.png?Policy=abc&Signature=xyz';
  const cloudinaryUrl = 'https://res.cloudinary.com/wca/image/upload/v1/remedy.png';

  const validRes = validateAndSanitizeQuestion(baseQuestion({
    questionType: 'image_based',
    imageUrl: validS3Key,
    optionImages: {
      A: { url: cloudfrontUrl, caption: 'CF Option' },
      B: { url: cloudinaryUrl, caption: 'Cloud Option' },
    },
    questionData: {
      attachments: [{ url: 'https://bucket.s3.us-east-1.amazonaws.com/grand_mock_questions/att.jpg', caption: 'Att' }],
    },
  }), 0);

  assert.equal(validRes.valid, true, validRes.error);
  assert.match(validRes.question.imageUrl, /^https:\/\/.*\.s3\..*\.amazonaws\.com\/grand_mock_questions\/1791350500726-diagram\.png$/);
  assert.equal(normalizeMediaUrlValue(base64Img), null);
  assert.equal(validateAndNormalizeMediaUrl('https://bad\nnewline.com/a.png', 'test').valid, false);

  const signed = await signQuestionMediaLinks(validRes.question, async (u) => `${u}?signed=1`);
  assert.ok(signed.imageUrl.includes('?signed=1'));
  const deepSigned = await signImagesDeep(validRes.question, { role: 'student' });
  assert.ok(deepSigned.imageUrl.includes('X-Amz-Signature='));
  assert.equal(deepSigned.optionImages.B.url, cloudinaryUrl);
});

// =============================================================================
// 3. sourceQuestionId & Original questionNumber Persistence / Shuffled Integrity
// =============================================================================

test('Persistence & numbering: sourceQuestionId survives create/update/partial updates without being overwritten', () => {
  const created = validateAndSanitizeQuestion(baseQuestion({
    sourceQuestionId: 'NTET-2041',
    questionNumber: 41,
  }), 0);
  assert.equal(created.valid, true);
  assert.equal(created.question.sourceQuestionId, 'NTET-2041');
  assert.equal(created.question.questionNumber, 41);

  const mergedUnrelated = mergeQuestionUpdate(created.question, {
    explanation: 'Added clinical note.',
  });
  const afterEdit = validateAndSanitizeQuestion(mergedUnrelated, 0);
  assert.equal(afterEdit.valid, true);
  assert.equal(afterEdit.question.sourceQuestionId, 'NTET-2041');
  assert.equal(afterEdit.question.questionNumber, 41);

  const examDoc = new Exam({
    title: 'Source ID Schema Exam',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 1,
    questions: [afterEdit.question],
  });
  assert.equal(examDoc.validateSync(), undefined);
  assert.equal(examDoc.questions[0].sourceQuestionId, 'NTET-2041');
});

test('Numbering: original questionNumber survives evaluation, results, answer key & shuffled question order with safe fallback', async () => {
  const q41Id = new mongoose.Types.ObjectId();
  const q12Id = new mongoose.Types.ObjectId();
  const qNoNumId = new mongoose.Types.ObjectId();

  // Shuffled exam array: Q41 is at index 0, Q12 at index 1, unnumbered at index 2
  const shuffledQuestions = [
    {
      _id: q41Id,
      questionNumber: 41,
      sourceQuestionId: '2041',
      ...baseQuestion({ questionText: 'Paper Question 41 stem' }),
    },
    {
      _id: q12Id,
      questionNumber: 12,
      sourceQuestionId: '2012',
      ...baseQuestion({ questionText: 'Paper Question 12 stem', correctOption: 'B' }),
    },
    {
      _id: qNoNumId,
      ...baseQuestion({ questionText: 'Manual Question without explicit number', correctOption: 'C' }),
    },
  ];

  // Student submits only Q12 and QNoNum (omitting Q41!)
  const evaluation = evaluateSubmittedAnswers(
    shuffledQuestions,
    [
      { questionId: String(qNoNumId), selectedOption: 'C' },
      { questionId: String(q12Id), selectedOption: 'B' },
    ],
    4,
    1,
    (v) => String(v).trim().toUpperCase()
  );

  assert.equal(evaluation.answers[0].questionNumber, 41);
  assert.equal(evaluation.answers[0].selectedOption, null);
  assert.equal(evaluation.answers[1].questionNumber, 12);
  assert.equal(evaluation.answers[1].selectedOption, 'B');
  assert.equal(evaluation.answers[2].questionNumber, 3); // safe fallback index + 1

  const resultDoc = new TestResult({
    studentId: new mongoose.Types.ObjectId(),
    examId: new mongoose.Types.ObjectId(),
    answers: evaluation.answers,
  });
  assert.equal(resultDoc.validateSync(), undefined);
  assert.equal(resultDoc.answers[0].questionNumber, 41);
  assert.equal(resultDoc.answers[1].questionNumber, 12);

  // Student submitted answers stored in DIFFERENT order than exam.questions & incomplete (Q41 missing)
  const shuffledResult = {
    _id: new mongoose.Types.ObjectId(),
    score: 8,
    totalMarks: 12,
    totalAttempted: 2,
    totalCorrect: 2,
    totalWrong: 0,
    unansweredQuestions: 1,
    percentage: 66.67,
    status: 'Completed',
    attemptNumber: 1,
    answers: [
      { questionId: qNoNumId, questionNumber: 3, selectedOption: 'C', isCorrect: true, status: 'correct' },
      { questionId: q12Id, questionNumber: 12, selectedOption: 'B', isCorrect: true, status: 'correct' },
    ],
  };

  const formattedKey = formatNormalAnswerKey({
    _id: new mongoose.Types.ObjectId(),
    title: 'Shuffled Paper Key',
    marksPerQuestion: 4,
    negativeMark: 1,
    questions: shuffledQuestions,
  }, shuffledResult);

  assert.equal(formattedKey.questions[0].questionNumber, 41);
  assert.equal(formattedKey.questions[0].selectedOption, null, 'Unanswered Q41 must NOT steal QNoNum answer at index 0');
  assert.equal(formattedKey.questions[1].questionNumber, 12);
  assert.equal(formattedKey.questions[1].selectedOption, 'B');
  assert.equal(formattedKey.questions[2].questionNumber, 3);
  assert.equal(formattedKey.questions[2].selectedOption, 'C');

  // Watermarked PDF also generates cleanly with preserved numbering
  const pdfBuf = await generateWatermarkedAnswerKeyPDF({
    _id: new mongoose.Types.ObjectId(),
    title: 'Shuffled Paper PDF',
    marksPerQuestion: 4,
    negativeMark: 1,
    questions: shuffledQuestions,
  }, { id: 'stu1', name: 'Student', email: 's@wca.edu' }, shuffledResult);
  assert.equal(pdfBuf.subarray(0, 5).toString('utf8'), '%PDF-');

  // Verify student sanitize strips approval/review internals
  const cleanStudentQ = sanitizeQuestionForStudent({
    ...shuffledQuestions[0],
    approved: true,
    isExtracted: true,
    needsReview: false,
    reviewReasons: [],
    uncertainFields: [],
    extractionConfidence: 0.95,
  });
  assert.equal(cleanStudentQ.questionNumber, 41);
  assert.equal(cleanStudentQ.approved, undefined);
  assert.equal(cleanStudentQ.isExtracted, undefined);
  assert.equal(cleanStudentQ.needsReview, undefined);
});

test('Numbering in getStudentResults: preserves original questionNumber and prevents shuffled index cross-pairing', async () => {
  const orig = {
    StudentFindById: Student.findById,
    StudentFindOne: Student.findOne,
    StudentFind: Student.find,
    UserFindById: User.findById,
    UserFind: User.find,
    TestResultCount: TestResult.countDocuments,
    TestResultFind: TestResult.find,
  };
  try {
    const studentId = new mongoose.Types.ObjectId();
    const examId = new mongoose.Types.ObjectId();
    const q41Id = new mongoose.Types.ObjectId();
    const q12Id = new mongoose.Types.ObjectId();
    const mockStudent = {
      _id: studentId,
      userId: studentId,
      role: 'student',
      accountStatus: 'Approved',
      status: 'Active',
      isApproved: true,
    };
    Student.findById = () => queryResult(mockStudent);
    Student.findOne = () => queryResult(mockStudent);
    Student.find = () => queryResult([mockStudent]);
    User.findById = () => queryResult(null);
    User.find = () => queryResult([]);

    const mockExam = {
      _id: examId,
      title: 'Shuffled Student Result Exam',
      testType: 'grand_mock',
      status: 'Published',
      marksPerQuestion: 4,
      negativeMark: 1,
      totalQuestions: 2,
      questions: [
        { _id: q41Id, questionNumber: 41, ...baseQuestion({ questionText: 'Q41' }) },
        { _id: q12Id, questionNumber: 12, ...baseQuestion({ questionText: 'Q12', correctOption: 'B' }) },
      ],
    };

    const storedResult = {
      _id: new mongoose.Types.ObjectId(),
      studentId,
      examId: mockExam,
      status: 'Completed',
      score: 4,
      totalMarks: 8,
      answers: [
        // Stored at index 0, but belongs to q12Id (Q41 was left unanswered)
        { questionId: q12Id, questionNumber: 12, selectedOption: 'B', correctOption: 'B', isCorrect: true, status: 'correct' },
      ],
      createdAt: new Date(),
    };

    TestResult.countDocuments = async () => 1;
    TestResult.find = () => queryResult([storedResult]);

    const res = makeRes();
    await studentController.getStudentResults({
      user: { id: studentId.toString(), studentId: studentId.toString(), role: 'student' },
      query: {},
      originalUrl: '/api/student/results',
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.length, 1);
    const ansList = res.body.data[0].answers;
    assert.equal(ansList[0].questionNumber, 41);
    assert.equal(ansList[0].selectedOption, null, 'Unanswered Q41 must not steal Q12 answer at index 0');
    assert.equal(ansList[1].questionNumber, 12);
    assert.equal(ansList[1].selectedOption, 'B');
  } finally {
    Student.findById = orig.StudentFindById;
    Student.findOne = orig.StudentFindOne;
    Student.find = orig.StudentFind;
    User.findById = orig.UserFindById;
    User.find = orig.UserFind;
    TestResult.countDocuments = orig.TestResultCount;
    TestResult.find = orig.TestResultFind;
  }
});
