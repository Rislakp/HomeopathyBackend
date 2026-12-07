const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatOptionSequence,
  validateAndSanitizeQuestion,
} = require('../utils/examQuestionFormats');
const { extractQuestionsFromPaper } = require('../utils/questionPaperExtractor');

test('formatOptionSequence normalizes sequence patterns and preserves normal text', () => {
  assert.equal(formatOptionSequence('ABCD'), 'A, B, C, D');
  assert.equal(formatOptionSequence('D,C,B A'), 'D, C, B, A');
  assert.equal(formatOptionSequence('ABDC'), 'A, B, D, C');
  assert.equal(formatOptionSequence('C,ABD'), 'C, A, B, D');
  assert.equal(formatOptionSequence('A B C D'), 'A, B, C, D');
  assert.equal(formatOptionSequence('D,E;A;B,C'), 'D, E, A, B, C');
  assert.equal(formatOptionSequence('AB,C,D.E'), 'A, B, C, D, E');
  assert.equal(formatOptionSequence('A.B.C.D'), 'A, B, C, D');
  assert.equal(formatOptionSequence('A;B;C;D'), 'A, B, C, D');
  assert.equal(formatOptionSequence('E, D, C, B, A'), 'E, D, C, B, A');
  assert.equal(formatOptionSequence('DNA'), 'DNA');
  assert.equal(formatOptionSequence('USA'), 'USA');
  assert.equal(formatOptionSequence('HTML'), 'HTML');
  assert.equal(formatOptionSequence('Vitamin D'), 'Vitamin D');
  assert.equal(formatOptionSequence('Kerala'), 'Kerala');
  assert.equal(formatOptionSequence('Answer A'), 'Answer A');
  assert.equal(formatOptionSequence('AB'), 'AB');
  assert.equal(formatOptionSequence('AB', { isSequenceContext: true }), 'A, B');
  assert.equal(formatOptionSequence('Option 1'), 'Option 1');
  assert.equal(formatOptionSequence('All of the above'), 'All of the above');
  // Idempotency
  assert.equal(formatOptionSequence(formatOptionSequence('ABCD')), 'A, B, C, D');
  assert.equal(formatOptionSequence(formatOptionSequence('D,C,B A')), 'D, C, B, A');
});

test('Extraction and validateAndSanitizeQuestion format sequence options while keeping correctOption A-D', async () => {
  const txt = [
    '1. Match the columns:',
    'A) ABCD',
    'B) D,C,B A',
    'C) ABDC',
    'D) C,ABD',
    'Answer: B',
  ].join('\n');

  const extracted = await extractQuestionsFromPaper({
    buffer: Buffer.from(txt, 'utf8'),
    originalname: 'seq.txt',
    mimetype: 'text/plain',
  }, { useAi: false });

  assert.equal(extracted.questions.length, 1);
  assert.deepEqual(extracted.questions[0].options, {
    A: 'A, B, C, D',
    B: 'D, C, B, A',
    C: 'A, B, D, C',
    D: 'C, A, B, D',
  });
  assert.equal(extracted.questions[0].correctOption, 'B');

  const validated = validateAndSanitizeQuestion(extracted.questions[0], 0);
  assert.equal(validated.valid, true);
  assert.deepEqual(validated.question.options, {
    A: 'A, B, C, D',
    B: 'D, C, B, A',
    C: 'A, B, D, C',
    D: 'C, A, B, D',
  });
});
