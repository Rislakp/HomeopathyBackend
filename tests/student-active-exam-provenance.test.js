const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Exam = require('../models/Exam');
const { startExam } = require('../src/student/student.controller');

test('active exam start response strips provenance recursively and retains legitimate question content', async (t) => {
  const originalFindById = Exam.findById;
  const question = {
    _id: new mongoose.Types.ObjectId(),
    questionType: 'clinical_case',
    questionText: 'Keep the clinical question',
    options: { A: 'First option', B: 'Second option' },
    imageUrl: 'https://example.invalid/question.png',
    imageCaption: 'Retain image caption',
    passage: 'Retain passage',
    questionData: {
      caseDescription: 'Retain case detail',
      extractionSessionId: 'session-secret',
      attachments: [{
        url: 'https://example.invalid/case.png',
        caption: 'Retain attachment',
        extractedQuestionId: 'extracted-secret',
      }],
    },
    tableData: [{
      heading: 'Retain table',
      reviewedBy: 'reviewer-secret',
      cells: [{ text: 'Retain cell', reviewedAt: 'review-time-secret' }],
    }],
    reviewedAt: new Date('2026-11-30T12:00:00.000Z'),
  };
  const exam = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Provenance sanitization regression',
    testType: 'grand_mock',
    status: 'Published',
    questions: [question],
    totalQuestions: 1,
    durationMinutes: 30,
    marksPerQuestion: 1,
  };
  Exam.findById = () => ({ lean: async () => exam });
  t.after(() => { Exam.findById = originalFindById; });

  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await startExam({ params: { id: exam._id.toString() } }, response);

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  const serialized = JSON.stringify(response.body.data.questions[0]).toLowerCase();
  for (const field of ['extractionSessionId', 'extractedQuestionId', 'reviewedBy', 'reviewedAt']) {
    assert.equal(serialized.includes(field.toLowerCase()), false, `${field} must not reach active student response`);
  }
  const studentQuestion = response.body.data.questions[0];
  assert.equal(studentQuestion.questionType, 'clinical_case');
  assert.equal(studentQuestion.questionText, 'Keep the clinical question');
  assert.deepEqual(studentQuestion.options, { A: 'First option', B: 'Second option' });
  assert.equal(studentQuestion.imageCaption, 'Retain image caption');
  assert.equal(studentQuestion.passage, 'Retain passage');
  assert.equal(studentQuestion.questionData.caseDescription, 'Retain case detail');
  assert.deepEqual(studentQuestion.questionData.attachments, [{
    url: 'https://example.invalid/case.png',
    caption: 'Retain attachment',
  }]);
  assert.deepEqual(studentQuestion.tableData, [{ heading: 'Retain table', cells: [{ text: 'Retain cell' }] }]);
});
