const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatMatchPairOption,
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

test('formatMatchPairOption fixes OCR-garbled match pairs and preserves normal text', () => {
  assert.equal(formatMatchPairOption('A-I B-II, C-III, D-IV'), 'A-I, B-II, C-III, D-IV');
  assert.equal(formatMatchPairOption('A-I, B-II,C-III D-IV'), 'A-I, B-II, C-III, D-IV');
  assert.equal(formatMatchPairOption('A–I; B–II; C–III; D–IV'), 'A-I, B-II, C-III, D-IV');
  assert.equal(formatMatchPairOption('A:I, B:II, C:III, D:IV'), 'A-I, B-II, C-III, D-IV');
  assert.equal(formatMatchPairOption('AJL BI, CII, DIV'), 'A-I, B-I, C-II, D-IV');
  assert.equal(formatMatchPairOption('AI BIL CIV, D-1'), 'A-I, B-II, C-IV, D-I');
  assert.equal(formatMatchPairOption('AIII, B-IV, C-I, D-II'), 'A-III, B-IV, C-I, D-II');
  assert.equal(formatMatchPairOption('A-IV,B-II,C-I, D-I'), 'A-IV, B-II, C-I, D-I');
  assert.equal(formatMatchPairOption('A B-II, CII, D-IV'), 'A-I, B-II, C-II, D-IV');
  assert.equal(formatMatchPairOption('AI BIL, C-1IV, D-1'), 'A-I, B-II, C-IV, D-I');
  assert.equal(formatMatchPairOption('AAI, BIL C-I, D-IV'), 'A-I, B-II, C-I, D-IV');
  assert.equal(formatMatchPairOption('A-IV, B-I, C-II, D-I'), 'A-IV, B-I, C-II, D-I');
  assert.equal(formatMatchPairOption('AJ B-I,C-II D-IV'), 'A-I, B-I, C-II, D-IV');
  assert.equal(formatMatchPairOption('AAI BIII, CIV, D-I'), 'A-I, B-III, C-IV, D-I');
  assert.equal(formatMatchPairOption('AAI BIII CI, D-IV'), 'A-I, B-III, C-I, D-IV');
  assert.equal(formatMatchPairOption('A-IV,B-II, C-II, D-I'), 'A-IV, B-II, C-II, D-I');
  assert.equal(formatMatchPairOption('Vitamin D'), 'Vitamin D');
  assert.equal(formatMatchPairOption('Stage I'), 'Stage I');
  assert.equal(formatMatchPairOption('Kerala'), 'Kerala');
  assert.equal(formatMatchPairOption(formatMatchPairOption('AAI BIII, CIV, D-I')), 'A-I, B-III, C-IV, D-I');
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
