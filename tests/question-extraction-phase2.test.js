const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const sharp = require('sharp');
const xlsx = require('xlsx');

const {
  extractQuestionsFromPaper,
  extractFromSpreadsheet,
  parseStructuredQuestionText,
  splitMultiQuestionsInText,
  resolveTesseractCacheDir,
} = require('../utils/questionPaperExtractor');
const { extractDocxContent } = require('../utils/docxExtractor');
const { extractMCQs } = require('../controllers/examController');
const { extractMCQs: adminExtractMCQs } = require('../src/admin/admin.controller');

// ---------------------------------------------------------------------------
// Minimal deterministic PDF & DOCX fixture builders (no external binaries)
// ---------------------------------------------------------------------------

function escapePdfString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Builds a valid multi-page PDF buffer containing optional text lines and/or
 * embedded JPEG images placed at specified Y coordinates.
 * @param {Array<{ lines?: Array<{text: string, x?: number, y: number, size?: number}>, images?: Array<{jpegBuffer: Buffer, width: number, height: number, x?: number, y: number, drawWidth?: number, drawHeight?: number}> }>} pagesSpec
 */
function buildTestPdf(pagesSpec) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length; // 1-based object number
  };

  const catalogNum = addObj(''); // placeholder 1
  const pagesNum = addObj(''); // placeholder 2
  const fontNum = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const pageObjNums = [];
  for (const spec of pagesSpec) {
    const xObjectEntries = [];
    const contentChunks = [];

    for (const img of spec.images || []) {
      const len = img.jpegBuffer.length;
      const imgNum = addObj(
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${len} >>\nstream\n`,
            'latin1'
          ),
          img.jpegBuffer,
          Buffer.from('\nendstream', 'latin1'),
        ])
      );
      const imName = `Im${imgNum}`;
      xObjectEntries.push(`/${imName} ${imgNum} 0 R`);
      const dw = img.drawWidth || img.width;
      const dh = img.drawHeight || img.height;
      const x = img.x ?? 40;
      const y = img.y ?? 300;
      contentChunks.push(`q\n${dw} 0 0 ${dh} ${x} ${y} cm\n/${imName} Do\nQ`);
    }

    for (const ln of spec.lines || []) {
      const sz = ln.size || 11;
      const x = ln.x ?? 40;
      contentChunks.push(`BT\n/F1 ${sz} Tf\n${x} ${ln.y} Td\n(${escapePdfString(ln.text)}) Tj\nET`);
    }

    const contentStream = Buffer.from(contentChunks.join('\n'), 'latin1');
    const contentNum = addObj(
      Buffer.concat([
        Buffer.from(`<< /Length ${contentStream.length} >>\nstream\n`, 'latin1'),
        contentStream,
        Buffer.from('\nendstream', 'latin1'),
      ])
    );

    const xObjDict = xObjectEntries.length > 0 ? `/XObject << ${xObjectEntries.join(' ')} >>` : '';
    const pageNum = addObj(
      `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> ${xObjDict} >> /Contents ${contentNum} 0 R >>`
    );
    pageObjNums.push(pageNum);
  }

  objects[catalogNum - 1] = `<< /Type /Catalog /Pages ${pagesNum} 0 R >>`;
  objects[pagesNum - 1] = `<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjNums.length} >>`;

  const chunks = [Buffer.from('%PDF-1.4\n', 'latin1')];
  const offsets = [0];
  let byteOffset = chunks[0].length;

  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteOffset);
    const header = Buffer.from(`${i + 1} 0 obj\n`, 'latin1');
    const body = Buffer.isBuffer(objects[i]) ? objects[i] : Buffer.from(objects[i], 'latin1');
    const footer = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(header, body, footer);
    byteOffset += header.length + body.length + footer.length;
  }

  const xrefStart = byteOffset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root ${catalogNum} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(xref + trailer, 'latin1'));
  return Buffer.concat(chunks);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Minimal valid ZIP/DOCX builder using Deflate entries.
 */
function buildZipArchive(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compressed.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compressed);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0, 8);
    centralHdr.writeUInt16LE(8, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compressed.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);

    centralParts.push(centralHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function renderTextImage(lines, { width = 900, height = 280, format = 'jpeg', fontSize = 26, blur = 0 } = {}) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const svgLines = lines
    .map((ln, idx) => `<text x="24" y="${44 + idx * (fontSize + 16)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${fontSize}" fill="#111111">${esc(ln)}</text>`)
    .join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#ffffff"/>
    ${svgLines}
  </svg>`;
  let pipeline = sharp(Buffer.from(svg));
  if (blur > 0) pipeline = pipeline.blur(blur);
  return format === 'png'
    ? pipeline.png().toBuffer()
    : pipeline.jpeg({ quality: 95 }).toBuffer();
}

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('Phase 2: digital multi-page PDF ignores candidate/instruction noise, merges cross-page questions, preserves missing answers as null', async () => {
  const pdfBuffer = buildTestPdf([
    {
      lines: [
        { text: 'www.whitecoat.academy', x: 40, y: 760 },
        { text: 'AIAPGET MOCK EXAMINATION 2026', x: 40, y: 720 },
        { text: 'Candidate Details', x: 40, y: 690 },
        { text: 'Application No: 2026001234', x: 40, y: 670 },
        { text: 'Roll No: 99887766', x: 40, y: 650 },
        { text: 'Exam Date: 28 Apr 2026', x: 40, y: 630 },
        { text: 'General Instructions:', x: 40, y: 600 },
        { text: '1. All questions are compulsory and carry negative marking.', x: 40, y: 580 },
        { text: 'Q1. What is the boiling point <= 100 C under normal pressure?', x: 40, y: 500 },
        { text: 'A) 90 C', x: 40, y: 475 },
        { text: 'B) 100 C', x: 40, y: 455 },
        { text: 'C) 110 C', x: 40, y: 435 },
        { text: 'D) 120 C', x: 40, y: 415 },
        { text: 'Correct Answer: B', x: 40, y: 390 },
        { text: 'Q2. Assertion (A): Pulsatilla symptoms are changeable.', x: 40, y: 180 },
        { text: 'Reason (R): Thirstlessness accompanies gastric derangement.', x: 40, y: 155 },
        { text: 'Page 1 of 2', x: 260, y: 30 },
      ],
    },
    {
      lines: [
        { text: 'www.whitecoat.academy', x: 40, y: 760 },
        { text: 'A) Both A and R are true, and R explains A', x: 40, y: 700 },
        { text: 'B) Both A and R are true, but R does not explain A', x: 40, y: 675 },
        { text: 'C) A is true, R is false', x: 40, y: 650 },
        { text: 'D) A is false, R is true', x: 40, y: 625 },
        { text: 'Q3. Statement I: Sulphur acts centrifugally.', x: 40, y: 540 },
        { text: 'Statement II: Psora is the fundamental miasm.', x: 40, y: 515 },
        { text: 'A) Both Statement I and Statement II are correct', x: 40, y: 490 },
        { text: 'B) Both Statement I and Statement II are incorrect', x: 40, y: 465 },
        { text: 'C) Statement I is correct, Statement II is incorrect', x: 40, y: 440 },
        { text: 'D) Statement I is incorrect, Statement II is correct', x: 40, y: 415 },
        { text: 'Correct Answer: A', x: 40, y: 390 },
        { text: 'Page 2 of 2', x: 260, y: 30 },
      ],
    },
  ]);

  const res = await extractQuestionsFromPaper(
    { originalname: 'digital-mock.pdf', buffer: pdfBuffer },
    { useAi: false }
  );

  assert.equal(res.extractionSummary.documentType, 'digital_pdf');
  assert.equal(res.extractionSummary.totalPages, 2);
  assert.equal(res.questions.length, 3);
  assert.ok(res.extractionSummary.ignoredNoiseBlocks >= 8);

  // Noise must not leak into any question
  const serialized = JSON.stringify(res.questions);
  assert.equal(serialized.includes('2026001234'), false);
  assert.equal(serialized.includes('All questions are compulsory'), false);

  // Q1: standard_mcq with special symbol preserved
  assert.equal(res.questions[0].questionType, 'standard_mcq');
  assert.match(res.questions[0].questionText, /<= 100 C/);
  assert.equal(res.questions[0].correctOption, 'B');
  assert.equal(res.questions[0].needsReview, false);

  // Q2: Assertion-Reason split across page 1 -> page 2 with NO answer key -> null + flagged
  assert.equal(res.questions[1].questionType, 'assertion_reason');
  assert.deepEqual(res.questions[1].pageNumbers, [1, 2]);
  assert.equal(res.questions[1].questionData.assertion, 'Pulsatilla symptoms are changeable.');
  assert.equal(res.questions[1].questionData.reason, 'Thirstlessness accompanies gastric derangement.');
  assert.equal(res.questions[1].correctOption, null);
  assert.equal(res.questions[1].needsReview, true);
  assert.ok(res.questions[1].reviewReasons.includes('missing_correct_answer'));

  // Q3: Two-statement preserved
  assert.equal(res.questions[2].questionType, 'two_statement');
  assert.equal(res.questions[2].correctOption, 'A');
  assert.equal(res.questions[2].questionData.statement1, 'Sulphur acts centrifugally.');
  assert.equal(res.questions[2].questionData.statement2, 'Psora is the fundamental miasm.');
});

test('Phase 2: hybrid PDF (NTET-style layout) stitches text metadata, embedded JPEG question images, cross-page answers, and ignores watermarks', async () => {
  const q1Img = await renderTextImage([
    'Which remedy is prepared from wood tar?',
    '(1) Kreosotum',
    '(2) Pix liquida',
    '(3) Petroleum',
    '(4) Carbo vegetabilis',
  ]);
  const q2Img = await renderTextImage([
    'Assertion (A): Lachesis is left-sided.',
    'Reason (R): Left-to-right direction characterizes Lachesis.',
    '(1) Both A and R are true, and R explains A',
    '(2) Both A and R are true, R does not explain A',
    '(3) A is true, R is false',
    '(4) A is false, R is true',
  ], { height: 320 });
  const logoWatermark = await renderTextImage(['WATERMARK LOGO'], { width: 280, height: 120 });

  const hybridPdf = buildTestPdf([
    {
      lines: [
        { text: 'www.examportal.example', x: 40, y: 765 },
        { text: 'NATIONAL ELIGIBILITY TEST', x: 40, y: 730 },
        { text: 'Candidate Details', x: 40, y: 705 },
        { text: 'Application No: 555000', x: 40, y: 685 },
        { text: '# 1', x: 40, y: 610 },
        { text: 'Question ID: 2001', x: 40, y: 590 },
        { text: 'Topic Name: Pharmacy', x: 40, y: 570 },
        { text: 'Correct answer: 2', x: 40, y: 260 },
        { text: '# 2', x: 40, y: 170 },
        { text: 'Question ID: 2002', x: 40, y: 150 },
        { text: 'Topic Name: Materia Medica', x: 40, y: 130 },
        { text: 'www.examportal.example', x: 40, y: 30 },
      ],
      images: [
        { jpegBuffer: logoWatermark, width: 280, height: 120, x: 200, y: 660, drawWidth: 140, drawHeight: 60 },
        { jpegBuffer: q1Img, width: 900, height: 280, x: 40, y: 320, drawWidth: 460, drawHeight: 160 },
      ],
    },
    {
      lines: [
        { text: 'www.examportal.example', x: 40, y: 765 },
        { text: 'Correct answer: 1', x: 40, y: 340 },
        { text: 'www.examportal.example', x: 40, y: 30 },
      ],
      images: [
        { jpegBuffer: logoWatermark, width: 280, height: 120, x: 200, y: 660, drawWidth: 140, drawHeight: 60 },
        { jpegBuffer: q2Img, width: 900, height: 320, x: 40, y: 420, drawWidth: 480, drawHeight: 190 },
      ],
    },
  ]);

  const res = await extractQuestionsFromPaper(
    { originalname: 'hybrid-ntet-style.pdf', buffer: hybridPdf },
    { useAi: false }
  );

  assert.equal(res.extractionSummary.documentType, 'hybrid_pdf');
  assert.equal(res.questions.length, 2);

  assert.equal(res.questions[0].questionNumber, 1);
  assert.equal(res.questions[0].sourceQuestionId, '2001');
  assert.equal(res.questions[0].topic, 'Pharmacy');
  assert.equal(res.questions[0].correctOption, 'B'); // Correct answer: 2 -> B
  assert.match(res.questions[0].options.B, /Pix liquida/i);

  assert.equal(res.questions[1].questionNumber, 2);
  assert.equal(res.questions[1].sourceQuestionId, '2002');
  assert.equal(res.questions[1].topic, 'Materia Medica');
  assert.equal(res.questions[1].questionType, 'assertion_reason');
  assert.deepEqual(res.questions[1].pageNumbers, [1, 2]);
  assert.equal(res.questions[1].correctOption, 'A');
});

test('Phase 2: scanned PDF extracts readable scan pages and flags unreadable pages for manual review', async () => {
  const readableScan = await renderTextImage([
    'Q1. Who wrote the Organon of Medicine?',
    'A) Kent',
    'B) Hahnemann',
    'C) Boericke',
    'D) Hering',
  ]);
  const blurryNoise = await renderTextImage(['x . . ~'], { blur: 8, width: 600, height: 220 });

  const scannedPdf = buildTestPdf([
    { images: [{ jpegBuffer: readableScan, width: 900, height: 280, x: 40, y: 400, drawWidth: 500, drawHeight: 160 }] },
    { images: [{ jpegBuffer: blurryNoise, width: 600, height: 220, x: 40, y: 400, drawWidth: 400, drawHeight: 140 }] },
  ]);

  const res = await extractQuestionsFromPaper(
    { originalname: 'scanned-paper.pdf', buffer: scannedPdf },
    { useAi: false }
  );

  assert.equal(res.extractionSummary.documentType, 'scanned_pdf');
  assert.ok(res.questions.length >= 1);
  assert.equal(res.questions[0].questionNumber, 1);
  assert.match(res.questions[0].questionText, /Organon of Medicine/i);
  // Answer not present in scan -> MUST remain null & needsReview
  assert.equal(res.questions[0].correctOption, null);
  assert.equal(res.questions[0].needsReview, true);
});

test('Phase 2: DOCX skips word/header and word/footer XML, preserves mixed structured types, and flags missing answers', async () => {
  const docxBuf = buildZipArchive([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
          <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
          <Default Extension="xml" ContentType="application/xml"/>
          <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        </Types>`,
    },
    {
      name: 'word/header1.xml',
      content: `<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>CONFIDENTIAL UNIVERSITY HEADER</w:t></w:r></w:p></w:hdr>`,
    },
    {
      name: 'word/footer1.xml',
      content: `<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Page 1 of 5</w:t></w:r></w:p></w:ftr>`,
    },
    {
      name: 'word/document.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:r><w:t>Candidate Details</w:t></w:r></w:p>
            <w:p><w:r><w:t>Application No: 778899</w:t></w:r></w:p>
            <w:p><w:r><w:t>Q1. Consider the following remedies:</w:t></w:r></w:p>
            <w:p><w:r><w:t>I. Belladonna is useful in sudden congestion</w:t></w:r></w:p>
            <w:p><w:r><w:t>II. Bryonia is worse from motion</w:t></w:r></w:p>
            <w:p><w:r><w:t>III. Rhus tox is better from initial motion</w:t></w:r></w:p>
            <w:p><w:r><w:t>Which of the statements given above are correct?</w:t></w:r></w:p>
            <w:p><w:r><w:t>A) I and II only</w:t></w:r></w:p>
            <w:p><w:r><w:t>B) II and III only</w:t></w:r></w:p>
            <w:p><w:r><w:t>C) I and III only</w:t></w:r></w:p>
            <w:p><w:r><w:t>D) I, II and III</w:t></w:r></w:p>
            <w:p><w:r><w:t>Correct Answer: A</w:t></w:r></w:p>
            <w:p><w:r><w:t>Q2. Which potencies follow Decimal scale?</w:t></w:r></w:p>
            <w:p><w:r><w:t>A) 6C</w:t></w:r></w:p>
            <w:p><w:r><w:t>B) 6X</w:t></w:r></w:p>
            <w:p><w:r><w:t>C) LM1</w:t></w:r></w:p>
            <w:p><w:r><w:t>D) Q</w:t></w:r></w:p>
          </w:body>
        </w:document>`,
    },
  ]);

  const rawDocx = extractDocxContent(docxBuf);
  assert.equal(rawDocx.text.includes('CONFIDENTIAL UNIVERSITY HEADER'), false);
  assert.equal(rawDocx.text.includes('Page 1 of 5'), false);

  const res = await extractQuestionsFromPaper(
    { originalname: 'bhms-paper.docx', buffer: docxBuf },
    { useAi: false }
  );

  assert.equal(res.extractionSummary.documentType, 'docx');
  assert.equal(res.questions.length, 2);
  assert.equal(JSON.stringify(res.questions).includes('778899'), false);
  assert.equal(res.questions[0].questionType, 'multiple_statement');
  assert.equal(res.questions[0].questionData.statements.length, 3);
  assert.equal(res.questions[0].correctOption, 'A');

  assert.equal(res.questions[1].questionType, 'standard_mcq');
  assert.equal(res.questions[1].correctOption, null);
  assert.equal(res.questions[1].needsReview, true);
});

test('Phase 2: spreadsheet handles instruction banner rows, structured statement columns, and blank answers without guessing', () => {
  const wb = xlsx.utils.book_new();
  const rows = [
    ['WHITE COAT ACADEMY - QUESTION BANK EXPORT'],
    ['Note: Do not leave required options empty'],
    ['QuestionType', 'Question', 'Statement1', 'Statement2', 'OptionA', 'OptionB', 'OptionC', 'OptionD', 'CorrectOption', 'Subject', 'Topic'],
    ['two_statement', 'Read both statements', 'Aconite fits sudden fear', 'Gelsemium fits slow onset', 'Both true', 'Both false', 'Only I true', 'Only II true', 'A', 'Materia Medica', 'Acute'],
    ['standard_mcq', 'Which scale uses 1:99 ratio?', '', '', 'Decimal', 'Centesimal', '50 Millesimal', 'None', '', 'Pharmacy', 'Potentisation'],
  ];
  const ws = xlsx.utils.aoa_to_sheet(rows);
  xlsx.utils.book_append_sheet(wb, ws, 'Sheet1');
  const xlsxBuf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

  const res = extractFromSpreadsheet(xlsxBuf);
  assert.equal(res.length, 2);
  assert.equal(res[0].questionType, 'two_statement');
  assert.equal(res[0].questionData.statement1, 'Aconite fits sudden fear');
  assert.equal(res[0].correctOption, 'A');
  assert.equal(res[0].subject, 'Materia Medica');
  assert.equal(res[0].topic, 'Acute');

  assert.equal(res[1].questionType, 'standard_mcq');
  assert.equal(res[1].correctOption, null);
  assert.equal(res[1].needsReview, true);
  assert.ok(res[1].reviewReasons.includes('missing_correct_answer'));
});

test('Phase 2: multi-question image splits Q1 & Q2 cleanly without merging options across questions', async () => {
  const imgBuf = await renderTextImage([
    'Q1. Which mineral remedy is common salt?',
    'A) Natrum mur',
    'B) Kali carb',
    'C) Calcarea phos',
    'D) Silicea',
    'Q2. Which plant belongs to Solanaceae?',
    'A) Bryonia alba',
    'B) Belladonna',
    'C) Pulsatilla',
    'D) Lycopodium',
  ], { width: 920, height: 520, format: 'png' });

  const res = await extractQuestionsFromPaper(
    { originalname: 'multi-mcq.png', buffer: imgBuf },
    { useAi: false }
  );

  assert.equal(res.extractionSummary.documentType, 'image');
  assert.equal(res.questions.length, 2);
  assert.match(res.questions[0].questionText, /common salt/i);
  assert.match(res.questions[1].questionText, /Solanaceae/i);
});

test('Phase 2: structured MCQ parser preserves all statement types and exact wording/numbering', () => {
  const twoStmt = parseStructuredQuestionText(
    'Statement I: Belladonna has right-sided affinity.\nStatement II: Lachesis is worse after sleep.\nA) Both I and II correct\nB) Both incorrect\nC) Only I\nD) Only II\nCorrect Answer: A'
  );
  assert.equal(twoStmt.questionType, 'two_statement');
  assert.equal(twoStmt.questionData.statement1, 'Belladonna has right-sided affinity.');
  assert.equal(twoStmt.questionData.statement2, 'Lachesis is worse after sleep.');

  const assumption = parseStructuredQuestionText(
    'Statement: Free medical camps improve rural screening.\nAssumptions:\nI. Rural patients attend local camps.\nII. Doctors are unavailable in cities.\nA) Only I is implicit\nB) Only II is implicit\nC) Both\nD) Neither\nCorrect Answer: A'
  );
  assert.equal(assumption.questionType, 'statement_assumption');
  assert.equal(assumption.questionData.subStatements[0].label, 'I');
  assert.equal(assumption.questionData.subStatements[1].label, 'II');

  const conclusion = parseStructuredQuestionText(
    'Statement: Every proving symptom is recorded verbatim.\nConclusions:\nI. Subjective symptoms are valued.\nII. Objective signs are ignored.\nA) Only conclusion I follows\nB) Only conclusion II follows\nC) Both follow\nD) Neither follows\nCorrect Answer: A'
  );
  assert.equal(conclusion.questionType, 'statement_conclusion');

  const argument = parseStructuredQuestionText(
    'Statement: Should clinical postings start in first year?\nArguments:\nI. Yes, early bedside exposure builds acumen.\nII. No, basic sciences require foundational focus.\nA) Only I strong\nB) Only II strong\nC) Both strong\nD) Neither strong\nCorrect Answer: C'
  );
  assert.equal(argument.questionType, 'statement_argument');

  const clinical = parseStructuredQuestionText(
    'A 32-year-old woman presents with throbbing headache worse from light and jar. What is the indicated remedy?\nA) Bryonia\nB) Belladonna\nC) Nux vomica\nD) Sepia\nCorrect Answer: B'
  );
  assert.equal(clinical.questionType, 'clinical_case');
  assert.match(clinical.questionData.caseDescription, /32-year-old woman/);
});

test('Phase 2: HTTP extractMCQs endpoints support DOCX, XLSX, and reject invalid extensions', async (t) => {
  const ExtractionLock = require('../models/ExtractionLock');
  const origFindAndUpdate = ExtractionLock.findOneAndUpdate;
  const origUpdateOne = ExtractionLock.updateOne;
  let lockDoc = null;
  ExtractionLock.findOneAndUpdate = async (filter, update) => {
    const now = new Date();
    if (lockDoc && lockDoc.holderId && lockDoc.leaseExpiresAt > now) {
      const err = new Error('E11000');
      err.code = 11000;
      throw err;
    }
    lockDoc = { ...update.$set };
    return { ...lockDoc };
  };
  ExtractionLock.updateOne = async (filter, update) => {
    if (!lockDoc || lockDoc.holderId !== filter.holderId) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(lockDoc, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  t.after(() => {
    ExtractionLock.findOneAndUpdate = origFindAndUpdate;
    ExtractionLock.updateOne = origUpdateOne;
  });

  const wb = xlsx.utils.book_new();
  const ws = xlsx.utils.aoa_to_sheet([
    ['Question', 'OptionA', 'OptionB', 'OptionC', 'OptionD', 'CorrectOption'],
    ['Founder of Homeopathy?', 'Kent', 'Hahnemann', 'Boger', 'Clarke', 'B'],
  ]);
  xlsx.utils.book_append_sheet(wb, ws, 'Sheet1');
  const xlsxBuf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

  for (const handler of [extractMCQs, adminExtractMCQs]) {
    const req = { file: { originalname: 'test.xlsx', buffer: xlsxBuf }, body: { useAi: 'false' }, query: {} };
    const res = createMockRes();
    await handler(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.questions.length, 1);
    assert.equal(res.body.questions[0].correctOption, 'B');
    assert.ok(res.body.extractionSummary);

    const badReq = { file: { originalname: 'malware.exe', buffer: Buffer.from('x') }, body: {}, query: {} };
    const badRes = createMockRes();
    await handler(badReq, badRes);
    assert.equal(badRes.statusCode, 400);
    assert.equal(badRes.body.success, false);
  }
});

test('Phase 2.1: split-line Question ID metadata (# 41 Question / ID:2041) extracts ID cleanly without corrupting questionText', async () => {
  const splitPdf = buildTestPdf([
    {
      lines: [
        { text: '# 41 Question', x: 40, y: 500 },
        { text: 'ID:2041', x: 40, y: 482 },
        { text: 'Topic Name:NTET', x: 40, y: 464 },
        { text: 'What is the central focus of Assessment for Learning?', x: 40, y: 430 },
        { text: '(1) Grading only', x: 40, y: 405 },
        { text: '(2) Memorization', x: 40, y: 385 },
        { text: '(3) Selection only', x: 40, y: 365 },
        { text: '(4) Helping students learn better', x: 40, y: 345 },
        { text: 'Correct answer: 4', x: 40, y: 320 },
      ],
    },
  ]);

  const res = await extractQuestionsFromPaper(
    { originalname: 'split-meta.pdf', buffer: splitPdf },
    { useAi: false }
  );
  assert.equal(res.questions.length, 1);
  assert.equal(res.questions[0].questionNumber, 41);
  assert.equal(res.questions[0].sourceQuestionId, '2041');
  assert.equal(res.questions[0].topic, 'NTET');
  assert.equal(res.questions[0].questionText, 'What is the central focus of Assessment for Learning?');
  assert.equal(res.questions[0].correctOption, 'D');
});

test('Phase 2.1: corrupted Match List OCR is flagged for review even above 0.60 confidence and preserves tableData when clean', () => {
  const garbled = parseStructuredQuestionText(
    'Match List I with List II\nFE LL\n© [CT Lo]\nChoose the correct answer:\n(1) Ad, B-II, C-III, D-IV\n(2) AMI BIII C-IV, D-I\n(3) AIL B-IV, C-L D-II\n(4) A-IV, B-I, C-III, D-I\nCorrect answer: 2',
    { confidence: 0.72, sourceImageDataUrl: 'data:image/jpeg;base64,AAAA' }
  );
  assert.equal(garbled.needsReview, true);
  assert.equal(garbled.approved, false);
  assert.equal(garbled.questionType, 'image_based');
  assert.equal(garbled.imageUrl, 'data:image/jpeg;base64,AAAA');
  assert.ok(garbled.reviewReasons.includes('corrupted_table_ocr'));
  assert.ok(garbled.reviewReasons.includes('corrupted_option_tokens'));

  const cleanMatrix = parseStructuredQuestionText(
    'Match List I with List II\nA. Hahnemann | I. Organon\nB. Kent | II. Repertory\nC. Boericke | III. Pocket Manual\nD. Boger | IV. Synoptic Key\n(1) A-I, B-II, C-III, D-IV\n(2) A-II, B-I, C-III, D-IV\n(3) A-I, B-III, C-II, D-IV\n(4) A-IV, B-II, C-III, D-I\nCorrect answer: 1',
    { confidence: 0.94 }
  );
  assert.equal(cleanMatrix.questionType, 'multiple_statement');
  assert.ok(cleanMatrix.tableData);
  assert.equal(cleanMatrix.tableData.rows.length, 4);
  assert.equal(cleanMatrix.correctOption, 'A');
  assert.equal(cleanMatrix.needsReview, false);
});

test('Phase 2.1: image OCR punctuation variations separate Q1..Q4 without cross-question contamination and strip search-snippet noise', () => {
  const noisyOcr = [
    'Q1. Probability sampling method?',
    'a) Judgement',
    'b) Quota',
    '¢) Simple random',
    'd) Convenience',
    'Answer. ¢',
    'Q2 Benefit of simple random sampling?',
    '3) Representative sample',
    'b) Free choice',
    '¢) Refusal allowed',
    'd) Calculate accuracy',
    'Answer d',
    'Q3. Increasing sample size effect?',
    'a) Increases error',
    'b) Reduces error',
    '€) No effect',
    'd) All of above',
    'Answer. b',
  ].join('\n');

  const blocks = splitMultiQuestionsInText(noisyOcr);
  assert.equal(blocks.length, 3);
  const parsed = blocks.map((b) => parseStructuredQuestionText(b, { confidence: 0.85 }));
  assert.equal(parsed[0].questionNumber, 1);
  assert.equal(parsed[0].options.C, 'Simple random');
  assert.equal(parsed[0].options.D, 'Convenience');
  assert.equal(parsed[0].correctOption, null); // "¢" uncertain -> never transferred from Q2!
  assert.equal(parsed[0].needsReview, true);

  assert.equal(parsed[1].questionNumber, 2);
  assert.equal(parsed[1].options.A, 'Representative sample');
  assert.equal(parsed[1].correctOption, 'D');
  assert.equal(parsed[1].needsReview, true);

  assert.equal(parsed[2].questionNumber, 3);
  assert.equal(parsed[2].options.C, 'No effect');
  assert.equal(parsed[2].correctOption, 'B');
  assert.ok(parsed[2].reviewReasons.includes('ocr_option_prefix_recovered'));

  // Search-snippet leak check
  const txtWithNoise = [
    '•',
    'Testbook',
    'November 25, 2026 — Search snippet preview...',
    'homeopathy medical related statement questions',
    'Here are examples of homeopathy MCQs:',
    '1. Two-Statement Evaluation',
    'Statement I: First homeopathic rule.',
    'Statement II: Second homeopathic rule.',
    'A) Both correct',
    'B) Both false',
    'C) Only I',
    'D) Only II',
    'Answer: A',
  ].join('\n');
  const txtBlocks = splitMultiQuestionsInText(txtWithNoise);
  assert.equal(txtBlocks.length, 1);
  const q5 = parseStructuredQuestionText(txtBlocks[0]);
  assert.equal(q5.questionType, 'two_statement');
  assert.equal(q5.questionText.includes('Testbook'), false);
  assert.equal(q5.questionText.includes('homeopathy medical related'), false);
});

test('Phase 2.1: numeric (1)-(4) MCQs preserve A..E sub-statements as multiple_statement and resolve OCR cache outside repo', () => {
  const path = require('path');
  const qMulti = parseStructuredQuestionText([
    'Which of the following statements describe Vygotsky?',
    'A. Social interaction drives cognition.',
    'B. Private speech supports self-regulation.',
    'C. Memorization alone replaces scaffolding.',
    'D. Zone of proximal development guides instruction.',
    '(1) A, B and D only',
    '(2) B and C only',
    '(3) A and C only',
    '(4) A, B, C and D',
    'Correct answer: 1',
  ].join('\n'));
  assert.equal(qMulti.questionType, 'multiple_statement');
  assert.equal(qMulti.questionData.statements.length, 4);
  assert.equal(qMulti.options.A, 'A, B and D only');
  assert.equal(qMulti.correctOption, 'A');

  const cacheDir = resolveTesseractCacheDir();
  const repoRoot = path.resolve(__dirname, '..');
  assert.equal(cacheDir.startsWith(repoRoot), false, `Tesseract cache should be outside repo root: ${cacheDir}`);
});
