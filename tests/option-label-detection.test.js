const test = require('node:test');
const assert = require('node:assert/strict');

const { extractQuestionsFromPaper } = require('../utils/questionPaperExtractor');

test('Option detection: supports A-D, a-d, 1-4 (dotted/paren/punct), i-iv, mixed styles, and answer mapping', async () => {
  const txt = [
    '1. Alphabetic dotted question?',
    'A. Alpha One',
    'B. Alpha Two',
    'C. Alpha Three',
    'D. Alpha Four',
    'Answer: C',
    '',
    '2. Dotted numeric options question with numbers 10, 20, 30 in stem?',
    '1. Num One',
    '2. Num Two',
    '3. Num Three',
    '4. Num Four',
    'Answer: 3',
    '',
    '3. Parenthesized numeric options question?',
    '(1) Paren One',
    '(2) Paren Two',
    '(3) Paren Three',
    '(4) Paren Four',
    'Correct Option: (2)',
    '',
    '4. Lowercase Roman numeral options question?',
    'i. Roman One',
    'ii. Roman Two',
    'iii. Roman Three',
    'iv. Roman Four',
    'Answer: iv',
    '',
    '5. Lowercase alphabetic with OCR spacing?',
    'a ) Lower One',
    'b) Lower Two',
    'c. Lower Three',
    'd ) Lower Four',
    'Ans: b',
  ].join('\n');

  const res = await extractQuestionsFromPaper(
    { originalname: 'mixed-options.txt', buffer: Buffer.from(txt, 'utf8') },
    { useAi: false }
  );

  assert.equal(res.questions.length, 5);

  assert.equal(res.questions[0].questionNumber, 1);
  assert.equal(res.questions[0].options.C, 'Alpha Three');
  assert.equal(res.questions[0].correctOption, 'C');

  assert.equal(res.questions[1].questionNumber, 2);
  assert.equal(res.questions[1].options.A, 'Num One');
  assert.equal(res.questions[1].options.C, 'Num Three');
  assert.equal(res.questions[1].correctOption, 'C');
  assert.equal(res.questions[1].optionLabelStyle, 'numeric');

  assert.equal(res.questions[2].questionNumber, 3);
  assert.equal(res.questions[2].options.B, 'Paren Two');
  assert.equal(res.questions[2].correctOption, 'B');

  assert.equal(res.questions[3].questionNumber, 4);
  assert.equal(res.questions[3].options.D, 'Roman Four');
  assert.equal(res.questions[3].correctOption, 'D');
  assert.equal(res.questions[3].optionLabelStyle, 'roman');

  assert.equal(res.questions[4].questionNumber, 5);
  assert.equal(res.questions[4].options.B, 'Lower Two');
  assert.equal(res.questions[4].correctOption, 'B');
});

test('Option detection: structured multiple_statement with Roman statements + numeric options preserves both', async () => {
  const txt = [
    'Q1. Consider the following statements:',
    'I. First clinical statement',
    'II. Second clinical statement',
    'III. Third clinical statement',
    '(1) Only I',
    '(2) I and II',
    '(3) II and III',
    '(4) I, II and III',
    'Answer: 4',
  ].join('\n');

  const res = await extractQuestionsFromPaper(
    { originalname: 'structured-roman-numeric.txt', buffer: Buffer.from(txt, 'utf8') },
    { useAi: false }
  );

  assert.equal(res.questions.length, 1);
  assert.equal(res.questions[0].questionType, 'multiple_statement');
  assert.equal(res.questions[0].options.D, 'I, II and III');
  assert.equal(res.questions[0].correctOption, 'D');
});
