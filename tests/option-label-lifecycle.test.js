const test = require('node:test');
const assert = require('node:assert/strict');
const Exam = require('../models/Exam');
const {
  validateAndSanitizeQuestion,
  mergeQuestionUpdate,
  applyValidatedQuestionToSubDoc,
} = require('../utils/examQuestionFormats');
const {
  sanitizeQuestionForStudent,
  evaluateSubmittedAnswers,
} = require('../src/student/normalExamRules');
const { formatNormalAnswerKey } = require('../src/student/answerKey.controller');

test('Numeric option labels survive validation, merge, subdoc apply, active exam, scoring, and answer key', () => {
  const raw = {
    questionType: 'standard_mcq',
    questionText: 'Capital of India?',
    options: { A: 'Mumbai', B: 'New Delhi', C: 'Kolkata', D: 'Chennai' },
    optionLabels: { A: '1', B: '2', C: '3', D: '4' },
    optionLabelStyle: 'numeric',
    correctOption: 'B',
    explanation: 'New Delhi is the capital.',
  };

  const v = validateAndSanitizeQuestion(raw, 0);
  assert.equal(v.valid, true);
  assert.deepEqual(v.question.optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(v.question.optionLabelStyle, 'numeric');

  const merged = mergeQuestionUpdate(v.question, { questionText: 'Updated Capital of India?' });
  assert.deepEqual(merged.optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(merged.optionLabelStyle, 'numeric');

  const subDoc = {};
  applyValidatedQuestionToSubDoc(subDoc, v.question);
  assert.deepEqual(subDoc.optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(subDoc.optionLabelStyle, 'numeric');

  // Active exam sanitization preserves optionLabels/optionLabelStyle and strips correctOption
  const activeQ = sanitizeQuestionForStudent({ _id: 'q1', ...subDoc });
  assert.deepEqual(activeQ.optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(activeQ.optionLabelStyle, 'numeric');
  assert.equal(activeQ.correctOption, undefined);
  assert.equal(activeQ.explanation, undefined);

  // Scoring uses canonical A-D
  const evalRes = evaluateSubmittedAnswers(
    [{ _id: 'q1', ...subDoc }],
    [{ questionId: 'q1', selectedOption: 'B' }],
    4,
    1,
    (v) => String(v || '').trim().toUpperCase()
  );
  assert.equal(evalRes.totalCorrect, 1);
  assert.equal(evalRes.score, 4);
  assert.deepEqual(evalRes.answers[0].optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(evalRes.answers[0].optionLabelStyle, 'numeric');

  // Answer key preserves optionLabels/optionLabelStyle
  const ak = formatNormalAnswerKey(
    { questions: [{ _id: 'q1', ...subDoc }], marksPerQuestion: 4, negativeMark: 1 },
    { answers: [{ questionId: 'q1', selectedOption: 'B', isCorrect: true }] }
  );
  assert.deepEqual(ak.questions[0].optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(ak.questions[0].optionLabelStyle, 'numeric');
});

test('Roman option labels survive validation and schema', () => {
  const v = validateAndSanitizeQuestion({
    questionType: 'standard_mcq',
    questionText: 'Capital of Japan?',
    options: { A: 'Seoul', B: 'Tokyo', C: 'Beijing', D: 'Bangkok' },
    optionLabels: { A: 'i', B: 'ii', C: 'iii', D: 'iv' },
    optionLabelStyle: 'roman',
    correctOption: 'B',
  }, 0);
  assert.equal(v.valid, true);
  assert.deepEqual(v.question.optionLabels, { A: 'i', B: 'ii', C: 'iii', D: 'iv' });
  assert.equal(v.question.optionLabelStyle, 'roman');
  assert.ok(Exam.schema.path('questions').schema.path('optionLabels'));
  assert.ok(Exam.schema.path('questions').schema.path('optionLabelStyle'));
});

test('Manual questions without optionLabels remain compatible', () => {
  const v = validateAndSanitizeQuestion({
    questionType: 'standard_mcq',
    questionText: 'Manual question?',
    options: { A: 'Opt A', B: 'Opt B', C: 'Opt C', D: 'Opt D' },
    correctOption: 'A',
  }, 0);
  assert.equal(v.valid, true);
  assert.equal(v.question.optionLabels, null);
  assert.equal(v.question.optionLabelStyle, null);
});
