const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const { s3Client } = require('../config/s3');
const Exam = require('../models/Exam');
const Student = require('../models/Student');
const User = require('../models/User');
const TestResult = require('../src/common/models/testResult.model');
const {
  QUESTION_TYPES,
  normalizeQuestionType,
  mergeQuestionUpdate,
  validateAndSanitizeQuestion,
  getQuestionImageUrls,
  signQuestionMediaLinks,
  formatStructuredPromptLines,
} = require('../utils/examQuestionFormats');
const { signImagesDeep } = require('../utils/signResponseImages');
const {
  sanitizeQuestionForStudent,
  evaluateSubmittedAnswers,
} = require('../src/student/normalExamRules');
const {
  formatNormalAnswerKey,
  generateWatermarkedAnswerKeyPDF,
} = require('../src/student/answerKey.controller');
const examController = require('../controllers/examController');
const adminController = require('../src/admin/admin.controller');
const studentController = require('../src/student/student.controller');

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

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function buildLegacyQuestion(overrides = {}) {
  return {
    questionText: 'Which polychrest remedy has marked aggravation from 4 PM to 8 PM?',
    options: {
      A: 'Lycopodium clavatum',
      B: 'Pulsatilla nigricans',
      C: 'Sulphur',
      D: 'Arsenicum album',
    },
    correctOption: 'A',
    explanation: 'Lycopodium has characteristic 4-8 PM aggravation.',
    ...overrides,
  };
}

function buildSampleQuestionsForAllTypes() {
  return [
    buildLegacyQuestion(),
    {
      questionType: 'two_statement',
      questionText: 'Evaluate both statements below (temp >= 38.5°C):',
      questionData: {
        statement1: 'Bryonia alba pains are worse from least motion.',
        statement2: 'Rhus toxicodendron pains are better by continued motion.',
      },
      options: {
        A: 'Both Statement I and Statement II are true',
        B: 'Both Statement I and Statement II are false',
        C: 'Statement I is true, Statement II is false',
        D: 'Statement I is false, Statement II is true',
      },
      correctOption: 'A',
      subject: 'Materia Medica',
    },
    {
      questionType: 'assertion_reason',
      questionText: 'Given below are two statements: Assertion (A) and Reason (R).',
      questionData: {
        assertion: 'Lachesis mutus is prominently left-sided.',
        reason: 'Symptoms often progress from left to right.',
      },
      options: {
        A: 'Both A and R are true and R is the correct explanation of A',
        B: 'Both A and R are true but R is not the correct explanation of A',
        C: 'A is true but R is false',
        D: 'A is false but R is true',
      },
      correctOption: 'A',
    },
    {
      questionType: 'multiple_statement',
      questionText: 'Which statements about Aconitum napellus are correct?',
      questionData: {
        statements: [
          'Sudden, violent onset after exposure to dry cold wind',
          'Great fear, anxiety, and restlessness',
          'Thirstlessness in all stages of fever',
          'Predicts the exact hour of death',
        ],
      },
      options: {
        A: 'I, II and IV only',
        B: 'I and III only',
        C: 'II, III and IV only',
        D: 'I, II, III and IV',
      },
      correctOption: 'A',
    },
    {
      questionType: 'statement_assumption',
      questionText: 'Consider the statement and the following assumptions:',
      questionData: {
        mainStatement: 'Antimonium tartaricum is indicated in impending paralysis of lungs with coarse rattling.',
        subStatements: [
          { label: 'I', text: 'There is large accumulation of mucus with inability to expectorate.' },
          { label: 'II', text: 'Patient is drowsy and sweats passively.' },
        ],
      },
      options: {
        A: 'Only Assumption I is implicit',
        B: 'Only Assumption II is implicit',
        C: 'Both I and II are implicit',
        D: 'Neither I nor II is implicit',
      },
      correctOption: 'C',
    },
    {
      questionType: 'statement_conclusion',
      questionText: 'Consider the statement and decide which conclusions logically follow:',
      questionData: {
        mainStatement: 'Similia Similibus Curentur forms the fundamental therapeutic law of Homeopathy.',
        subStatements: [
          'Drug proving on healthy human beings is essential to know curative powers.',
          'Crude doses are always superior to potentized doses.',
        ],
      },
      options: {
        A: 'Only Conclusion I follows',
        B: 'Only Conclusion II follows',
        C: 'Both I and II follow',
        D: 'Neither I nor II follows',
      },
      correctOption: 'A',
    },
    {
      questionType: 'statement_argument',
      questionText: 'Evaluate the following statement and decide which argument is strong:',
      questionData: {
        mainStatement: 'Should single simple remedy prescription be emphasized over polypharmacy?',
        subStatements: [
          'Yes, Hahnemann taught single remedy allows clear observation of drug action.',
          'No, mixing multiple remedies saves case-taking effort.',
        ],
      },
      options: {
        A: 'Only Argument I is strong',
        B: 'Only Argument II is strong',
        C: 'Both arguments are strong',
        D: 'Neither argument is strong',
      },
      correctOption: 'A',
    },
    {
      questionType: 'clinical_case',
      questionText: 'Select the most similar constitutional remedy for this case.',
      questionData: {
        caseDescription: 'A 32-year-old lean teacher presents with recurrent acid reflux after suppressed skin eruption, burning soles uncovered at night, and aversion to bathing.',
        patientMeta: { age: '32y', sex: 'Male', miasm: 'Psora' },
        attachments: [
          { url: 'https://cdn.example.com/cases/case-1.png', caption: 'Palmar erythema photo' },
        ],
      },
      options: {
        A: 'Sulphur',
        B: 'Nux vomica',
        C: 'Sepia',
        D: 'Graphites',
      },
      correctOption: 'A',
      chapter: 'Polychrests',
      topic: 'Skin & GIT',
    },
    {
      questionType: 'image_based',
      questionText: 'Identify the plant source shown and matching option image.',
      imageUrl: 'https://cdn.example.com/herbs/belladonna.jpg',
      imageCaption: 'Solanaceae specimen with shiny black berry',
      optionImages: {
        A: { url: 'https://cdn.example.com/opts/bell-leaf.jpg', caption: 'Belladonna leaf' },
        B: { url: 'https://cdn.example.com/opts/aconite-leaf.jpg', caption: 'Aconite leaf' },
      },
      options: {
        A: 'Atropa belladonna',
        B: 'Aconitum napellus',
        C: 'Hyoscyamus niger',
        D: 'Stramonium',
      },
      correctOption: 'A',
      questionNumber: 9,
    },
  ];
}

test('Exam & TestResult Mongoose schemas preserve backward compatibility and validate all 9 types', () => {
  assert.equal(QUESTION_TYPES.length, 9);

  const legacyDoc = new Exam({
    title: 'Legacy Grand Mock',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 1,
    questions: [buildLegacyQuestion()],
  });
  assert.equal(legacyDoc.validateSync(), undefined);
  assert.equal(legacyDoc.questions[0].questionType, 'standard_mcq');
  assert.equal(legacyDoc.questions[0].questionData, null);
  assert.equal(legacyDoc.questions[0].optionImages, null);

  const sanitizedAll = buildSampleQuestionsForAllTypes().map((q, idx) => {
    const res = validateAndSanitizeQuestion(q, idx);
    assert.equal(res.valid, true, res.error);
    return res.question;
  });

  const structuredExam = new Exam({
    title: 'AIAPGET Advanced Formats Mock',
    testType: 'grand_mock',
    durationMinutes: 90,
    marksPerQuestion: 4,
    totalQuestions: sanitizedAll.length,
    questions: sanitizedAll,
  });
  assert.equal(structuredExam.validateSync(), undefined);
  assert.equal(structuredExam.questions.length, 9);

  const invalidTypeExam = new Exam({
    title: 'Invalid Type Test',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 1,
    questions: [buildLegacyQuestion({ questionType: 'essay_long_form' })],
  });
  assert.ok(invalidTypeExam.validateSync());

  const resultDoc = new TestResult({
    studentId: new mongoose.Types.ObjectId(),
    examId: structuredExam._id,
    answers: [
      {
        questionType: 'assertion_reason',
        questionData: { assertion: 'A1', reason: 'R1' },
        selectedOption: 'A',
        correctOption: 'A',
        isCorrect: true,
        status: 'correct',
      },
    ],
  });
  assert.equal(resultDoc.validateSync(), undefined);
});

test('Exact content preservation: rejects blank options, rejects caption fallback, rejects blank questionText, and preserves formatting', () => {
  assert.equal(normalizeQuestionType(undefined), 'standard_mcq');
  assert.equal(normalizeQuestionType('two-statements'), 'two_statement');
  assert.equal(normalizeQuestionType('Assertion and Reason'), 'assertion_reason');
  assert.equal(normalizeQuestionType('unknown_type'), null);

  // Empty questionText on assertion_reason MUST fail (no silent DEFAULT_PROMPTS replacement)
  const emptyPromptAR = validateAndSanitizeQuestion({
    questionType: 'assertion_reason',
    questionText: '   ',
    assertion: 'Arsenicum has midnight aggravation.',
    reason: 'Restlessness drives patient from bed to bed.',
    options: { A: 'Both true, R explains A', B: 'Both true', C: 'A true', D: 'A false' },
    correctOption: 'A',
  }, 0);
  assert.equal(emptyPromptAR.valid, false);
  assert.match(emptyPromptAR.error, /missing a valid questionText/i);

  // Missing questionText on clinical_case MUST fail
  const missingPromptCase = validateAndSanitizeQuestion({
    questionType: 'clinical_case',
    caseDescription: 'Acute high fever at 104°F with red face.',
    options: { A: 'Belladonna', B: 'Bryonia', C: 'Aconite', D: 'Gelsemium' },
    correctOption: 'A',
  }, 0);
  assert.equal(missingPromptCase.valid, false);
  assert.match(missingPromptCase.error, /missing a valid questionText/i);

  // Blank option text MUST fail even when optionImages[opt] has URL and caption
  const blankOptionWithCaption = validateAndSanitizeQuestion({
    questionType: 'image_based',
    questionText: 'Identify option A:',
    imageUrl: 'https://cdn.example.com/herbs/main.jpg',
    optionImages: {
      A: { url: 'https://cdn.example.com/opts/a.jpg', caption: 'Belladonna caption' },
      B: { url: 'https://cdn.example.com/opts/b.jpg' },
    },
    options: {
      A: '',
      B: 'Aconitum',
      C: 'Hyoscyamus',
      D: 'Stramonium',
    },
    correctOption: 'A',
  }, 0);
  assert.equal(blankOptionWithCaption.valid, false);
  assert.match(blankOptionWithCaption.error, /missing option A/i);

  // Blank option without caption MUST fail (never fabricated into 'Option B')
  const blankOptionNoCaption = validateAndSanitizeQuestion({
    questionType: 'image_based',
    questionText: 'Identify option B:',
    optionImages: {
      B: { url: 'https://cdn.example.com/opts/b.jpg' },
    },
    options: {
      A: 'Belladonna',
      B: '  ',
      C: 'Hyoscyamus',
      D: 'Stramonium',
    },
    correctOption: 'A',
  }, 0);
  assert.equal(blankOptionNoCaption.valid, false);
  assert.match(blankOptionNoCaption.error, /missing option B/i);

  // Valid image_based keeps exact option text and separate caption intact
  const validImg = validateAndSanitizeQuestion(buildSampleQuestionsForAllTypes()[8], 8);
  assert.equal(validImg.valid, true);
  assert.equal(validImg.question.options.A, 'Atropa belladonna');
  assert.equal(validImg.question.optionImages.A.caption, 'Belladonna leaf');

  // Statement order, special characters, and explicit numbering survive untouched
  const specialMulti = validateAndSanitizeQuestion({
    questionType: 'multiple_statement',
    questionText: 'Consider 1) Hahnemann §153 & "peculiar" signs (>= 39.5°C):',
    questionData: {
      statements: [
        { label: 'IV', text: 'Marked aggravation 4–8 PM; µg dosing.' },
        { label: 'II', text: 'Line 1\nLine 2 indented note' },
      ],
    },
    options: { A: 'IV only', B: 'II only', C: 'Both IV & II', D: 'None' },
    correctOption: 'C',
  }, 0);
  assert.equal(specialMulti.valid, true);
  assert.equal(specialMulti.question.questionText, 'Consider 1) Hahnemann §153 & "peculiar" signs (>= 39.5°C):');
  assert.deepEqual(specialMulti.question.questionData.statements, [
    { label: 'IV', text: 'Marked aggravation 4–8 PM; µg dosing.' },
    { label: 'II', text: 'Line 1\nLine 2 indented note' },
  ]);

  // Required structured fields & invalid type errors
  assert.equal(validateAndSanitizeQuestion({
    questionType: 'two_statement',
    questionText: 'Check statements',
    questionData: { statement1: 'Only one' },
    options: { A: '1', B: '2', C: '3', D: '4' },
    correctOption: 'A',
  }, 0).valid, false);

  assert.equal(validateAndSanitizeQuestion({
    questionType: 'multiple_statement',
    questionText: 'Select',
    questionData: { statements: ['Only one statement'] },
    options: { A: '1', B: '2', C: '3', D: '4' },
    correctOption: 'A',
  }, 0).valid, false);

  assert.equal(validateAndSanitizeQuestion({
    questionType: 'clinical_case',
    questionText: 'Diagnosis?',
    questionData: {},
    options: { A: '1', B: '2', C: '3', D: '4' },
    correctOption: 'A',
  }, 0).valid, false);

  assert.equal(validateAndSanitizeQuestion({
    questionType: 'image_based',
    questionText: 'Observe image',
    options: { A: '1', B: '2', C: '3', D: '4' },
    correctOption: 'A',
  }, 0).valid, false);

  assert.equal(validateAndSanitizeQuestion(buildLegacyQuestion({ questionType: 'invalid_format' }), 0).valid, false);
});

test('Partial structured-question updates preserve untouched fields and prioritize top-level aliases over stale questionData', async () => {
  const clinicalExisting = {
    questionType: 'clinical_case',
    questionText: 'Select remedy for case:',
    imageUrl: 'https://cdn.example.com/cases/main.png',
    imageCaption: 'Initial caption',
    questionData: {
      caseDescription: 'Old vignette',
      patientMeta: { age: '32y', sex: 'Male' },
      attachments: [{ url: 'https://cdn.example.com/cases/att1.png', caption: 'Att 1' }],
    },
    options: { A: 'Sulphur', B: 'Nux', C: 'Sepia', D: 'Puls' },
    correctOption: 'A',
  };

  // 1. Direct merge helper: top-level alias overrides stale questionData while keeping patientMeta & attachments
  const topMerged = mergeQuestionUpdate(clinicalExisting, { caseDescription: 'Updated clinical vignette' });
  const topValidated = validateAndSanitizeQuestion(topMerged, 0);
  assert.equal(topValidated.valid, true, topValidated.error);
  assert.equal(topValidated.question.questionData.caseDescription, 'Updated clinical vignette');
  assert.deepEqual(topValidated.question.questionData.patientMeta, { age: '32y', sex: 'Male' });
  assert.equal(topValidated.question.questionData.attachments[0].url, 'https://cdn.example.com/cases/att1.png');
  assert.equal(topValidated.question.imageCaption, 'Initial caption');

  // 2. Partial questionData update preserves untouched nested fields
  const partialMerged = mergeQuestionUpdate(clinicalExisting, {
    questionData: { caseDescription: 'Partial questionData vignette' },
  });
  const partialValidated = validateAndSanitizeQuestion(partialMerged, 0);
  assert.equal(partialValidated.valid, true, partialValidated.error);
  assert.equal(partialValidated.question.questionData.caseDescription, 'Partial questionData vignette');
  assert.deepEqual(partialValidated.question.questionData.patientMeta, { age: '32y', sex: 'Male' });
  assert.equal(partialValidated.question.questionData.attachments.length, 1);

  // 3. Controller updateQuestionInExam (both top-level alias & complete questionData updates)
  const examId = new mongoose.Types.ObjectId();
  const qId = new mongoose.Types.ObjectId();

  const mockExamDoc = new Exam({
    _id: examId,
    title: 'Partial Update Controller Test',
    testType: 'grand_mock',
    durationMinutes: 60,
    marksPerQuestion: 4,
    totalQuestions: 1,
    questions: [
      {
        _id: qId,
        ...validateAndSanitizeQuestion(buildSampleQuestionsForAllTypes()[1], 0).question,
      },
    ],
  });
  mockExamDoc.save = async () => mockExamDoc;

  const origFindById = Exam.findById;
  Exam.findById = async () => mockExamDoc;

  try {
    // Partial top-level statement1 update via examController
    const res1 = makeRes();
    await examController.updateQuestionInExam({
      params: { id: String(examId), questionId: String(qId) },
      user: { role: 'admin' },
      body: { statement1: 'Updated Statement I via top-level alias.' },
    }, res1);
    assert.equal(res1.statusCode, 200);
    assert.equal(mockExamDoc.questions[0].questionData.statement1, 'Updated Statement I via top-level alias.');
    assert.equal(mockExamDoc.questions[0].questionData.statement2, 'Rhus toxicodendron pains are better by continued motion.');
    assert.equal(mockExamDoc.questions[0].subject, 'Materia Medica');

    // Complete questionData update via adminController
    const res2 = makeRes();
    await adminController.updateQuestionInExam({
      params: { id: String(examId), questionId: String(qId) },
      user: { role: 'admin' },
      body: {
        questionType: 'two_statement',
        questionText: 'Re-evaluated statements:',
        questionData: {
          statement1: 'Complete new Statement I.',
          statement2: 'Complete new Statement II.',
        },
        options: { A: '1', B: '2', C: '3', D: '4' },
        correctOption: 'B',
      },
    }, res2);
    assert.equal(res2.statusCode, 200);
    assert.equal(mockExamDoc.questions[0].questionData.statement1, 'Complete new Statement I.');
    assert.equal(mockExamDoc.questions[0].questionData.statement2, 'Complete new Statement II.');
    assert.equal(mockExamDoc.questions[0].correctOption, 'B');
  } finally {
    Exam.findById = origFindById;
  }
});

test('signQuestionMediaLinks & signImagesDeep handle S3 URLs, bare nested S3 keys, Cloudinary URLs, and public URLs', async (t) => {
  withSyntheticS3Credentials(t);

  const sample = validateAndSanitizeQuestion(buildSampleQuestionsForAllTypes()[8], 0).question;
  const clinical = validateAndSanitizeQuestion(buildSampleQuestionsForAllTypes()[7], 1).question;

  assert.deepEqual(getQuestionImageUrls(sample), [
    'https://cdn.example.com/herbs/belladonna.jpg',
    'https://cdn.example.com/opts/bell-leaf.jpg',
    'https://cdn.example.com/opts/aconite-leaf.jpg',
  ]);
  assert.deepEqual(getQuestionImageUrls(clinical), [
    'https://cdn.example.com/cases/case-1.png',
  ]);

  const signer = async (url) => `${url}?signed=1`;
  const signedImg = await signQuestionMediaLinks(sample, signer);
  assert.equal(signedImg.imageUrl, 'https://cdn.example.com/herbs/belladonna.jpg?signed=1');
  assert.equal(signedImg.optionImages.A.url, 'https://cdn.example.com/opts/bell-leaf.jpg?signed=1');

  // Bare S3 keys in supported nested fields under signImagesDeep (student viewer) vs Cloudinary & external URLs
  process.env.MEDIA_PROXY_SECRET = 'test-secret';
  const bareA = 'grand_mock_questions/1794890729200-a.png';
  const bareB = 'images/1794890729200-b.webp';
  const bareAtt = 'grand_mock_questions/1794890729200-case.jpg';
  const cloudinaryUrl = 'https://res.cloudinary.com/vadgpisw/image/upload/v1/remedies/pulsatilla.jpg';
  const externalPublicUrl = 'https://example.org/public/chart.png';

  const deepInput = {
    questionType: 'image_based',
    imageUrl: cloudinaryUrl,
    optionImages: {
      A: { url: bareA, caption: 'Keep caption text' },
      B: bareB,
      C: { url: cloudinaryUrl, caption: 'Cloudinary' },
      D: { url: externalPublicUrl, caption: 'Public' },
    },
    questionData: {
      attachments: [
        { url: bareAtt, caption: 'Clinical lesion' },
        { url: externalPublicUrl, caption: 'External ref' },
      ],
    },
  };

  const studentSigned = await signImagesDeep(deepInput, { role: 'student' });
  assert.equal(studentSigned.imageUrl, cloudinaryUrl, 'Cloudinary URL remains intact');
  assert.ok(studentSigned.optionImages.A.url.includes('X-Amz-Signature='), 'Bare S3 key in optionImages.A.url signed');
  assert.equal(studentSigned.optionImages.A.caption, 'Keep caption text');
  assert.ok(studentSigned.optionImages.B.includes('X-Amz-Signature='), 'Bare S3 string in optionImages.B signed');
  assert.equal(studentSigned.optionImages.C.url, cloudinaryUrl, 'Cloudinary option image untouched');
  assert.equal(studentSigned.optionImages.D.url, externalPublicUrl, 'External public URL untouched');
  assert.ok(studentSigned.questionData.attachments[0].url.includes('X-Amz-Signature='), 'Bare S3 key in attachments signed');
  assert.equal(studentSigned.questionData.attachments[1].url, externalPublicUrl);

  const adminSigned = await signImagesDeep(deepInput, { role: 'admin' });
  assert.ok(adminSigned.optionImages.A.url.includes('/api/media/image?key='), 'Admin gets proxy link for nested bare S3 key');
  assert.ok(adminSigned.questionData.attachments[0].url.includes('/api/media/image?key='), 'Admin gets proxy link for attachment bare key');
  assert.equal(adminSigned.optionImages.C.url, cloudinaryUrl);
});

test('Student results protect In Progress attempts from leaking answer keys and return completed results with signed media', async (t) => {
  withSyntheticS3Credentials(t);

  const orig = {
    ExamFindById: Exam.findById,
    StudentFindById: Student.findById,
    StudentFindOne: Student.findOne,
    StudentFind: Student.find,
    UserFindById: User.findById,
    UserFind: User.find,
    TestResultCount: TestResult.countDocuments,
    TestResultFind: TestResult.find,
    TestResultFindOne: TestResult.findOne,
    TestResultCreate: TestResult.create,
  };
  t.after(() => {
    Exam.findById = orig.ExamFindById;
    Student.findById = orig.StudentFindById;
    Student.findOne = orig.StudentFindOne;
    Student.find = orig.StudentFind;
    User.findById = orig.UserFindById;
    User.find = orig.UserFind;
    TestResult.countDocuments = orig.TestResultCount;
    TestResult.find = orig.TestResultFind;
    TestResult.findOne = orig.TestResultFindOne;
    TestResult.create = orig.TestResultCreate;
  });

  const studentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const qId = new mongoose.Types.ObjectId();
  const mockStudent = {
    _id: studentId,
    userId: studentId,
    role: 'student',
    accountStatus: 'Approved',
    status: 'Active',
    isApproved: true,
  };
  const s3Primary = 'grand_mock_questions/1791350500726-main.png';
  const s3OptA = 'grand_mock_questions/1791350500726-opt-a.png';
  const s3Att = 'grand_mock_questions/1791350500726-case-att.png';

  const mockExam = {
    _id: examId,
    title: 'Clinical Security Exam',
    testType: 'grand_mock',
    status: 'Published',
    durationMinutes: 60,
    marksPerQuestion: 4,
    negativeMark: 1,
    totalQuestions: 1,
    questions: [
      {
        _id: qId,
        questionType: 'clinical_case',
        questionText: 'Select remedy:',
        imageUrl: s3Primary,
        optionImages: { A: { url: s3OptA, caption: 'Lesion A' } },
        questionData: {
          caseDescription: 'Case details',
          attachments: [{ url: s3Att, caption: 'Biopsy' }],
        },
        options: { A: 'Sulphur', B: 'Bryonia', C: 'Silicea', D: 'Hepar' },
        correctOption: 'A',
        explanation: 'Characteristic Sulphur picture.',
        needsReview: true,
        reviewReasons: ['ocr_low_conf'],
        extractionConfidence: 0.65,
        uncertainFields: ['correctOption'],
      },
    ],
  };

  const resultsDb = [];
  Student.findById = () => queryResult(mockStudent);
  Student.findOne = () => queryResult(mockStudent);
  Student.find = () => queryResult([mockStudent]);
  User.findById = () => queryResult(null);
  User.find = () => queryResult([]);
  Exam.findById = () => queryResult(mockExam);
  TestResult.create = async (doc) => {
    const created = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...doc };
    resultsDb.push(created);
    return created;
  };
  TestResult.findOne = (filter = {}) => {
    const statuses = filter?.status?.$in || (filter?.status ? [filter.status] : null);
    const match = resultsDb.find((r) => (!statuses || statuses.includes(r.status)));
    return queryResult(match || null);
  };
  TestResult.countDocuments = async (filter = {}) => {
    const statuses = filter?.status?.$in || (filter?.status ? [filter.status] : null);
    return resultsDb.filter((r) => (!statuses || statuses.includes(r.status))).length;
  };
  TestResult.find = (filter = {}) => {
    const statuses = filter?.status?.$in || (filter?.status ? [filter.status] : null);
    const list = resultsDb
      .filter((r) => (!statuses || statuses.includes(r.status)))
      .map((r) => ({ ...r, examId: mockExam }));
    return queryResult(list);
  };

  const user = { id: studentId.toString(), studentId: studentId.toString(), role: 'student' };

  // 1. Start exam -> creates In Progress attempt; questions must strip correctOption & review flags, sign media
  const startRes = makeRes();
  await studentController.startExam({ params: { id: String(examId) }, user, query: {}, body: {} }, startRes);
  assert.equal(startRes.statusCode, 200);
  const startQ = startRes.body.data.questions[0];
  assert.equal(startQ.correctOption, undefined);
  assert.equal(startQ.explanation, undefined);
  assert.equal(startQ.needsReview, undefined);
  assert.ok(startQ.imageUrl.includes('X-Amz-Signature='), 'startExam signs primary image');
  assert.ok(startQ.optionImages.A.url.includes('X-Amz-Signature='), 'startExam signs optionImages');
  assert.ok(startQ.questionData.attachments[0].url.includes('X-Amz-Signature='), 'startExam signs attachments');

  // 2. Request getStudentResults BEFORE submission -> In Progress attempt MUST NOT expose answer key or questions
  const preSubmitRes = makeRes();
  await studentController.getStudentResults({ user, query: {}, originalUrl: '/api/student/results' }, preSubmitRes);
  assert.equal(preSubmitRes.statusCode, 200);
  assert.equal(preSubmitRes.body.count, 0);
  assert.equal(preSubmitRes.body.data.length, 0);

  // 3. Even if another student's completed result were in list, ownership filter blocks it
  resultsDb.push({
    _id: new mongoose.Types.ObjectId(),
    studentId: new mongoose.Types.ObjectId(),
    examId,
    status: 'Completed',
    score: 4,
    answers: [],
    createdAt: new Date(),
  });
  const crossStudentRes = makeRes();
  await studentController.getStudentResults({ user, query: {}, originalUrl: '/api/student/results' }, crossStudentRes);
  assert.equal(crossStudentRes.body.data.length, 0);

  // 4. Legitimate Completed result is returned with signed media and without internal review flags
  resultsDb.push({
    _id: new mongoose.Types.ObjectId(),
    studentId,
    examId,
    status: 'Completed',
    attemptNumber: 1,
    score: 4,
    totalMarks: 4,
    answers: [{ questionId: qId, selectedOption: 'A', correctOption: 'A', isCorrect: true, status: 'correct' }],
    createdAt: new Date(),
  });
  const completedRes = makeRes();
  await studentController.getStudentResults({ user, query: {}, originalUrl: '/api/student/results' }, completedRes);
  assert.equal(completedRes.statusCode, 200);
  assert.equal(completedRes.body.data.length, 1);
  const returnedResult = completedRes.body.data[0];
  assert.ok(returnedResult.answers[0].imageUrl.includes('X-Amz-Signature='));
  assert.ok(returnedResult.answers[0].optionImages.A.url.includes('X-Amz-Signature='));
  assert.ok(returnedResult.answers[0].questionData.attachments[0].url.includes('X-Amz-Signature='));
  assert.equal(returnedResult.examId.questions[0].correctOption, 'A');
  assert.equal(returnedResult.examId.questions[0].needsReview, undefined);
});

test('submitExam signs nested question media in returned answers and examInfo while keeping Standard MCQ scoring', async (t) => {
  withSyntheticS3Credentials(t);

  const orig = {
    ExamFindById: Exam.findById,
    StudentFindById: Student.findById,
    StudentFindOne: Student.findOne,
    StudentFind: Student.find,
    UserFindById: User.findById,
    UserFind: User.find,
    TestResultFind: TestResult.find,
    TestResultFindOneAndUpdate: TestResult.findOneAndUpdate,
  };
  t.after(() => {
    Exam.findById = orig.ExamFindById;
    Student.findById = orig.StudentFindById;
    Student.findOne = orig.StudentFindOne;
    Student.find = orig.StudentFind;
    User.findById = orig.UserFindById;
    User.find = orig.UserFind;
    TestResult.find = orig.TestResultFind;
    TestResult.findOneAndUpdate = orig.TestResultFindOneAndUpdate;
  });

  const studentId = new mongoose.Types.ObjectId();
  const examId = new mongoose.Types.ObjectId();
  const q1Id = new mongoose.Types.ObjectId();
  const q2Id = new mongoose.Types.ObjectId();
  const attemptId = new mongoose.Types.ObjectId();

  const mockStudent = {
    _id: studentId,
    userId: studentId,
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
    title: 'Mixed Format Media Submit Test',
    testType: 'grand_mock',
    status: 'Published',
    marksPerQuestion: 4,
    negativeMark: 1,
    totalQuestions: 2,
    questions: [
      {
        _id: q1Id,
        questionType: 'standard_mcq',
        questionText: 'Standard Q1?',
        options: { A: 'One', B: 'Two', C: 'Three', D: 'Four' },
        correctOption: 'A',
      },
      {
        _id: q2Id,
        questionType: 'image_based',
        questionText: 'Identify image & attachment:',
        imageUrl: 'grand_mock_questions/1791350500726-q2-main.png',
        optionImages: {
          A: { url: 'grand_mock_questions/1791350500726-q2-opt-a.png', caption: 'Opt A' },
          B: { url: 'https://res.cloudinary.com/vadgpisw/image/upload/v1/demo.png', caption: 'Cloud' },
        },
        questionData: {
          attachments: [{ url: 'grand_mock_questions/1791350500726-q2-att.jpg', caption: 'Detail' }],
        },
        options: { A: 'Alpha', B: 'Beta', C: 'Gamma', D: 'Delta' },
        correctOption: 'B',
      },
    ],
  };
  Exam.findById = () => queryResult(mockExam);
  TestResult.find = () => queryResult([{ _id: attemptId, status: 'In Progress', studentId, attemptNumber: 1 }]);
  TestResult.findOneAndUpdate = async (_filter, update) => ({
    _id: attemptId,
    ...update.$set,
    createdAt: new Date(),
  });

  const submitRes = makeRes();
  await studentController.submitExam({
    params: { id: String(examId) },
    user: { id: studentId.toString(), studentId: studentId.toString(), role: 'student' },
    body: {
      answers: [
        { questionId: String(q1Id), selectedOption: 'A' }, // +4
        { questionId: String(q2Id), selectedOption: 'A' }, // -1
      ],
    },
  }, submitRes);

  assert.equal(submitRes.statusCode, 201);
  assert.equal(submitRes.body.data.score, 3);
  assert.equal(submitRes.body.data.totalCorrect, 1);
  assert.equal(submitRes.body.data.totalWrong, 1);

  const submittedQ2Ans = submitRes.body.data.answers[1];
  assert.ok(submittedQ2Ans.imageUrl.includes('X-Amz-Signature='), 'submitExam answers[1].imageUrl must be signed');
  assert.ok(submittedQ2Ans.optionImages.A.url.includes('X-Amz-Signature='), 'submitExam answers[1].optionImages.A.url must be signed');
  assert.equal(submittedQ2Ans.optionImages.B.url, 'https://res.cloudinary.com/vadgpisw/image/upload/v1/demo.png');
  assert.ok(submittedQ2Ans.questionData.attachments[0].url.includes('X-Amz-Signature='), 'submitExam answers[1].attachments[0].url must be signed');
});

test('sanitizeQuestionForStudent & evaluateSubmittedAnswers handle mixed formats and Standard MCQ scoring', () => {
  const preparedQuestions = buildSampleQuestionsForAllTypes().map((raw, idx) => ({
    _id: new mongoose.Types.ObjectId(),
    ...validateAndSanitizeQuestion(raw, idx).question,
    needsReview: true,
    reviewReasons: ['low_ocr_confidence'],
    extractionConfidence: 0.72,
    uncertainFields: ['correctOption'],
  }));

  for (const q of preparedQuestions) {
    const clean = sanitizeQuestionForStudent(q);
    assert.equal(clean.correctOption, undefined);
    assert.equal(clean.explanation, undefined);
    assert.equal(clean.needsReview, undefined);
    assert.equal(clean.reviewReasons, undefined);
    assert.equal(clean.extractionConfidence, undefined);
    assert.equal(clean.uncertainFields, undefined);
    assert.equal(clean.questionType, q.questionType);
  }

  const submitted = [
    { questionId: String(preparedQuestions[0]._id), selectedOption: 'A' }, // correct
    { questionId: String(preparedQuestions[1]._id), selectedOption: 'A' }, // correct
    { questionId: String(preparedQuestions[2]._id), selectedOption: 'B' }, // wrong
    { questionId: String(preparedQuestions[3]._id), selectedOption: 'A' }, // correct
    { questionId: String(preparedQuestions[7]._id), selectedOption: 'A' }, // correct
    { questionId: String(preparedQuestions[8]._id), selectedOption: 'A' }, // correct
  ];

  const evaluation = evaluateSubmittedAnswers(
    preparedQuestions,
    submitted,
    4,
    1,
    (val) => String(val).trim().toUpperCase()
  );

  assert.equal(evaluation.totalQuestions, 9);
  assert.equal(evaluation.totalAttempted, 6);
  assert.equal(evaluation.totalCorrect, 5);
  assert.equal(evaluation.totalWrong, 1);
  assert.equal(evaluation.unansweredQuestions, 3);
  assert.equal(evaluation.positiveMarks, 20);
  assert.equal(evaluation.negativeMarks, 1);
  assert.equal(evaluation.score, 19);
  assert.equal(evaluation.answers[2].questionType, 'assertion_reason');
  assert.equal(evaluation.answers[7].questionType, 'clinical_case');
  assert.equal(evaluation.answers[8].optionImages.A.caption, 'Belladonna leaf');
});

test('formatNormalAnswerKey & generateWatermarkedAnswerKeyPDF handle legacy + all 9 structured formats', async () => {
  const questions = buildSampleQuestionsForAllTypes().map((raw, idx) => ({
    _id: new mongoose.Types.ObjectId(),
    ...validateAndSanitizeQuestion(raw, idx).question,
  }));

  const examObj = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Comprehensive Structured Key',
    testType: 'grand_mock',
    durationMinutes: 90,
    marksPerQuestion: 4,
    negativeMark: 1,
    questions,
  };

  const resultObj = {
    _id: new mongoose.Types.ObjectId(),
    score: 12,
    totalMarks: 36,
    totalAttempted: 4,
    totalCorrect: 3,
    totalWrong: 0,
    unansweredQuestions: 5,
    percentage: 33.33,
    status: 'Completed',
    attemptNumber: 1,
    answers: [
      { questionId: questions[0]._id, selectedOption: 'A', isCorrect: true, status: 'correct' },
      { questionId: questions[2]._id, selectedOption: 'A', isCorrect: true, status: 'correct' },
      { questionId: questions[7]._id, selectedOption: 'A', isCorrect: true, status: 'correct' },
    ],
  };

  const formatted = formatNormalAnswerKey(examObj, resultObj);
  assert.equal(formatted.questions.length, 9);
  assert.equal(formatted.questions[0].questionType, 'standard_mcq');
  assert.equal(formatted.questions[2].questionType, 'assertion_reason');
  assert.equal(formatted.questions[7].questionData.patientMeta.miasm, 'Psora');
  assert.equal(formatted.questions[8].optionImages.A.url, 'https://cdn.example.com/opts/bell-leaf.jpg');

  const lines = formatStructuredPromptLines(questions[4]);
  assert.ok(lines.some((l) => l.includes('Statement: Antimonium tartaricum')));
  assert.ok(lines.some((l) => l.includes('Assumptions:')));
  assert.ok(lines.some((l) => l.includes('I. There is large accumulation')));

  const pdfBuffer = await generateWatermarkedAnswerKeyPDF(
    examObj,
    { id: 'stu1', name: 'Dr. Test', email: 'test@wca.edu' },
    resultObj
  );
  assert.ok(Buffer.isBuffer(pdfBuffer));
  assert.equal(pdfBuffer.subarray(0, 5).toString('utf8'), '%PDF-');
  assert.ok(pdfBuffer.length > 1500);
});
