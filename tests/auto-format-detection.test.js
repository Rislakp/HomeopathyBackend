const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const xlsx = require('xlsx');

const { extractQuestionsFromPaper } = require('../utils/questionPaperExtractor');
const { sanitizeQuestionForStudent } = require('../src/student/normalExamRules');

function buildMinimalDocxBuffer(documentXml) {
  const entries = [
    {
      name: 'word/document.xml',
      data: Buffer.from(documentXml, 'utf8'),
    },
  ];
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compressed = zlib.deflateRawSync(entry.data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }
  const centralSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

test('Auto-detection: single mixed-format TXT paper classifies 8 text formats independently without format hints', async () => {
  const mixedPaper = `
1. Which polychrest is known as the king of antipsorics?
A) Sulphur
B) Pulsatilla
C) Bryonia
D) Arsenicum album
Answer: A

2. Consider the following statements:
Statement I: Lycopodium has 4-8 PM aggravation.
Statement II: Pulsatilla is worse in a warm room.
A) Both Statement I and Statement II are correct
B) Both Statement I and Statement II are incorrect
C) Statement I is correct but Statement II is incorrect
D) Statement I is incorrect but Statement II is correct
Answer: A

3. Assertion (A): Apis mellifica has burning, stinging pains.
Reason (R): Apis patients are always intensely thirsty.
A) Both A and R are true and R explains A
B) Both A and R are true and R does not explain A
C) A is true but R is false
D) A is false but R is true
Answer: C

4. Which of the following remedies are predominantly right-sided?
I. Lycopodium
II. Apis mellifica
III. Chelidonium
(1) I and II only
(2) II and III only
(3) I, II and III
(4) I only
Answer: 3

5. Statement: Homeopathic aggravation occurs after an over-large dose.
Assumptions:
I. Vital force reacts to the medicinal stimulus.
II. Dose potency influences primary reaction.
A) Only I is implicit
B) Only II is implicit
C) Both I and II are implicit
D) Neither I nor II is implicit
Answer: C

6. Statement: Bryonia patients prefer absolute rest.
Conclusions:
I. Motion aggravates Bryonia complaints.
II. Firm pressure relieves Bryonia pain.
A) Only I follows
B) Only II follows
C) Both I and II follow
D) Neither follows
Answer: C

7. Statement: Should repertorization combine totality with keynote symptoms?
Arguments:
I. Yes, totality anchors prescription accuracy.
II. No, keynotes alone replace case taking.
A) Only I is strong
B) Only II is strong
C) Both I and II are strong
D) Neither is strong
Answer: A

8. Clinical Case: A 32-year-old woman presents with stitching chest pain better by lying on the painful side and worse from least motion.
Which remedy is most strongly indicated?
A) Bryonia alba
B) Rhus toxicodendron
C) Pulsatilla
D) Belladonna
Answer: A
`.trim();

  const res = await extractQuestionsFromPaper(
    { originalname: 'mixed_paper.txt', buffer: Buffer.from(mixedPaper, 'utf8') },
    { useAi: false }
  );

  assert.equal(res.questions.length, 8);
  assert.deepEqual(
    res.questions.map((q) => q.questionType),
    [
      'standard_mcq',
      'two_statement',
      'assertion_reason',
      'multiple_statement',
      'statement_assumption',
      'statement_conclusion',
      'statement_argument',
      'clinical_case',
    ]
  );
  assert.equal(res.extractionSummary.questionTypesBreakdown.assertion_reason, 1);
  assert.equal(res.extractionSummary.questionTypesBreakdown.clinical_case, 1);

  // Student sanitization strips answers & review/extraction metadata while keeping questionType & questionData
  for (const q of res.questions) {
    const stu = sanitizeQuestionForStudent(q);
    assert.equal(stu.questionType, q.questionType);
    assert.equal(stu.correctOption, undefined);
    assert.equal(stu.approved, undefined);
    assert.equal(stu.needsReview, undefined);
    assert.equal(stu.extractionConfidence, undefined);
  }
});

test('Auto-detection: spreadsheet without questionType column classifies rows by content & imageUrl', async () => {
  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.aoa_to_sheet([
    ['Question', 'Option A', 'Option B', 'Option C', 'Option D', 'Correct Answer', 'ImageUrl'],
    [
      'Assertion (A): Nux vomica suits chilly patients.\nReason (R): It is worse in cold air.',
      'Both true & explains',
      'Both true & not explains',
      'A true R false',
      'A false R true',
      'A',
      '',
    ],
    [
      '45-year-old man presents with burning pain better by heat. Best remedy?',
      'Arsenicum album',
      'Apis',
      'Sulphur',
      'Pulsatilla',
      'A',
      '',
    ],
    [
      'Identify the highlighted anatomical landmark:',
      'Apex',
      'Hilum',
      'Base',
      'Fissure',
      'B',
      'https://cdn.example.com/diagram.png',
    ],
  ]);
  xlsx.utils.book_append_sheet(wb, ws, 'Sheet1');
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const res = await extractQuestionsFromPaper(
    { originalname: 'auto_types.xlsx', buffer: buf },
    { useAi: false }
  );

  assert.equal(res.questions.length, 3);
  assert.deepEqual(
    res.questions.map((q) => q.questionType),
    ['assertion_reason', 'clinical_case', 'image_based']
  );
  assert.equal(res.questions[0].questionData.assertion, 'Nux vomica suits chilly patients.');
  assert.equal(res.questions[2].imageUrl, 'https://cdn.example.com/diagram.png');
});

test('Auto-detection: DOCX preserves table text without dropping Match List / structured content', async () => {
  const docXml = `<?xml version="1.0" encoding="UTF-8"?>
  <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:r><w:t>1. Match List I with List II:</w:t></w:r></w:p>
      <w:tbl>
        <w:tr>
          <w:tc><w:p><w:r><w:t>A. Organon</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>I. Hahnemann</w:t></w:r></w:p></w:tc>
        </w:tr>
        <w:tr>
          <w:tc><w:p><w:r><w:t>B. Repertory</w:t></w:r></w:p></w:tc>
          <w:tc><w:p><w:r><w:t>II. Kent</w:t></w:r></w:p></w:tc>
        </w:tr>
      </w:tbl>
      <w:p><w:r><w:t>A) A-I, B-II</w:t></w:r></w:p>
      <w:p><w:r><w:t>B) A-II, B-I</w:t></w:r></w:p>
      <w:p><w:r><w:t>C) A-I, B-I</w:t></w:r></w:p>
      <w:p><w:r><w:t>D) A-II, B-II</w:t></w:r></w:p>
      <w:p><w:r><w:t>Answer: A</w:t></w:r></w:p>
    </w:body>
  </w:document>`;

  const buf = buildMinimalDocxBuffer(docXml);
  const res = await extractQuestionsFromPaper(
    { originalname: 'docx_table.docx', buffer: buf },
    { useAi: false }
  );

  assert.equal(res.questions.length, 1);
  assert.ok(res.questions[0].tableData);
  assert.equal(res.questions[0].tableData.rows.length, 2);
});

test('Auto-detection: ambiguous or conflicting question structure is flagged for Admin review and never auto-approved', async () => {
  const ambiguousTxt = `
1. Assertion (A): Sulphur is the king of antipsorics.
A) Option A
B) Option B
C) Option C
D) Option D
Answer: A
`.trim();

  const res = await extractQuestionsFromPaper(
    { originalname: 'ambiguous.txt', buffer: Buffer.from(ambiguousTxt, 'utf8') },
    { useAi: false }
  );

  assert.equal(res.questions.length, 1);
  assert.equal(res.questions[0].needsReview, true);
  assert.equal(res.questions[0].approved, false);
  assert.ok(res.questions[0].reviewReasons.includes('ambiguous_question_structure'));
  assert.ok(res.questions[0].uncertainFields.includes('questionType'));
});

test('Auto-detection: filters website promo/URL/format-instruction noise and preserves numeric/roman optionLabels with canonical A-D scoring', async () => {
  const { sanitizeQuestionForStudent } = require('../src/student/normalExamRules');
  const noisyTxt = `
https://testbook.com/question-answer/organon
Byju's Exam Prep
Choose a question type
1. Match the remedy to its keynote:
(1) Pulsatilla - Changeable symptoms
(2) Sulphur - Standing worse
(3) Nux vomica - Chilly and irritable
(4) Arsenicum - Restless at midnight
Answer: 3

2. Which of the following is a nosode?
i) Medorrhinum
ii) Arnica montana
iii) Belladonna
iv) Bryonia alba
Answer: i
`.trim();

  const res = await extractQuestionsFromPaper(
    { originalname: 'noisy_labels.txt', buffer: Buffer.from(noisyTxt, 'utf8') },
    { useAi: false }
  );

  assert.equal(res.questions.length, 2);
  assert.equal(res.questions[0].correctOption, 'C');
  assert.equal(res.questions[0].optionLabelStyle, 'numeric');
  assert.deepEqual(res.questions[0].optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.ok(!res.questions[0].questionText.includes('Byju'));

  assert.equal(res.questions[1].correctOption, 'A');
  assert.equal(res.questions[1].optionLabelStyle, 'roman');
  assert.deepEqual(res.questions[1].optionLabels, { A: 'i', B: 'ii', C: 'iii', D: 'iv' });

  const sanitized0 = sanitizeQuestionForStudent(res.questions[0], 0);
  assert.equal(sanitized0.correctOption, undefined);
  assert.equal(sanitized0.explanation, undefined);
  assert.deepEqual(sanitized0.optionLabels, { A: '1', B: '2', C: '3', D: '4' });
  assert.equal(sanitized0.optionLabelStyle, 'numeric');
});
