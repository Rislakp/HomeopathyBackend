const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractQuestionsFromPaper, extractQuestionsFromUnifiedStream } = require('../utils/questionPaperExtractor');

test('12-question mixed TXT with ### Question headings extracts all 12 independently with numbers', async () => {
  const txt = [
    '### Question 1',
    'What is the capital of India?',
    'A) Mumbai',
    'B) New Delhi',
    'C) Kolkata',
    'D) Chennai',
    'Answer: B',
    '',
    '### Question 2',
    'Which is the largest planet?',
    '1) Earth',
    '2) Mars',
    '3) Jupiter',
    '4) Venus',
    'Answer: 3',
    '',
    '### Question 3',
    'Which gas is essential for respiration?',
    'i) Nitrogen',
    'ii) Oxygen',
    'iii) Argon',
    'iv) Neon',
    'Answer: ii',
    '',
    'Question 4',
    'Statement I: All remedies are tested on healthy provers.',
    'Statement II: Proving records symptoms systematically.',
    'A) Both statements are true',
    'B) Both statements are false',
    'C) Only Statement I is true',
    'D) Only Statement II is true',
    'Answer: A',
    '',
    '5. A 35-year-old patient presents with dry cough worse at night.',
    'A) Bryonia',
    'B) Drosera',
    'C) Phosphorus',
    'D) Pulsatilla',
    'Answer: B',
    '',
    '### Question 6',
    'Statement: Regular exercise improves cardiovascular health.',
    'Assumption I: Cardiovascular health can be influenced by lifestyle.',
    'Assumption II: Everyone enjoys running.',
    'A) Only Assumption I is implicit',
    'B) Only Assumption II is implicit',
    'C) Both are implicit',
    'D) Neither is implicit',
    'Answer: A',
    '',
    '### Question 7',
    'Statement: All doctors are graduates. Some graduates are researchers.',
    'Conclusion I: Some doctors are researchers.',
    'Conclusion II: All doctors are graduates.',
    'A) Only I follows',
    'B) Only II follows',
    'C) Both follow',
    'D) Neither follows',
    'Answer: B',
    '',
    '### Question 8',
    'Identify the organ shown in the diagram.',
    '[Image: https://cdn.whitecoat.academy/diagrams/heart.png]',
    'A) Liver',
    'B) Heart',
    'C) Kidney',
    'D) Lung',
    'Answer: B',
    '',
    '### Question 9',
    'Which remedy is indicated for acute shock?',
    '1. Aconite',
    '2. Arnica',
    '3. Belladonna',
    '4. Gelsemium',
    'Answer: 1',
    '',
    '### Question 10',
    'Question with missing answer:',
    'A) Option 1',
    'B) Option 2',
    'C) Option 3',
    'D) Option 4',
    '',
    '### Question 11',
    'Select the correct Roman option:',
    'i. First',
    'ii. Second',
    'iii. Third',
    'iv. Fourth',
    'Answer: iv',
    '',
    '### Question 12',
    'Final question in mixed TXT:',
    'A) Alpha',
    'B) Beta',
    'C) Gamma',
    'D) Delta',
    'Answer: D',
  ].join('\n');

  const res = await extractQuestionsFromPaper({
    buffer: Buffer.from(txt, 'utf8'),
    originalname: 'mixed-12.txt',
    mimetype: 'text/plain',
  });

  assert.equal(res.questions.length, 12);
  assert.deepEqual(
    res.questions.map((q) => q.questionNumber),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  );
  assert.equal(res.questions[0].correctOption, 'B');
  assert.equal(res.questions[1].correctOption, 'C');
  assert.equal(res.questions[1].optionLabelStyle, 'numeric');
  assert.equal(res.questions[2].correctOption, 'B');
  assert.equal(res.questions[2].optionLabelStyle, 'roman');
  assert.equal(res.questions[9].correctOption, null);
  assert.equal(res.questions[9].needsReview, true);
  assert.equal(res.questions[10].correctOption, 'D');
  assert.equal(res.questions[11].correctOption, 'D');
});

test('Existing demo statement questions.txt continues to extract 8 questions', async () => {
  const demoPath = 'C:/Users/admin/Desktop/wca/demo/demo statement questions.txt';
  if (!fs.existsSync(demoPath)) return;
  const buf = fs.readFileSync(demoPath);
  const res = await extractQuestionsFromPaper({
    buffer: buf,
    originalname: 'demo statement questions.txt',
    mimetype: 'text/plain',
  });
  assert.equal(res.questions.length, 8);
});

test('TXT with HTML entities (&#x20;, &#x57;, &#xA0;), backslash separators, and ** bold markers extracts all 12 questions', async () => {
  const raw = [
    '**### Question&#x20;1**\\',
    '&#x57;hat is the capital of India?\\',
    '(A)&#xA0;Mumbai',
    '(B)&#xA0;New Delhi',
    '(C)&#xA0;Kolkata',
    '(D)&#xA0;Chennai',
    '**Answer:** B',
    '',
    '**### Question 2**\\',
    'Which is the largest planet?',
    '(1) Earth',
    '(2) Mars',
    '(3) Jupiter',
    '(4) Venus',
    'Answer: 3',
  ].join('\n');

  const res = await extractQuestionsFromPaper({
    buffer: Buffer.from(raw, 'utf8'),
    originalname: 'entities-bold.txt',
    mimetype: 'text/plain',
  });
  assert.equal(res.questions.length, 2);
  assert.deepEqual(res.questions.map((q) => q.questionNumber), [1, 2]);
  assert.equal(res.questions[0].questionText.startsWith('What is the capital'), true);
  assert.equal(res.questions[0].correctOption, 'B');
  assert.equal(res.questions[1].correctOption, 'C');
  assert.equal(res.questions[1].optionLabelStyle, 'numeric');
});

test('Inline Assertion (A) and Reason (R) on a single line extract into assertion_reason questionData', async () => {
  const txt = [
    '1. Given below are two statements:',
    'Assertion (A): Bryonia is worse from motion. Reason (R): Rhus tox is better from motion.',
    'A) Both true and R explains A',
    'B) Both true and R does not explain A',
    'C) A true, R false',
    'D) A false, R true',
    'Answer: B',
  ].join('\n');
  const res = await extractQuestionsFromPaper({
    buffer: Buffer.from(txt, 'utf8'),
    originalname: 'inline-ar.txt',
    mimetype: 'text/plain',
  }, { useAi: false });
  assert.equal(res.questions.length, 1);
  assert.equal(res.questions[0].questionType, 'assertion_reason');
  assert.equal(res.questions[0].questionData.assertion, 'Bryonia is worse from motion.');
  assert.equal(res.questions[0].questionData.reason, 'Rhus tox is better from motion.');
});

test('Wrapped parenthetical Answer explanation stays attached and does not split before next Statement question', async () => {
  const txt = [
    '2. Statement: All ripe melons are sweet.',
    'Conclusions:',
    'I. No unripe melon is sweet.',
    'II. Some sweet fruits are ripe melons.',
    'Options:',
    'A) Only conclusion I follows',
    'B) Only conclusion II follows',
    'C) Both follow',
    'D) Neither follows',
    'Answer: A) Only conclusion I follows (based strictly on the statement, though in real life',
    'an unripe melon can also be tasteless).',
    '',
    '3. Statement: Should educated people work in villages?',
    'Arguments:',
    'I. Yes, it will improve rural development.',
    'II. No, it limits career growth.',
    'Options:',
    'A) Only argument I is strong',
    'B) Only argument II is strong',
    'C) Both are strong',
    'D) Neither is strong',
    'Answer: A',
  ].join('\n');

  const res = await extractQuestionsFromPaper({
    buffer: Buffer.from(txt, 'utf8'),
    originalname: 'wrapped-answer-statement.txt',
    mimetype: 'text/plain',
  }, { useAi: false });

  assert.equal(res.questions.length, 2);
  assert.equal(res.questions[0].questionNumber, 2);
  assert.equal(res.questions[0].questionType, 'statement_conclusion');
  assert.equal(res.questions[0].correctOption, 'A');
  assert.match(res.questions[0].explanation, /unripe melon can also be tasteless/i);
  assert.equal(res.questions[1].questionNumber, 3);
  assert.equal(res.questions[1].questionType, 'statement_argument');
  assert.equal(res.questions[1].questionData.mainStatement, 'Should educated people work in villages?');
  assert.equal(res.questions[1].questionData.subStatements.length, 2);
  assert.equal(res.questions[1].correctOption, 'A');
});

test('Multi-page PDF/DOCX unified stream keeps wrapped parenthetical Answer explanation attached to statement_conclusion', async () => {
  const lines = [
    '2. Statement: Radha bought a sweet melon from the shop.',
    'Conclusions:',
    'I. The melon is ripe.',
    'II. The shopkeeper has cheated Radha.',
    'Options:',
    'A) Only conclusion I follows',
    'B) Only conclusion II follows',
    'C) Both I and II follow',
    'D) Neither I nor II follows',
    'Answer: A) Only conclusion I follows (based strictly on the statement,',
    'Though in real life an unripe melon can also be tasteless).',
    '3. Statement: Should educated people work in villages?',
    'Arguments:',
    'I. Yes, it will improve rural development.',
    'II. No, it limits career growth.',
    'Options:',
    'A) Only argument I is strong',
    'B) Only argument II is strong',
    'C) Both are strong',
    'D) Neither is strong',
    'Answer: A',
  ];

  // Put the wrapped continuation line on page 2 to simulate a PDF page boundary mid-explanation
  const stream = lines.map((text, idx) => ({
    kind: 'text',
    text,
    pageNumber: idx >= 10 ? 2 : 1,
  }));

  const questions = await extractQuestionsFromUnifiedStream(stream, { totalPages: 2 });
  assert.equal(questions.length, 2);
  assert.equal(questions[0].questionNumber, 2);
  assert.equal(questions[0].questionType, 'statement_conclusion');
  assert.equal(questions[0].correctOption, 'A');
  assert.equal(questions[0].needsReview, false);
  assert.match(questions[0].explanation, /based strictly on the statement/i);
  assert.match(questions[0].explanation, /unripe melon can also be tasteless/i);
  assert.equal(questions[1].questionNumber, 3);
  assert.equal(questions[1].questionType, 'statement_argument');
  assert.equal(questions[1].questionData.mainStatement, 'Should educated people work in villages?');
  assert.equal(questions[1].questionData.subStatements.length, 2);
  assert.equal(questions[1].correctOption, 'A');
});
