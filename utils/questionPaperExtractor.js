const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { resolveObjectURL } = require('node:buffer');
const path = require('path');
const sharp = require('sharp');
const Tesseract = require('tesseract.js');
const xlsx = require('xlsx');
const { GoogleGenAI } = require('@google/genai');

const { extractDocxContent } = require('./docxExtractor');
const { QUESTION_TYPES, normalizeQuestionType, normalizeOptionsSequences } = require('./examQuestionFormats');

const DEFAULT_TESSERACT_CACHE_DIR = path.join(os.tmpdir(), 'wca-tesseract-cache');

function resolveTesseractCacheDir() {
  const cacheDir = process.env.TESSERACT_CACHE_DIR
    ? path.resolve(process.env.TESSERACT_CACHE_DIR)
    : DEFAULT_TESSERACT_CACHE_DIR;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const cachedFile = path.join(cacheDir, 'eng.traineddata');
    if (!fs.existsSync(cachedFile)) {
      const candidates = [
        process.env.TESSERACT_LANG_PATH ? path.join(process.env.TESSERACT_LANG_PATH, 'eng.traineddata') : null,
        path.join(__dirname, '..', 'eng.traineddata'),
      ].filter(Boolean);
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          fs.copyFileSync(candidate, cachedFile);
          break;
        }
      }
    }
  } catch (_) {
    // Fallback gracefully to Tesseract default behavior if temp dir is unwritable
  }
  return cacheDir;
}

async function createOfflineAwareOcrWorker() {
  const cachePath = resolveTesseractCacheDir();
  return Tesseract.createWorker('eng', 1, { cachePath });
}

let pdfjsLib = null;
function getPdfJs() {
  if (!pdfjsLib) {
    pdfjsLib = require(path.join(path.dirname(require.resolve('pdf-parse')), 'lib/pdf.js/v1.10.100/build/pdf.js'));
  }
  return pdfjsLib;
}

/**
 * Installs minimal temporary DOM stubs required by pdfjs-dist v1.10 in Node when
 * reading operator lists / images, and returns a restore callback.
 */
function installScopedPdfDomStubs() {
  const prevImage = global.Image;
  const prevDocument = global.document;
  const hadImage = Object.prototype.hasOwnProperty.call(global, 'Image');
  const hadDocument = Object.prototype.hasOwnProperty.call(global, 'document');

  global.Image = class PdfNodeImageStub {
    get src() {
      return this._src;
    }
    set src(v) {
      this._src = v;
      if (this.onload) setImmediate(() => this.onload());
    }
  };
  const makeEl = () => ({
    sheet: { cssRules: [], insertRule: () => {} },
    getContext: () => ({
      font: '',
      fillText: () => {},
      getImageData: () => ({ data: [0, 0, 0, 255] }),
      measureText: () => ({ width: 10 }),
    }),
    setAttribute: () => {},
    appendChild: () => {},
    removeChild: () => {},
    style: {},
  });
  global.document = {
    createElement: makeEl,
    body: makeEl(),
    documentElement: { getElementsByTagName: () => [makeEl()] },
  };

  return () => {
    if (hadImage) global.Image = prevImage;
    else delete global.Image;
    if (hadDocument) global.document = prevDocument;
    else delete global.document;
  };
}

function multiplyMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function reconstructLinesFromTextItems(items) {
  const rows = new Map();
  for (const it of items || []) {
    if (!it || typeof it.str !== 'string') continue;
    const x = Number(it.transform?.[4]) || 0;
    const y = Number(it.transform?.[5]) || 0;
    const width = Number(it.width) || 0;
    const height = Math.abs(Number(it.transform?.[3]) || Number(it.height) || 10);
    const yKey = Math.round(y / 3) * 3;
    if (!rows.has(yKey)) rows.set(yKey, []);
    rows.get(yKey).push({ str: it.str, x, y, width, height });
  }

  const lines = [];
  const sortedYs = [...rows.keys()].sort((a, b) => b - a);
  for (const yKey of sortedYs) {
    const chunks = rows.get(yKey).sort((a, b) => a.x - b.x);
    let lineText = '';
    let prevEnd = null;
    let avgHeight = 10;
    for (const c of chunks) {
      if (c.height > 0) avgHeight = c.height;
      const gap = prevEnd === null ? 0 : (c.x - prevEnd);
      // Chrome/Skia PDFs often emit one glyph per item; insert space only on real word gaps
      const spaceThreshold = Math.max(1.8, avgHeight * 0.16);
      if (prevEnd !== null && gap > spaceThreshold && !lineText.endsWith(' ') && !c.str.startsWith(' ')) {
        lineText += ' ';
      }
      lineText += c.str;
      prevEnd = c.x + Math.max(c.width, c.str.length * avgHeight * 0.45);
    }
    const cleaned = lineText.replace(/\s+/g, ' ').trim();
    if (cleaned) {
      lines.push({ text: cleaned, y: yKey, x: chunks[0].x });
    }
  }
  return lines;
}

async function resolvePdfObjectImageBuffer(obj) {
  if (!obj) return null;
  if (typeof obj.src === 'string' && obj.src.startsWith('blob:')) {
    try {
      const blob = resolveObjectURL(obj.src);
      if (blob) {
        const buf = Buffer.from(await blob.arrayBuffer());
        const meta = await sharp(buf).metadata();
        return {
          buffer: buf,
          mimeType: meta.format === 'png' ? 'image/png' : 'image/jpeg',
          width: meta.width || 0,
          height: meta.height || 0,
        };
      }
    } catch (_) {
      return null;
    }
  }
  if (typeof obj.src === 'string' && obj.src.startsWith('data:image/')) {
    const commaIdx = obj.src.indexOf(',');
    if (commaIdx !== -1) {
      const buf = Buffer.from(obj.src.slice(commaIdx + 1), 'base64');
      try {
        const meta = await sharp(buf).metadata();
        return { buffer: buf, mimeType: obj.src.includes('png') ? 'image/png' : 'image/jpeg', width: meta.width || 0, height: meta.height || 0 };
      } catch (_) {
        return null;
      }
    }
  }
  if (obj.data && obj.width > 0 && obj.height > 0) {
    const ch = obj.kind === 1 ? 1 : (obj.kind === 2 ? 3 : 4);
    try {
      const pngBuf = await sharp(Buffer.from(obj.data), {
        raw: { width: obj.width, height: obj.height, channels: ch },
      }).png().toBuffer();
      return { buffer: pngBuf, mimeType: 'image/png', width: obj.width, height: obj.height };
    } catch (_) {
      return null;
    }
  }
  return null;
}

/**
 * Computes pixel variance & interior dark-ink ratio on cropped interior [12%..88%]
 * to discard blank backgrounds / outer card drop-shadows while keeping crisp text screenshots.
 */
async function analyzeImageNoiseProfile(imageObj) {
  try {
    const { data, info } = await sharp(imageObj.buffer)
      .resize({ width: 120, height: 120, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const w = info.width || 1;
    const h = info.height || 1;
    const xMin = Math.floor(w * 0.12);
    const xMax = Math.ceil(w * 0.88);
    const yMin = Math.floor(h * 0.12);
    const yMax = Math.ceil(h * 0.88);

    let interiorDarkPixels = 0;
    let interiorSum = 0;
    let interiorCount = 0;
    for (let y = yMin; y < yMax; y++) {
      for (let x = xMin; x < xMax; x++) {
        const v = data[y * w + x];
        interiorSum += v;
        interiorCount++;
        if (v < 185) interiorDarkPixels++;
      }
    }
    const count = interiorCount || 1;
    const mean = interiorSum / count;
    let variance = 0;
    for (let y = yMin; y < yMax; y++) {
      for (let x = xMin; x < xMax; x++) {
        const d = data[y * w + x] - mean;
        variance += d * d;
      }
    }
    const stdev = Math.sqrt(variance / count);
    const interiorDarkRatio = interiorDarkPixels / count;

    const sha1 = crypto.createHash('sha1').update(imageObj.buffer).digest('hex');
    return {
      sha1,
      interiorDarkRatio,
      stdev,
      // Box-shadow frames have <0.25% interior dark pixels and nearly zero interior stdev
      isBlankOrShadow: interiorDarkRatio < 0.0025 || stdev < 6,
      tooSmall: (imageObj.width > 0 && imageObj.height > 0) && (imageObj.width < 45 || imageObj.height < 28),
    };
  } catch (_) {
    return { sha1: crypto.randomUUID(), interiorDarkRatio: 0.1, stdev: 30, isBlankOrShadow: false, tooSmall: false };
  }
}

/**
 * Inspects every page of a PDF (bounded by optional maxPages), extracting positioned
 * text lines and filtered content images in top-to-bottom order.
 */
async function inspectPdfPages(buffer, { maxPages = null } = {}) {
  const restoreDom = installScopedPdfDomStubs();
  const pdfjs = getPdfJs();
  try {
    const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer), disableFontFace: true });
    const doc = loadingTask.promise ? await loadingTask.promise : await loadingTask;
    const pageLimit = maxPages ? Math.min(doc.numPages, maxPages) : doc.numPages;

    const rawPages = [];
    const hashCounts = new Map();

    for (let pageNum = 1; pageNum <= pageLimit; pageNum++) {
      const page = await doc.getPage(pageNum);
      const viewportHeight = Number(page.view?.[3]) || 792;
      const [tc, ops] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
      const textLines = reconstructLinesFromTextItems(tc.items);

      const ctmStack = [[1, 0, 0, 1, 0, 0]];
      const pageImages = [];
      const seenPageObj = new Set();

      for (let i = 0; i < ops.fnArray.length; i++) {
        const fn = ops.fnArray[i];
        const args = ops.argsArray[i];
        if (fn === pdfjs.OPS.save) {
          ctmStack.push([...ctmStack[ctmStack.length - 1]]);
        } else if (fn === pdfjs.OPS.restore) {
          if (ctmStack.length > 1) ctmStack.pop();
        } else if (fn === pdfjs.OPS.transform) {
          ctmStack[ctmStack.length - 1] = multiplyMatrix(ctmStack[ctmStack.length - 1], args);
        } else if (
          fn === pdfjs.OPS.paintImageXObject ||
          fn === pdfjs.OPS.paintJpegXObject
        ) {
          const name = args[0];
          if (seenPageObj.has(name)) continue;
          seenPageObj.add(name);

          const ctm = ctmStack[ctmStack.length - 1];
          const y0 = Number(ctm[5]) || 0;
          const y1 = (Number(ctm[5]) || 0) + (Number(ctm[1]) || 0) + (Number(ctm[3]) || 0);
          const x0 = Number(ctm[4]) || 0;
          const x1 = (Number(ctm[4]) || 0) + (Number(ctm[0]) || 0) + (Number(ctm[2]) || 0);
          const yTop = Math.max(y0, y1);
          const yBottom = Math.min(y0, y1);

          const rawObj = await new Promise((resolve) => {
            try {
              page.objs.get(name, resolve);
            } catch (_) {
              resolve(null);
            }
          });
          const decoded = await resolvePdfObjectImageBuffer(rawObj);
          if (!decoded) continue;

          const profile = await analyzeImageNoiseProfile(decoded);
          if (profile.isBlankOrShadow || profile.tooSmall) continue;

          hashCounts.set(profile.sha1, (hashCounts.get(profile.sha1) || 0) + 1);
          pageImages.push({
            name,
            pageNumber: pageNum,
            yTop,
            yBottom,
            xLeft: Math.min(x0, x1),
            xRight: Math.max(x0, x1),
            width: decoded.width,
            height: decoded.height,
            mimeType: decoded.mimeType,
            buffer: decoded.buffer,
            sha1: profile.sha1,
          });
        }
      }

      rawPages.push({
        pageNumber: pageNum,
        height: viewportHeight,
        textLines,
        images: pageImages,
      });
    }

    // Drop images whose exact bytes repeat across >= 2 pages (watermarks / header logos)
    const multiPage = doc.numPages >= 2;
    let ignoredImageCount = 0;
    for (const p of rawPages) {
      p.images = p.images.filter((img) => {
        if (multiPage && (hashCounts.get(img.sha1) || 0) >= 2) {
          ignoredImageCount++;
          return false;
        }
        return true;
      });
    }

    return { numPages: doc.numPages, pages: rawPages, ignoredImageCount };
  } finally {
    restoreDom();
  }
}

const BOILERPLATE_PATTERNS = [
  /^(?:www\.|https?:\/\/)\S+$/i,
  /^page\s*\d+(?:\s*(?:of|\/)\s*\d+)?$/i,
  /^\d+\s*\/\s*\d+$/,
  /^candidate\s*details$/i,
  /^(?:application|roll|registration|enrolment|hall\s*ticket|admit\s*card)\s*(?:no|number|id)?\s*[:\-]/i,
  /^(?:candidate\s*name|student\s*name|father(?:'s)?\s*name|mother(?:'s)?\s*name)\s*[:\-]/i,
  /^name\s*:\s*0+$/i,
  /^(?:exam\s*date|test\s*date|date\s*of\s*exam|slot|shift|batch|session|paper\s*language|medium|test\s*cent(?:er|re))\s*[:\-]?/i,
  /^(?:general\s+instructions|important\s+instructions|instructions\s+to\s+(?:the\s+)?candidates?)\s*:?$/i,
  /^(?:all\s+questions\s+are\s+compulsory|each\s+question\s+carries|there\s+(?:is|will\s+be)\s+(?:no\s+)?negative\s+marking|use\s+(?:only\s+)?(?:blue|black)\s+(?:ball\s*point\s*)?pen|do\s+not\s+write|rough\s+work)\b/i,
  /^(?:national\s+teachers?\s+eligibility\s+test|candidate\s+response\s+sheet|provisional\s+(?:answer\s+)?keys?)\b/i,
  /^\(\s*\d{4}\s*\)\s*provisional\s*keys?$/i,
  /^(?:copyright|©|all\s+rights\s+reserved)\b/i,
];

function isBoilerplateLine(text) {
  const clean = String(text || '').trim();
  if (!clean) return true;
  const unnumbered = clean.replace(/^(?:\d{1,3}[\.\)]\s*|[•\-*]\s*)/, '').trim();
  if (BOILERPLATE_PATTERNS.some((re) => re.test(clean) || re.test(unnumbered))) return true;
  if (/^(?:TIME\s*LEFT|TOTAL\s*QUESTIONS|MAX(?:IMUM)?\s*MARKS|DURATION)\s*[:\-]/i.test(unnumbered)) return true;
  return false;
}

/**
 * Identifies repeated headers/footers across multiple pages by normalizing digits,
 * plus document-level candidate/instruction boilerplate.
 */
function buildUnifiedDocumentStream(pages) {
  const normalizedMarginFreq = new Map();
  if (pages.length >= 2) {
    for (const p of pages) {
      const seenOnPage = new Set();
      const lines = p.textLines || [];
      for (let idx = 0; idx < lines.length; idx++) {
        // Focus on physical top/bottom margin bands or edge page lines (never mid-body content)
        const inPhysicalMargin = lines[idx].y > (p.height - 70) || lines[idx].y < 55;
        const isEdgeLine = idx === 0 || idx === lines.length - 1;
        if (!inPhysicalMargin && !isEdgeLine) continue;
        const norm = lines[idx].text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
        if (norm.length >= 3 && !seenOnPage.has(norm)) {
          seenOnPage.add(norm);
          normalizedMarginFreq.set(norm, (normalizedMarginFreq.get(norm) || 0) + 1);
        }
      }
    }
  }

  let ignoredNoiseCount = 0;
  const stream = [];
  let inInstructionsSection = false;
  let seenAnyQuestionStart = false;

  const isStructuralQuestionLine = (text) =>
    /^(?:question\s*id\b|id\s*[:\-]\s*[a-z0-9_\-]+$|topic(?:\s*name)?\s*[:\-]|subject\s*[:\-]|chapter\s*[:\-]|#\s*\d+\b|correct\s*(?:answer|option)\b|answer\s*key\b|ans(?:wer)?\s*[:=\-.]|q(?:uestion)?\.?\s*\d+|statement\s*(?:I{1,2}|1|2)\b|assertion\b|reason\b|explanation\b)/i.test(
      String(text || '').trim()
    );

  for (const p of pages) {
    const pageItems = [];
    for (const tl of p.textLines || []) {
      const norm = tl.text.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
      const inPhysicalMargin = tl.y > (p.height - 70) || tl.y < 55;
      const freq = normalizedMarginFreq.get(norm) || 0;
      const isRepeatedMargin =
        pages.length >= 2 &&
        !isStructuralQuestionLine(tl.text) &&
        ((inPhysicalMargin && freq >= 2) || freq >= Math.max(3, Math.ceil(pages.length * 0.6)));

      if (isRepeatedMargin || isBoilerplateLine(tl.text)) {
        ignoredNoiseCount++;
        continue;
      }

      if (/^(?:general\s+instructions|important\s+instructions|instructions\s+to\s+candidates?)\b/i.test(tl.text)) {
        inInstructionsSection = true;
        ignoredNoiseCount++;
        continue;
      }

      if (inInstructionsSection && /^(?:\d+[\.\)]|[•\-*])\s*(?:all\s+questions|each\s+question|there\s+is|negative\s+mark|use\s+only|do\s+not|candidates?\s+(?:must|should|are\s+advised)|total\s+time|read\s+the\s+instructions)/i.test(tl.text)) {
        ignoredNoiseCount++;
        continue;
      }

      if (isQuestionStartMarker(tl.text) || /^question\s*id\s*:/i.test(tl.text)) {
        inInstructionsSection = false;
        seenAnyQuestionStart = true;
      }

      if (inInstructionsSection && !seenAnyQuestionStart) {
        // Skip numbered instruction bullets before Q1 starts
        ignoredNoiseCount++;
        continue;
      }

      // Skip standalone title lines before any question has started unless it looks like a question/passage
      if (!seenAnyQuestionStart && p.pageNumber === 1 && tl.text.length < 75 &&
        !/\?$|:$|^(?:Q\.?\s*\d+|#\s*\d+|Assertion|Statement\s*I|Given\s+below)/i.test(tl.text) &&
        (/^[A-Z0-9\s()\-:./]{6,}$/.test(tl.text) || /(?:EXAMINATION|MOCK\s+TEST|QUESTION\s+PAPER|MODEL\s+PAPER|ENTRANCE|TEST\s*\(\d{4}\))/i.test(tl.text))) {
        ignoredNoiseCount++;
        continue;
      }

      pageItems.push({ kind: 'text', pageNumber: p.pageNumber, y: tl.y, text: tl.text });
    }

    for (const img of p.images || []) {
      pageItems.push({ kind: 'image', pageNumber: p.pageNumber, y: img.yTop, image: img });
    }

    // Reading order within page: top to bottom (y descending), text slightly before same-y image
    pageItems.sort((a, b) => {
      if (Math.abs(b.y - a.y) > 4) return b.y - a.y;
      if (a.kind === b.kind) return 0;
      return a.kind === 'text' ? -1 : 1;
    });

    stream.push(...pageItems);
  }

  return { stream, ignoredNoiseCount };
}

function isQuestionStartMarker(line) {
  const t = String(line || '').trim();
  if (!t) return false;
  const stripped = t.replace(/^#{1,6}\s*/, '').trim();
  if (/^#\s*\d+\b/.test(t)) return true;
  if (/^(?:Q(?:uestion)?\.?\s*(?:No\.?\s*)?\d+\b(?:\s*[\.\):\-]|\s*$|\s+[A-Za-z]))/i.test(stripped)) return true;
  if (/^\d{1,3}[\.\)]\s+\S/.test(stripped) && !/^\(\d\)/.test(stripped)) {
    return true;
  }
  return false;
}

function extractInlineMetadata(text) {
  const t = String(text || '').trim();
  const meta = {};

  const numHash = t.match(/^#\s*(\d+)\b\s*(.*)$/);
  if (numHash) {
    meta.questionNumber = Number(numHash[1]);
    let rem = numHash[2].trim();
    // Handle split-line "# 41 Question" + "ID:2041" where "Question" is only part of "Question ID"
    if (/^(?:Question|Q|ID)$/i.test(rem)) rem = '';
    meta.remainder = rem;
  } else {
    const qHeading = t.match(/^(?:#{1,6}\s*)?(?:Q(?:uestion)?\.?\s*(?:No\.?\s*)?)(\d+)\b\s*[\.\):\-]?\s*(.*)$/i);
    if (qHeading) {
      meta.questionNumber = Number(qHeading[1]);
      meta.remainder = (qHeading[2] || '').trim();
    }
  }

  const qidMatch = t.match(/(?:Question\s*)?ID\s*[:\-]\s*([A-Za-z0-9_\-]+)/i) ||
    t.match(/Question\s*ID\s*[:\-]?\s*([A-Za-z0-9_\-]+)/i);
  if (qidMatch) meta.sourceQuestionId = qidMatch[1].trim();

  const topicMatch = t.match(/Topic\s*(?:Name)?\s*[:\-]\s*(.+?)(?=(?:\s+(?:Subject|Chapter|Correct|Marks)\s*[:\-]|$))/i);
  if (topicMatch) meta.topic = topicMatch[1].trim();

  const subjectMatch = t.match(/Subject\s*[:\-]\s*(.+?)(?=(?:\s+(?:Topic|Chapter|Correct|Marks)\s*[:\-]|$))/i);
  if (subjectMatch) meta.subject = subjectMatch[1].trim();

  const chapterMatch = t.match(/Chapter\s*[:\-]\s*(.+?)(?=(?:\s+(?:Topic|Subject|Correct|Marks)\s*[:\-]|$))/i);
  if (chapterMatch) meta.chapter = chapterMatch[1].trim();

  const ansMatch = t.match(/^(?:Correct\s*(?:Answer|Option)|Answer\s*Key|Ans(?:wer)?|Key)\s*(?:[:=\-.]\s*(.+)|\s+(\(?[A-Da-d1-4]\)?(?:\s|$).*))$/i);
  if (ansMatch) {
    meta.rawAnswerLine = (ansMatch[1] || ansMatch[2] || '').trim();
  }

  return meta;
}

function parseExplicitCorrectAnswer(rawAns, optionStyle = 'alpha') {
  if (!rawAns || typeof rawAns !== 'string') return { letter: null, ambiguous: false };
  const s = rawAns.trim();
  if (!s) return { letter: null, ambiguous: false };

  // Detect OCR symbol substitutions ("¢", "€"), "?" or multiple answers -> uncertain, never guess
  if (/[?¢€©]|unsure|tbd|none|drop/i.test(s) || /^[A-D1-4]\s*[,&\/]\s*[A-D1-4]/i.test(s)) {
    return { letter: null, ambiguous: true };
  }

  const romanMap = { i: 'A', ii: 'B', iii: 'C', iv: 'D' };
  const romanMatch = s.match(/^\(?(iv|iii|ii|i)\)?(?:[\.\)\s:]|$)/i);
  if (romanMatch) {
    return { letter: romanMap[romanMatch[1].toLowerCase()], ambiguous: false };
  }

  const alphaMatch = s.match(/^\(?([A-D])\)?(?:[\.\)\s:]|$)/i);
  if (alphaMatch) return { letter: alphaMatch[1].toUpperCase(), ambiguous: false };

  const numMatch = s.match(/^\(?([1-4])\)?(?:[\.\)\s:]|$)/);
  if (numMatch) {
    const map = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
    return { letter: map[numMatch[1]], ambiguous: false };
  }

  const optionWord = s.match(/Option\s*[:\-]?\s*\(?(iv|iii|ii|i|[A-D1-4])\)?/i);
  if (optionWord) {
    const rawTok = optionWord[1];
    const lowerTok = rawTok.toLowerCase();
    if (romanMap[lowerTok]) {
      return { letter: romanMap[lowerTok], ambiguous: false };
    }
    const ch = rawTok.toUpperCase();
    const map = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
    return { letter: map[ch] || ch, ambiguous: false };
  }

  return { letter: null, ambiguous: false };
}

function isSearchOrPromoNoiseLine(line) {
  const t = String(line || '').trim();
  if (!t) return false;
  if (/^[•\-*]$/.test(t)) return true;
  if (/^https?:\/\/\S+$/i.test(t)) return true;
  if (/^(?:For\s+more\s+practice|Tell\s+me\s+which|Show\s+all|Testbook|Byju'?s|Toppr|Vedantu|IndiaBIX|Sanfoundry|www\.\S+|Objective\s+Question\s+with\s+Answer\b|Multiple\s+Choice\s+Questions\s*:\s*Examples|#\s*Answer\s*\(Detailed\s+Solution|Here\s+are\s+(?:some\s+)?examples\s+of\b|(?:Choose|Select)\s+(?:a|the)\s+question\s+type\b)/i.test(t)) {
    return true;
  }
  if (/^(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+\d{1,2},\s+\d{4}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+\d{4})\s+—/i.test(t)) {
    return true;
  }
  // Bare lowercase search query topic heading like "homeopathy medical related statement questions"
  if (/^[a-z][a-z0-9\s\-]{10,75}\b(?:questions?|mcqs?)$/.test(t)) {
    return true;
  }
  return false;
}

function normalizeOcrText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function updateParenBalance(balance, text) {
  let depth = balance;
  for (const ch of String(text || '')) {
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
  }
  return depth;
}

function splitMultiQuestionsInText(text) {
  const clean = normalizeOcrText(text);
  if (!clean) return [];
  const lines = clean.split('\n');
  const blocks = [];
  let current = [];
  let sawAnswerInCurrent = false;
  let sawOptionsInCurrent = false;

  const isBoundary = (line, idx) => {
    const l = line.trim();
    if (!l) return false;
    const stripped = l.replace(/^#{1,6}\s*/, '').trim();
    if (/^#\s*\d+\b/.test(l)) return true;
    if (/^(?:Q(?:uestion)?\.?\s*(?:No\.?\s*)?\d+\b(?:\s*[\.\):\-]|\s*$|\s+[A-Za-z]))/i.test(stripped)) return true;
    if (/^\d{1,3}\.\s+\S/.test(l)) {
      const prevChunk = current.join('\n');
      const numVal = Number(l.match(/^(\d{1,3})\./)[1]);
      // Do not split dotted numeric option 1. when followed by 2. inside the same question
      if (numVal === 1 && !sawOptionsInCurrent && !sawAnswerInCurrent && current.length > 0 && /^\s*2\.\s+\S/.test(lines[idx + 1] || '')) {
        return false;
      }
      // Do not split dotted numeric options 2., 3., 4. into separate questions mid-block
      if (numVal >= 2 && numVal <= 4 && !sawAnswerInCurrent && current.length > 0 && !/\b(?:4|D)[\.\)]\s+\S/.test(prevChunk)) {
        return false;
      }
      if (current.length === 0 || sawOptionsInCurrent || sawAnswerInCurrent || /\(?[D4]\)?[\.\)]/.test(prevChunk)) {
        return true;
      }
      // If accumulated prefix only had unrelated search-snippet lines before Q1, replace it
      if (current.every((x) => !x.trim() || isSearchOrPromoNoiseLine(x))) {
        current = [];
        return false;
      }
    }
    if (sawAnswerInCurrent) {
      if (/^(?:Explanation|Solution|Rationale|Note)\s*[:\-]/i.test(l)) return false;
      // Keep wrapped parenthetical / continuation lines of an Answer or Explanation attached
      const lastLine = [...current].reverse().find((x) => x.trim().length > 0) || '';
      const answerTail = current.slice(Math.max(0, current.length - 5)).join('\n');
      const parenBalance = updateParenBalance(0, answerTail);
      const isNewQuestionLine = isQuestionStartMarker(l) ||
        /^(?:Statement|Clinical\s+Case|Consider\s+the\s+following|Assertion)\s*[:\-(]/i.test(l);
      if (!isNewQuestionLine && (parenBalance > 0 || /^[a-z)\]]/.test(l) || /\([^)]*$/.test(lastLine))) {
        return false;
      }
      if (!isSearchOrPromoNoiseLine(l)) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (isSearchOrPromoNoiseLine(trimmed)) {
      continue;
    }
    if (isBoundary(line, i) && current.some((x) => x.trim().length > 0)) {
      blocks.push(current.join('\n').trim());
      current = [];
      sawAnswerInCurrent = false;
      sawOptionsInCurrent = false;
    }
    current.push(line);
    if (current.length > 1 && /^(?:[•\-*]\s*)?(?:\(?[A-Da-d1-4€¢@][\.\)]|\(?(?:iv|iii|ii|i)\)?[\.\)])\s+\S/.test(trimmed)) sawOptionsInCurrent = true;
    if (/^(?:Correct\s*(?:Answer|Option)|Answer\s*Key|Ans(?:wer)?|Key)\s*(?:[:=\-.]+(?:\s|$)|\s+(?:iv|iii|ii|i|[A-Da-d1-4])\b)/i.test(trimmed)) {
      sawAnswerInCurrent = true;
    }
  }
  if (current.some((x) => x.trim().length > 0)) {
    blocks.push(current.join('\n').trim());
  }
  return blocks;
}

/**
 * Attempts to extract structured Match List I / List II rows cleanly without inventing content.
 */
function parseMatchListTable(lines) {
  const rows = [];
  for (const rawLine of lines || []) {
    const line = String(rawLine || '').trim();
    // Standard clean formats: "A. Item left | I. Item right" or "A - Left :: I - Right" or "(A) Left   I. Right"
    const piped = line.match(/^([A-D1-4])[\.\)]?\s+(.+?)\s*\|\s*(I{1,3}|IV|V|[1-4])[\.\)]?\s+(.+)$/i);
    if (piped) {
      rows.push({
        label: piped[1].toUpperCase(),
        left: piped[2].trim(),
        rightLabel: piped[3].toUpperCase(),
        right: piped[4].trim(),
      });
      continue;
    }
    const splitCol = line.match(/^([A-D])[\.\)]\s+(.{3,}?)\s{2,}(I{1,3}|IV|[1-4])[\.\)]\s+(.{3,})$/);
    if (splitCol) {
      rows.push({
        label: splitCol[1],
        left: splitCol[2].trim(),
        rightLabel: splitCol[3],
        right: splitCol[4].trim(),
      });
    }
  }
  return rows.length >= 2 ? { headers: ['List I', 'List II'], rows } : null;
}

/**
 * Multi-signal quality evaluator: inspects table fragmentation, Match List option syntax,
 * unusual OCR currency/pipe artifacts, and option/stem completeness rather than trusting
 * average Tesseract confidence alone.
 */
function evaluateExtractionQuality({
  stemLines,
  questionText,
  options,
  parsedAns,
  confidence,
  isMatrixQuestion,
  parsedTable,
  baseReviewReasons = [],
  baseUncertainFields = [],
}) {
  const reviewReasons = [...baseReviewReasons];
  const uncertainFields = [...baseUncertainFields];

  if (parsedAns.ambiguous) {
    reviewReasons.push('ambiguous_correct_answer');
    uncertainFields.push('correctOption');
  } else if (!parsedAns.letter) {
    reviewReasons.push('missing_correct_answer');
    uncertainFields.push('correctOption');
  }

  for (const key of ['A', 'B', 'C', 'D']) {
    if (!options[key] || !options[key].trim()) {
      if (!reviewReasons.includes('incomplete_options')) reviewReasons.push('incomplete_options');
      uncertainFields.push(`options.${key}`);
    }
  }

  if (!questionText || !questionText.trim()) {
    if (!reviewReasons.includes('missing_question_text')) reviewReasons.push('missing_question_text');
    uncertainFields.push('questionText');
  }

  const allText = `${stemLines.join('\n')}\n${Object.values(options).join('\n')}`;

  // Detect OCR substitution artifacts ("¢", "€", "©", stray pipes, replacement glyph)
  if (/[€¢©\uFFFD]/.test(allText) || /\|/.test(Object.values(options).join(' '))) {
    reviewReasons.push('unusual_ocr_characters');
  }

  // Detect corrupted Match List / coding options (case-sensitive code pairs like A-I, B-II, C-III, D-IV)
  const optionVals = ['A', 'B', 'C', 'D'].map((k) => options[k] || '').filter(Boolean);
  const looksLikeMatchingCodes = optionVals.filter((o) =>
    /\b[AB]\s*[-–]?\s*(?:IV|III|II|I|[1-4])\b.*[,;\s]+\b[B-D]\s*[-–]?\s*(?:IV|III|II|I|[1-4])\b/.test(o)
  ).length >= 2;

  if (isMatrixQuestion || looksLikeMatchingCodes) {
    for (const key of ['A', 'B', 'C', 'D']) {
      const optVal = options[key] || '';
      if (!optVal) continue;
      // Clean match code has all four letters A..D paired with Roman I..IV (or 1..4)
      const validPairs = optVal.match(/\b([A-D])\s*[-–]?\s*(I{1,3}|IV|[1-4])\b/g) || [];
      const seenLetters = new Set(validPairs.map((p) => p[0].toUpperCase()));
      const hasGarbledToken = /\b(?:A[dJLM1]|A-V|C-L|BI+\b|DI+\b|CT|AdV)\b/.test(optVal);
      if (seenLetters.size < 4 || hasGarbledToken) {
        if (!reviewReasons.includes('corrupted_option_tokens')) {
          reviewReasons.push('corrupted_option_tokens');
        }
        uncertainFields.push(`options.${key}`);
      }
    }
  }

  // Detect broken table/matrix stem OCR (e.g. fragmented 1-2 char tokens, stray pipes outside clean rows, or unparsed List I/II grids)
  if (isMatrixQuestion) {
    const cleanRowCount = parsedTable?.rows?.length || 0;
    const nonRowLines = stemLines.filter((l) => {
      const s = l.trim();
      if (!s || /^(?:Match\s*List|Choose\s*the\s*correct|Options?)/i.test(s)) return false;
      if (cleanRowCount >= 2 && /^([A-D1-4])[\.\)]?\s+.+?(?:\|\s*|\s{2,})(I{1,3}|IV|V|[1-4])[\.\)]?\s+.+$/i.test(s)) {
        return false;
      }
      return true;
    });
    const shortNoiseLines = nonRowLines.filter((l) => {
      const s = l.trim();
      return s.length > 0 && s.length <= 25 &&
        (/[|©\[\]—]{2,}|\b[A-Z]{1,2}\b.*\b[A-Z]{1,2}\b/.test(s) || /^[A-Za-z0-9\s|©\-]{1,12}$/.test(s));
    });
    if (!parsedTable || shortNoiseLines.length >= 1 || /\|/.test(nonRowLines.join('\n'))) {
      reviewReasons.push('corrupted_table_ocr');
      if (!parsedTable) reviewReasons.push('unsupported_matrix_format');
      uncertainFields.push('questionText');
    }
  }

  if (typeof confidence === 'number') {
    const minConfidence = isMatrixQuestion ? 0.80 : 0.68;
    if (confidence > 0 && confidence < minConfidence) {
      reviewReasons.push('low_ocr_confidence');
    }
  }

  return {
    reviewReasons: [...new Set(reviewReasons)],
    uncertainFields: [...new Set(uncertainFields)],
  };
}

/**
 * Parses a single question text block into one of the 9 Phase 1 MCQ formats
 * while preserving exact wording, numbering, statement order, special characters,
 * and flagging uncertain OCR or missing answers instead of guessing.
 */
function parseStructuredQuestionText(rawBlock, baseMeta = {}) {
  const raw = normalizeOcrText(rawBlock);
  if (!raw) return null;

  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return null;

  let questionNumber = baseMeta.questionNumber ?? null;
  let sourceQuestionId = baseMeta.sourceQuestionId ?? null;
  let topic = baseMeta.topic ?? null;
  let subject = baseMeta.subject ?? null;
  let chapter = baseMeta.chapter ?? null;
  let explicitAnswerText = baseMeta.rawAnswerLine ?? null;
  let inAnswerOrExplanation = false;
  let answerParenBalance = 0;
  let explanationLines = [];
  let passageLines = [];

  const bodyLines = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isBoilerplateLine(line) || isSearchOrPromoNoiseLine(line)) continue;

    if (
      inAnswerOrExplanation &&
      !/^(?:Explanation|Solution|Rationale|Correct\s*(?:Answer|Option)|Answer\s*Key|Ans(?:wer)?|Key)\b/i.test(line)
    ) {
      if (answerParenBalance > 0 || /^[a-z)\]]/.test(line)) {
        answerParenBalance = updateParenBalance(answerParenBalance, line);
        const cleanedCont = line.replace(/^\(/, '').replace(/\)\.?$/, '').trim();
        if (cleanedCont) explanationLines.push(cleanedCont);
        if (answerParenBalance === 0 && /\)\.?$/.test(line)) {
          inAnswerOrExplanation = false;
        }
        continue;
      }
      inAnswerOrExplanation = false;
    }

    // Inline metadata lines (handles split-line "# 41 Question" + "ID:2041")
    if (/^(?:#\s*\d+|(?:Question\s*)?ID\s*[:\-]|Topic\s*(?:Name)?\s*:|Subject\s*:|Chapter\s*:)/i.test(line)) {
      const m = extractInlineMetadata(line);
      if (m.questionNumber !== undefined && questionNumber === null) questionNumber = m.questionNumber;
      if (m.sourceQuestionId && !sourceQuestionId) sourceQuestionId = m.sourceQuestionId;
      if (m.topic && !topic) topic = m.topic;
      if (m.subject && !subject) subject = m.subject;
      if (m.chapter && !chapter) chapter = m.chapter;
      if (m.remainder && !/^(?:(?:Question\s*)?ID|Topic|Subject|Chapter|Question)$/i.test(m.remainder)) {
        bodyLines.push(m.remainder);
      }
      continue;
    }

    // Skip orphan "Question" word left over after split "# 41 Question" / "ID:2041"
    if (bodyLines.length === 0 && /^Question$/i.test(line) && (questionNumber !== null || sourceQuestionId !== null)) {
      continue;
    }

    const ansLineMatch = line.match(/^(?:Correct\s*(?:Answer|Option)|Answer\s*Key|Ans(?:wer)?|Key)\s*(?:[:=\-.]\s*(.+)|\s+(\(?(?:iv|iii|ii|i|[A-Da-d1-4])\)?(?:\s|$).*))$/i);
    if (ansLineMatch) {
      explicitAnswerText = (ansLineMatch[1] || ansLineMatch[2] || '').trim();
      inAnswerOrExplanation = true;
      answerParenBalance = updateParenBalance(0, explicitAnswerText);
      const parenNote = explicitAnswerText.match(/^(?:\(?[A-D1-4]\)?[^()]*)\(([^)]{8,})\)\.?$/);
      if (parenNote) {
        explanationLines.push(parenNote[1].trim());
      } else {
        const openParenNote = explicitAnswerText.match(/^(?:\(?[A-D1-4]\)?[^()]*)\(([^()]+)$/);
        if (openParenNote && openParenNote[1].trim()) {
          explanationLines.push(openParenNote[1].trim());
        }
      }
      continue;
    }

    if (/^(?:Explanation|Solution|Rationale)\s*[:\-]/i.test(line)) {
      inAnswerOrExplanation = true;
      explanationLines.push(line.replace(/^(?:Explanation|Solution|Rationale)\s*[:\-]\s*/i, '').trim());
      continue;
    }

    if (bodyLines.length === 0) {
      const qPrefix = line.match(/^(?:(?:#{1,6}\s*)?Q(?:uestion)?\.?\s*(?:No\.?\s*)?(\d+)\s*[\.\):\-]?\s*|Q(\d+)\s+(?=[A-Z])|(\d{1,3})[\.\)]\s+)(.*)$/i);
      if (qPrefix) {
        if (questionNumber === null) questionNumber = Number(qPrefix[1] || qPrefix[2] || qPrefix[3]);
        const rest = (qPrefix[4] || '').trim();
        if (rest) bodyLines.push(rest);
        continue;
      }
    }

    bodyLines.push(line);
  }

  // Detect whether trailing numeric options (1)-(4) / 1.-4. or lowercase Roman (i)-(iv) exist
  // so preceding A..E or I..IV statements aren't misread as options
  const numOptRe = /^(?:[•\-*]\s*)?(?:\(([1-4])\)|([1-4])\s*[\.\)])\s+(.+)$/;
  const romanOptRe = /^(?:[•\-*]\s*)?(?:\((iv|iii|ii|i)\)|(iv|iii|ii|i)\s*[\.\)])\s+(.+)$/;
  const alphaOptRe = /^(?:[•\-*]\s*)?\(?([A-Da-d])\s*[\.\)]\s*(.+)$/;
  const numericOptIndices = [];
  const romanOptIndices = [];
  for (let idx = 0; idx < bodyLines.length; idx++) {
    if (numOptRe.test(bodyLines[idx])) numericOptIndices.push(idx);
    if (romanOptRe.test(bodyLines[idx])) romanOptIndices.push(idx);
  }
  const hasTrailingNumericOptions = numericOptIndices.length >= 2;
  const hasTrailingRomanOptions = !hasTrailingNumericOptions && romanOptIndices.length >= 2 &&
    !bodyLines.some((l) => alphaOptRe.test(l));
  const firstNumericOptIdx = hasTrailingNumericOptions ? numericOptIndices[0] : -1;

  const options = { A: '', B: '', C: '', D: '' };
  let optionStyle = 'alpha';
  const optionLabels = {};
  const preOptionLines = [];
  let activeOptionKey = null;
  let inOptionsSection = false;
  const ocrRecoveredReasons = [];
  const ocrRecoveredFields = [];
  const numToAlpha = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
  const romanToAlpha = { i: 'A', ii: 'B', iii: 'C', iv: 'D' };

  for (let i = 0; i < bodyLines.length; i++) {
    const line = bodyLines[i];
    if (/^Options?\s*:?\s*$/i.test(line)) {
      inOptionsSection = true;
      continue;
    }

    // Check numeric options first
    const numMatch = line.match(numOptRe);
    if (numMatch) {
      const numStr = numMatch[1] || numMatch[2];
      // Lookahead guard: OCR sometimes reads option "a)" as "3)" directly before "b)"
      const nextLine = bodyLines[i + 1] || '';
      if (numStr === '3' && !options.A && /^(?:[•\-*]\s*)?\(?b[\.\)]\s+/i.test(nextLine)) {
        optionStyle = 'alpha';
        activeOptionKey = 'A';
        options.A = numMatch[3].trim();
        inOptionsSection = true;
        ocrRecoveredReasons.push('ocr_option_prefix_recovered');
        ocrRecoveredFields.push('options.A');
        continue;
      }

      const key = numToAlpha[numStr];
      if (inOptionsSection || numStr === '1' || options.A !== '' || hasTrailingNumericOptions) {
        optionStyle = 'numeric';
        optionLabels[key] = numStr;
        activeOptionKey = key;
        options[key] = numMatch[3].trim();
        inOptionsSection = true;
        continue;
      }
    }

    // Check lowercase Roman numeral options (i, ii, iii, iv) when trailing Roman options are detected
    if (hasTrailingRomanOptions) {
      const romanMatch = line.match(romanOptRe);
      if (romanMatch) {
        const romStr = (romanMatch[1] || romanMatch[2]).toLowerCase();
        const key = romanToAlpha[romStr];
        if (key && (inOptionsSection || romStr === 'i' || options.A !== '')) {
          optionStyle = 'roman';
          optionLabels[key] = romStr;
          activeOptionKey = key;
          options[key] = romanMatch[3].trim();
          inOptionsSection = true;
          continue;
        }
      }
    }

    // If trailing numeric options exist and we haven't reached them yet, keep A..E statements in stem!
    if (hasTrailingNumericOptions && i < firstNumericOptIdx) {
      preOptionLines.push(line);
      continue;
    }

    const alphaMatch = line.match(alphaOptRe);
    if (alphaMatch && !/\|/.test(line) && (inOptionsSection || alphaMatch[1].toUpperCase() === 'A' || options.A !== '')) {
      const rawAlpha = alphaMatch[1];
      const key = rawAlpha.toUpperCase();
      optionStyle = 'alpha';
      optionLabels[key] = rawAlpha;
      activeOptionKey = key;
      options[key] = alphaMatch[2].trim();
      inOptionsSection = true;
      continue;
    }

    // Recover OCR-corrupted option C prefixes ("¢)" or "€)" between option B and option D)
    if (options.B && !options.C) {
      const corruptCMatch = line.match(/^(?:[•\-*]\s*)?[¢€©@][\.\)]\s*(.+)$/);
      const nextLine = bodyLines[i + 1] || '';
      if (corruptCMatch && (!nextLine || /^(?:[•\-*]\s*)?\(?d[\.\)]\s+/i.test(nextLine))) {
        optionStyle = 'alpha';
        activeOptionKey = 'C';
        options.C = corruptCMatch[1].trim();
        inOptionsSection = true;
        ocrRecoveredReasons.push('ocr_option_prefix_recovered');
        ocrRecoveredFields.push('options.C');
        continue;
      }
    }

    if (activeOptionKey && inOptionsSection) {
      options[activeOptionKey] = `${options[activeOptionKey]} ${line}`.trim();
    } else {
      preOptionLines.push(line);
    }
  }

  // Classify & build structured question fields from preOptionLines without downgrading!
  const stemText = preOptionLines.join('\n').trim();
  const parsed = classifyStructuredStem(preOptionLines, stemText);
  const isMatrixQuestion = /(?:match\s*(?:list\s*I\b|the\s*following|column)|list\s*I\b[\s\S]{0,160}list\s*II\b)/i.test(stemText);
  const parsedTable = isMatrixQuestion ? (baseMeta.tableData || parseMatchListTable(preOptionLines)) : (baseMeta.tableData || null);

  if (baseMeta.hasImageDiagram && baseMeta.imageDataUrl) {
    parsed.questionType = parsed.questionType === 'standard_mcq' ? 'image_based' : parsed.questionType;
  }

  const parsedAns = parseExplicitCorrectAnswer(explicitAnswerText, optionStyle);
  Object.assign(options, normalizeOptionsSequences(options, { questionType: parsed.questionType }));

  const extraReasons = [...(baseMeta.reviewReasons || []), ...ocrRecoveredReasons];
  const extraUncertain = [...(baseMeta.uncertainFields || []), ...ocrRecoveredFields];
  if (parsed.ambiguousStructure) {
    if (!extraReasons.includes('ambiguous_question_structure')) {
      extraReasons.push('ambiguous_question_structure');
    }
    if (!extraUncertain.includes('questionType')) {
      extraUncertain.push('questionType');
    }
  }
  const { reviewReasons, uncertainFields } = evaluateExtractionQuality({
    stemLines: preOptionLines,
    questionText: parsed.questionText || stemText,
    options,
    parsedAns,
    confidence: baseMeta.confidence,
    isMatrixQuestion,
    parsedTable,
    baseReviewReasons: extraReasons,
    baseUncertainFields: extraUncertain,
  });

  // Never silently collapse Match List / Matrix questions into clean standard_mcq when table OCR fails:
  // attach source question image as image_based (valid Phase 1 schema) when available, else structured multiple_statement.
  let finalImageUrl = baseMeta.imageDataUrl || null;
  if (isMatrixQuestion) {
    if (reviewReasons.includes('corrupted_table_ocr') || reviewReasons.includes('corrupted_option_tokens')) {
      if (baseMeta.sourceImageDataUrl) {
        parsed.questionType = 'image_based';
        finalImageUrl = baseMeta.sourceImageDataUrl;
      }
    } else if (parsedTable && parsedTable.rows.length >= 2) {
      parsed.questionType = 'multiple_statement';
      parsed.questionData = {
        statements: parsedTable.rows.map((r) => ({
          label: r.label,
          text: `${r.left} — ${r.right}`,
        })),
      };
    }
  }

  const needsReview = reviewReasons.length > 0;
  const confidence = typeof baseMeta.confidence === 'number'
    ? Math.max(0.1, Math.min(1, needsReview ? Math.min(baseMeta.confidence, 0.72) : baseMeta.confidence))
    : (needsReview ? 0.65 : 0.95);

  return {
    questionNumber,
    sourceQuestionId,
    questionType: parsed.questionType,
    questionText: parsed.questionText || stemText || '',
    questionData: parsed.questionData,
    passage: parsed.passage || (passageLines.length ? passageLines.join('\n') : null),
    tableData: parsedTable,
    imageUrl: finalImageUrl,
    imageCaption: baseMeta.imageCaption || null,
    optionImages: null,
    options,
    ...(Object.keys(optionLabels).length > 0 ? { optionLabels, optionLabelStyle: optionStyle } : {}),
    correctOption: parsedAns.letter, // NEVER guesses 'A' when missing
    explanation: explanationLines.join('\n').trim(),
    subject,
    chapter,
    topic,
    pageNumbers: baseMeta.pageNumbers || [1],
    needsReview,
    reviewReasons,
    uncertainFields,
    extractionConfidence: Number(confidence.toFixed(2)),
    approved: !needsReview,
  };
}

function classifyStructuredStem(lines, fullStemText) {
  const joined = lines.join('\n');

  const hasAssertion = /(?:^|\n|\s)(?:[•\-*]\s*)?Assertion\s*(?:\(?\s*A\s*\)?)?\s*[:\-]/i.test(joined);
  const hasReason = /(?:^|\n|\s)(?:[•\-*]\s*)?Reason\s*(?:\(?\s*R\s*\)?)?\s*[:\-]/i.test(joined);
  const hasStatement1 = /(?:^|\n)\s*(?:[•\-*]\s*)?Statement\s*(?:I|1)\s*[:\-]/i.test(joined);
  const hasStatement2 = /(?:^|\n)\s*(?:[•\-*]\s*)?Statement\s*(?:II|2)\s*[:\-]/i.test(joined);
  const hasConflictingTypeMarkers = (hasAssertion || hasReason) && (hasStatement1 || hasStatement2);
  if (hasConflictingTypeMarkers) {
    return {
      questionType: 'standard_mcq',
      questionText: fullStemText,
      questionData: null,
      passage: null,
      ambiguousStructure: true,
    };
  }

  // 1. Two-Statement Evaluation: Statement I / Statement II (or Statement 1 / Statement 2)
  const s1Match = joined.match(/(?:^|\n)\s*(?:[•\-*]\s*)?Statement\s*(?:I|1)\s*[:\-]\s*(.+?)(?=(?:\n\s*(?:[•\-*]\s*)?Statement\s*(?:II|2)\s*[:\-]))/is);
  const s2Match = joined.match(/(?:^|\n)\s*(?:[•\-*]\s*)?Statement\s*(?:II|2)\s*[:\-]\s*([\s\S]+)$/i);
  if (s1Match && s2Match) {
    const idx = joined.indexOf(s1Match[0]);
    const promptBefore = idx > 0 ? joined.slice(0, idx).trim() : '';
    return {
      questionType: 'two_statement',
      questionText: promptBefore || 'Given below are two statements:',
      questionData: {
        statement1Label: 'Statement I',
        statement1: s1Match[1].replace(/\n+/g, ' ').trim(),
        statement2Label: 'Statement II',
        statement2: s2Match[1].replace(/\n+/g, ' ').trim(),
      },
      passage: null,
      ambiguousStructure: false,
    };
  }

  // 2. Assertion and Reason (supports multi-line, inline, Assertion A/Reason R, and shorthand A:/R:)
  const assertMatch =
    joined.match(/(?:^|\n|\s)(?:[•\-*]\s*)?Assertion\s*(?:\(?\s*A\s*\)?)?\s*[:\-]\s*([\s\S]+?)(?=(?:\n|\s)(?:[•\-*]\s*)?Reason\s*(?:\(?\s*R\s*\)?)?\s*[:\-])/i) ||
    joined.match(/(?:^|\n)\s*A\s*[:\-]\s*([\s\S]+?)(?=\n\s*R\s*[:\-])/i);
  const reasonMatch =
    joined.match(/(?:^|\n|\s)(?:[•\-*]\s*)?Reason\s*(?:\(?\s*R\s*\)?)?\s*[:\-]\s*([\s\S]+)$/i) ||
    joined.match(/(?:^|\n)\s*R\s*[:\-]\s*([\s\S]+)$/i);
  if (assertMatch && reasonMatch) {
    const idx = joined.indexOf(assertMatch[0]);
    const promptBefore = idx > 0 ? joined.slice(0, idx).trim() : '';
    return {
      questionType: 'assertion_reason',
      questionText: promptBefore || 'Given below are two statements: Assertion (A) and Reason (R).',
      questionData: {
        assertionLabel: 'Assertion (A)',
        assertion: assertMatch[1].replace(/\n+/g, ' ').trim(),
        reasonLabel: 'Reason (R)',
        reason: reasonMatch[1].replace(/\n+/g, ' ').trim(),
      },
      passage: null,
      ambiguousStructure: false,
    };
  }

  // Partial/incomplete Assertion-Reason or Two-Statement markers -> flag ambiguous structure instead of guessing
  if (hasAssertion !== hasReason || hasStatement1 !== hasStatement2) {
    return {
      questionType: 'standard_mcq',
      questionText: fullStemText,
      questionData: null,
      passage: null,
      ambiguousStructure: true,
    };
  }

  // 3. Statement & Assumption / Conclusion / Argument
  const mainStmtMatch = joined.match(/(?:^|\n)\s*(?:[•\-*]\s*)?Statement\s*[:\-]\s*([\s\S]+?)(?=\n\s*(Assumptions?|Conclusions?|Arguments?)(?:\s+(?:I|II|III|IV|1|2|3|4))?\s*(?:[:\-]|$))/i);
  if (mainStmtMatch) {
    const headingWord = mainStmtMatch[2].toLowerCase();
    const qType = headingWord.startsWith('assumption')
      ? 'statement_assumption'
      : (headingWord.startsWith('conclusion') ? 'statement_conclusion' : 'statement_argument');
    const subStartIdx = mainStmtMatch.index + mainStmtMatch[0].length;
    const subSection = joined.slice(subStartIdx).trim();
    let subItems = parseRomanSubItems(subSection);
    if (subItems.length === 0) {
      const inlineRe = /(?:^|\n)\s*(?:Assumptions?|Conclusions?|Arguments?)\s+(I|II|III|IV|V|[1-5])\s*[:\-]\s*([^\n]+)/gi;
      let m;
      while ((m = inlineRe.exec(subSection)) !== null) {
        subItems.push({ label: m[1].toUpperCase(), text: m[2].trim() });
      }
    }
    const introIdx = joined.indexOf(mainStmtMatch[0]);
    const introText = introIdx > 0 ? joined.slice(0, introIdx).trim() : '';
    if (subItems.length >= 1) {
      return {
        questionType: qType,
        questionText: introText || `Evaluate the statement and given ${headingWord}:`,
        questionData: {
          mainStatement: mainStmtMatch[1].replace(/\n+/g, ' ').trim(),
          subStatementKind: qType.replace('statement_', ''),
          subStatements: subItems,
        },
        passage: null,
        ambiguousStructure: false,
      };
    }
    return {
      questionType: 'standard_mcq',
      questionText: fullStemText,
      questionData: null,
      passage: null,
      ambiguousStructure: true,
    };
  }

  // 4. Multiple-Statement Selection (ordered I., II., III., IV. OR A., B., C., D., E.)
  const romanLineRe = /^(?:[•\-*]\s*)?(I{1,3}|IV|V|VI{0,3}|IX|X|[1-6])[\.\)]\s+(.+)$/;
  const alphaStmtRe = /^([A-Ea-e])[\.\)]\s+(.+)$/;
  const romanMatches = [];
  let firstRomanIdx = -1;
  let lastRomanIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const rm = lines[i].match(romanLineRe);
    if (rm) {
      if (firstRomanIdx === -1) firstRomanIdx = i;
      lastRomanIdx = i;
      romanMatches.push({ label: rm[1], text: rm[2].trim() });
    }
  }
  if (romanMatches.length < 2) {
    const alphaStmtMatches = [];
    let firstAlphaIdx = -1;
    let lastAlphaIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const am = lines[i].match(alphaStmtRe);
      if (am) {
        if (firstAlphaIdx === -1) firstAlphaIdx = i;
        lastAlphaIdx = i;
        alphaStmtMatches.push({ label: am[1].toUpperCase(), text: am[2].trim() });
      }
    }
    if (alphaStmtMatches.length >= 2) {
      const prefix = lines.slice(0, firstAlphaIdx).join('\n').trim();
      const suffix = lines.slice(lastAlphaIdx + 1).join('\n').trim();
      const stemPrompt = [prefix, suffix].filter(Boolean).join('\n');
      return {
        questionType: 'multiple_statement',
        questionText: stemPrompt || 'Consider the following statements:',
        questionData: {
          statements: alphaStmtMatches,
        },
        passage: null,
      };
    }
  }
  if (romanMatches.length >= 2) {
    const prefix = lines.slice(0, firstRomanIdx).join('\n').trim();
    const suffix = lines.slice(lastRomanIdx + 1).join('\n').trim();
    const stemPrompt = [prefix, suffix].filter(Boolean).join('\n');
    return {
      questionType: 'multiple_statement',
      questionText: stemPrompt || 'Consider the following statements:',
      questionData: {
        statements: romanMatches,
      },
      passage: null,
    };
  }

  // 5. Clinical Case-based MCQ
  const explicitCase = joined.match(/^(?:Clinical\s*Case|Case\s*(?:Study|Vignette|History))\s*[:\-]\s*([\s\S]+)$/i);
  const looksLikeClinical = /\b(?:\d{1,3}[\s-]*(?:year|yr|month)s?[\s-]*old\s+(?:man|woman|male|female|boy|girl|child|infant|patient)|presents?\s+with|chief\s+complaints?|history\s+of|on\s+examination|o\/e\s*:)\b/i.test(joined);
  if (explicitCase || looksLikeClinical) {
    const cleanJoined = explicitCase ? explicitCase[1].trim() : joined;
    const caseLines = cleanJoined.split('\n').map((s) => s.trim()).filter(Boolean);
    let questionSentence = '';
    let vignette = cleanJoined;
    if (caseLines.length >= 2) {
      questionSentence = caseLines[caseLines.length - 1];
      vignette = caseLines.slice(0, -1).join('\n').trim();
    } else {
      const sentenceSplit = cleanJoined.match(/^([\s\S]+?\.)\s+([^.?!]+\??)$/);
      if (sentenceSplit) {
        vignette = sentenceSplit[1].trim();
        questionSentence = sentenceSplit[2].trim();
      }
    }
    return {
      questionType: 'clinical_case',
      questionText: questionSentence || 'Read the clinical case and choose the most appropriate option:',
      questionData: {
        caseDescription: vignette,
      },
      passage: vignette,
    };
  }

  // 6. Image-Based (when Image Caption / Diagram marker is present in text)
  const imgCaptionMatch = joined.match(/(?:^|\n)\s*Image\s*Caption\s*[:\-]\s*([^\n]+)/i);
  if (imgCaptionMatch) {
    const caption = imgCaptionMatch[1].trim();
    const stemWithoutCaption = joined.replace(imgCaptionMatch[0], '').trim() || 'Identify the image shown:';
    return {
      questionType: 'image_based',
      questionText: stemWithoutCaption,
      questionData: { imageCaption: caption },
      passage: null,
      ambiguousStructure: true,
    };
  }

  // 7. Standard MCQ
  return {
    questionType: 'standard_mcq',
    questionText: fullStemText,
    questionData: null,
    passage: null,
  };
}

function parseRomanSubItems(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const line of lines) {
    const m = line.match(/^(?:[•\-*]\s*)?(I{1,3}|IV|V|VI{0,3}|[1-6])[\.\)]\s+(.+)$/);
    if (m) {
      items.push({ label: m[1], text: m[2].trim() });
    } else if (items.length > 0) {
      items[items.length - 1].text = `${items[items.length - 1].text} ${line}`.trim();
    }
  }
  return items;
}

async function preprocessImageForOcr(buffer) {
  const meta = await sharp(buffer).metadata().catch(() => ({}));
  let pipeline = sharp(buffer);
  if (meta.width && meta.width < 1600) {
    const targetWidth = Math.min(2600, Math.round(meta.width * 2.5));
    pipeline = pipeline.resize({ width: targetWidth, kernel: 'lanczos3' });
  }
  return pipeline.grayscale().normalize().linear(1.25, -20).sharpen({ sigma: 1.1 }).toBuffer();
}

/**
 * OCRs embedded content images and stitches stream items across page boundaries
 * (e.g., Question ID at bottom of Page N + question image + Correct Answer at top of Page N+1).
 */
async function extractQuestionsFromUnifiedStream(stream, { totalPages = 1, onProgress = null } = {}) {
  const imageItems = stream.filter((it) => it.kind === 'image');
  const ocrResults = new Map();

  if (imageItems.length > 0) {
    const crypto = require('node:crypto');
    const ocrCacheByHash = new Map();
    const pendingByHash = new Map();
    const poolSize = Math.min(3, imageItems.length);
    if (typeof onProgress === 'function') {
      onProgress({ stage: 'ocr', percent: 20, message: `Processing images (0/${imageItems.length})...` });
    }
    const workers = await Promise.all(
      Array.from({ length: poolSize }, () => createOfflineAwareOcrWorker())
    );
    let nextIdx = 0;
    let completedCount = 0;

    const runWorker = async (worker) => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= imageItems.length) break;
        const item = imageItems[idx];
        try {
          const buf = item.image?.buffer;
          const hash = buf ? crypto.createHash('sha1').update(buf).digest('hex') : null;
          if (hash && ocrCacheByHash.has(hash)) {
            ocrResults.set(item, ocrCacheByHash.get(hash));
          } else if (hash && pendingByHash.has(hash)) {
            const res = await pendingByHash.get(hash);
            ocrResults.set(item, res);
          } else {
            const promise = (async () => {
              const prepped = await preprocessImageForOcr(buf);
              const { data } = await worker.recognize(prepped);
              return {
                text: (data?.text || '').trim(),
                confidence: typeof data?.confidence === 'number' ? data.confidence : 0,
              };
            })();
            if (hash) pendingByHash.set(hash, promise);
            const res = await promise;
            if (hash) {
              ocrCacheByHash.set(hash, res);
              pendingByHash.delete(hash);
            }
            ocrResults.set(item, res);
          }
        } catch (err) {
          ocrResults.set(item, { text: '', confidence: 0, error: err.message });
        } finally {
          completedCount++;
          if (typeof onProgress === 'function') {
            const pct = 20 + Math.floor((completedCount / imageItems.length) * 60);
            onProgress({
              stage: 'ocr',
              percent: pct,
              message: `Processing images (${completedCount}/${imageItems.length})...`,
            });
          }
        }
      }
    };

    try {
      await Promise.all(workers.map((w) => runWorker(w)));
    } finally {
      await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
    }
  }
  if (typeof onProgress === 'function') {
    onProgress({ stage: 'parsing', percent: 85, message: 'Extracting and classifying questions...' });
  }

  // Group chronological stream items into coherent question regions
  const regions = [];
  let activeRegion = null;

  const ensureRegion = (pageNum) => {
    if (!activeRegion) {
      activeRegion = {
        textChunks: [],
        meta: { pageNumbers: new Set([pageNum]), reviewReasons: [], uncertainFields: [] },
        hasOptions: false,
        hasStemText: false,
        sawAnswerLine: false,
        answerParenBalance: 0,
        diagramImages: [],
      };
    } else {
      activeRegion.meta.pageNumbers.add(pageNum);
    }
    return activeRegion;
  };

  const flushRegion = () => {
    if (!activeRegion) return;
    if (activeRegion.textChunks.length > 0 || activeRegion.diagramImages.length > 0) {
      regions.push(activeRegion);
    }
    activeRegion = null;
  };

  for (const item of stream) {
    if (item.kind === 'text') {
      const line = item.text;
      const inlineMeta = extractInlineMetadata(line);

      if (activeRegion && activeRegion.sawAnswerLine && (activeRegion.hasStemText || activeRegion.hasOptions)) {
        const isAnswerExplanationCont =
          activeRegion.answerParenBalance > 0 ||
          /^(?:Explanation|Solution|Hint|Reason|Note|Rationale)\s*[:\-]/i.test(line) ||
          /^\s*\((?![1-4A-Da-d]\)\s)/.test(line);
        if (isAnswerExplanationCont) {
          activeRegion.meta.pageNumbers.add(item.pageNumber);
          activeRegion.textChunks.push(line);
          activeRegion.answerParenBalance = updateParenBalance(activeRegion.answerParenBalance, line);
          continue;
        }
        flushRegion();
      }

      // Start a new question region on explicit question start if current region already has content or options
      if (isQuestionStartMarker(line) && activeRegion && (activeRegion.hasStemText || activeRegion.hasOptions || activeRegion.meta.sourceQuestionId)) {
        flushRegion();
      }

      const reg = ensureRegion(item.pageNumber);
      if (inlineMeta.questionNumber !== undefined && reg.meta.questionNumber === undefined) {
        reg.meta.questionNumber = inlineMeta.questionNumber;
      }
      if (inlineMeta.sourceQuestionId && !reg.meta.sourceQuestionId) {
        reg.meta.sourceQuestionId = inlineMeta.sourceQuestionId;
      }
      if (inlineMeta.topic && !reg.meta.topic) reg.meta.topic = inlineMeta.topic;
      if (inlineMeta.subject && !reg.meta.subject) reg.meta.subject = inlineMeta.subject;
      if (inlineMeta.chapter && !reg.meta.chapter) reg.meta.chapter = inlineMeta.chapter;
      if (inlineMeta.rawAnswerLine !== undefined) {
        reg.meta.rawAnswerLine = inlineMeta.rawAnswerLine;
        reg.textChunks.push(line);
        reg.sawAnswerLine = true;
        reg.answerParenBalance = updateParenBalance(0, line);
        continue;
      }

      reg.textChunks.push(line);
      if (!/^(?:#\s*\d+|(?:Question\s*)?ID\s*[:\-]|Question$|Topic\s*(?:Name)?\s*:|Subject\s*:|Chapter\s*:)/i.test(line)) {
        if (/^(?:\(?[A-Da-d]\)?[\.\)]\s+|\(?[1-4]\)[\.\)]\s+)/.test(line)) {
          reg.hasOptions = true;
        } else {
          reg.hasStemText = true;
        }
      }
    } else if (item.kind === 'image') {
      const ocr = ocrResults.get(item) || { text: '', confidence: 0 };
      const ocrSubBlocks = splitMultiQuestionsInText(ocr.text);
      const ocrHasOptions = /(?:\(?[A-Da-d]\)?[\.\)]|\(?[1-4]\))\s+\S/.test(ocr.text);
      const lowWordCount = ocr.text.split(/\s+/).filter((w) => w.length > 1).length < 4;

      if (ocrSubBlocks.length > 1) {
        // Multi-question image (e.g. Q1..Q4 screenshot) -> flush current, emit each block separately
        flushRegion();
        for (const subText of ocrSubBlocks) {
          const r = {
            textChunks: [subText],
            meta: {
              pageNumbers: new Set([item.pageNumber]),
              reviewReasons: ocr.confidence < 68 ? ['low_ocr_confidence'] : [],
              uncertainFields: [],
              confidence: ocr.confidence / 100,
            },
            hasStemText: true,
            hasOptions: true,
            diagramImages: [],
          };
          regions.push(r);
        }
        continue;
      }

      // If this image holds text+options AND active region already has options, start a new region
      if (ocrHasOptions && activeRegion && activeRegion.hasOptions) {
        flushRegion();
      }

      // Skip standalone decorative header logos / boilerplate images before any question begins
      if (!activeRegion && lowWordCount && !ocrHasOptions) {
        continue;
      }
      if (!ocrHasOptions && ocr.text && ocr.text.split(/\n/).every((l) => isBoilerplateLine(l) || /^(?:NATIONAL\s+TESTING\s+AGENCY|NTA)$/i.test(l.trim()))) {
        continue;
      }

      const reg = ensureRegion(item.pageNumber);
      const sourceDataUrl = item.image?.buffer
        ? `data:${item.image.mimeType};base64,${item.image.buffer.toString('base64')}`
        : null;
      if (lowWordCount && !ocrHasOptions) {
        // Non-text figure / diagram / unreadable scan
        if (sourceDataUrl) reg.diagramImages.push(sourceDataUrl);
        if (!reg.hasStemText && !reg.hasOptions) {
          reg.meta.reviewReasons.push('low_ocr_confidence');
        } else if (sourceDataUrl) {
          reg.meta.hasImageDiagram = true;
          reg.meta.imageDataUrl = sourceDataUrl;
        }
      } else {
        reg.textChunks.push(ocr.text);
        reg.hasStemText = true;
        if (sourceDataUrl && !reg.meta.sourceImageDataUrl) {
          reg.meta.sourceImageDataUrl = sourceDataUrl;
        }
        if (ocrHasOptions) reg.hasOptions = true;
        if (ocr.confidence > 0 && ocr.confidence < 68) {
          reg.meta.reviewReasons.push('low_ocr_confidence');
        }
        reg.meta.confidence = ocr.confidence ? ocr.confidence / 100 : undefined;
      }
    }
  }
  flushRegion();

  const extracted = [];
  for (const reg of regions) {
    const blockText = reg.textChunks.join('\n').trim();
    const q = parseStructuredQuestionText(blockText, {
      ...reg.meta,
      pageNumbers: [...reg.meta.pageNumbers].sort((a, b) => a - b),
      imageDataUrl: reg.meta.imageDataUrl || reg.diagramImages[0] || null,
    });
    if (q && (q.questionText || q.options.A || q.options.B || q.imageUrl)) {
      extracted.push(q);
    }
  }

  return extracted;
}

/**
 * Normalizes Gemini LLM output into Phase 1 structured format without ever inventing missing answers.
 */
function normalizeAiQuestionObject(item, fallbackIdx) {
  if (!item || typeof item !== 'object') return null;
  const qType = normalizeQuestionType(item.questionType ?? item.type) || 'standard_mcq';
  const rawOptions = (item.options && typeof item.options === 'object') ? item.options : {};
  const options = {
    A: String(rawOptions.A ?? rawOptions.a ?? '').trim(),
    B: String(rawOptions.B ?? rawOptions.b ?? '').trim(),
    C: String(rawOptions.C ?? rawOptions.c ?? '').trim(),
    D: String(rawOptions.D ?? rawOptions.d ?? '').trim(),
  };

  let correctOption = null;
  const rawAns = item.correctOption ?? item.correctAnswer ?? item.answer;
  if (rawAns !== null && rawAns !== undefined && String(rawAns).trim() !== '') {
    const parsed = parseExplicitCorrectAnswer(String(rawAns));
    correctOption = parsed.letter;
  }

  const reviewReasons = Array.isArray(item.reviewReasons) ? [...item.reviewReasons] : [];
  const uncertainFields = Array.isArray(item.uncertainFields) ? [...item.uncertainFields] : [];

  if (!correctOption) {
    if (!reviewReasons.includes('missing_correct_answer')) reviewReasons.push('missing_correct_answer');
    if (!uncertainFields.includes('correctOption')) uncertainFields.push('correctOption');
  }
  for (const key of ['A', 'B', 'C', 'D']) {
    if (!options[key]) {
      if (!reviewReasons.includes('incomplete_options')) reviewReasons.push('incomplete_options');
      if (!uncertainFields.includes(`options.${key}`)) uncertainFields.push(`options.${key}`);
    }
  }

  const qText = String(item.questionText || '').trim();
  if (!qText) {
    if (!reviewReasons.includes('missing_question_text')) reviewReasons.push('missing_question_text');
    if (!uncertainFields.includes('questionText')) uncertainFields.push('questionText');
  }

  const rawOptionLabels = (item.optionLabels && typeof item.optionLabels === 'object') ? item.optionLabels : null;
  const optionLabels = rawOptionLabels
    ? {
        A: String(rawOptionLabels.A ?? rawOptionLabels.a ?? 'A').trim() || 'A',
        B: String(rawOptionLabels.B ?? rawOptionLabels.b ?? 'B').trim() || 'B',
        C: String(rawOptionLabels.C ?? rawOptionLabels.c ?? 'C').trim() || 'C',
        D: String(rawOptionLabels.D ?? rawOptionLabels.d ?? 'D').trim() || 'D',
      }
    : null;
  const rawLabelStyle = typeof item.optionLabelStyle === 'string'
    ? item.optionLabelStyle.trim().toLowerCase()
    : null;
  const optionLabelStyle = ['alpha', 'numeric', 'roman'].includes(rawLabelStyle)
    ? rawLabelStyle
    : null;

  const needsReview = Boolean(item.needsReview) || reviewReasons.length > 0;
  return {
    questionNumber: Number.isFinite(Number(item.questionNumber)) ? Number(item.questionNumber) : (fallbackIdx + 1),
    sourceQuestionId: item.sourceQuestionId ? String(item.sourceQuestionId).trim() : null,
    questionType: QUESTION_TYPES.includes(qType) ? qType : 'standard_mcq',
    questionText: qText,
    questionData: (item.questionData && typeof item.questionData === 'object') ? item.questionData : null,
    passage: item.passage ? String(item.passage).trim() : null,
    tableData: item.tableData ?? null,
    imageUrl: item.imageUrl ? String(item.imageUrl).trim() : null,
    imageCaption: item.imageCaption ? String(item.imageCaption).trim() : null,
    optionImages: item.optionImages ?? null,
    options,
    ...(optionLabels ? { optionLabels } : {}),
    ...(optionLabelStyle ? { optionLabelStyle } : {}),
    correctOption,
    explanation: item.explanation ? String(item.explanation).trim() : '',
    subject: item.subject ? String(item.subject).trim() : null,
    chapter: item.chapter ? String(item.chapter).trim() : null,
    topic: item.topic ? String(item.topic).trim() : null,
    pageNumbers: Array.isArray(item.pageNumbers) ? item.pageNumbers : [1],
    needsReview,
    reviewReasons: [...new Set(reviewReasons)],
    uncertainFields: [...new Set(uncertainFields)],
    extractionConfidence: typeof item.extractionConfidence === 'number' ? item.extractionConfidence : (needsReview ? 0.7 : 0.94),
    approved: !needsReview,
  };
}

function buildGeminiExtractionPrompt(contextHint) {
  return `You are an expert medical & competitive exam paper extractor.
Extract ONLY actual examination question sections.

STRICT RULES:
1. Ignore exam titles, candidate details (Application No, Roll No, Name, Date, Slot, Language), general instructions, repeated page headers, footers, watermarks, URLs, and page numbers.
2. Preserve original wording, statement order, numbering (Roman I/II/III/IV or Arabic), formatting, and special characters verbatim. Do NOT rewrite or simplify questions.
3. Preserve question types accurately using ONLY one of: ${QUESTION_TYPES.join(', ')}. Do NOT collapse assertion_reason, two_statement, multiple_statement, statement_assumption, statement_conclusion, statement_argument, clinical_case, or image_based into standard_mcq.
4. Put structured components inside "questionData":
   - two_statement: { "statement1", "statement2" }
   - assertion_reason: { "assertion", "reason" }
   - multiple_statement: { "statements": [{ "label": "I", "text": "..." }] }
   - statement_assumption / statement_conclusion / statement_argument: { "mainStatement", "subStatements": [{ "label": "I", "text": "..." }] }
   - clinical_case: { "caseDescription", "patientMeta" }
5. Preserve optional "sourceQuestionId", "questionNumber", "subject", "chapter", "topic" separately when present.
6. Set "correctOption" ("A"|"B"|"C"|"D", converting 1->A, 2->B, 3->C, 4->D) ONLY when explicitly present and unambiguous. NEVER guess missing answers — set "correctOption": null and "needsReview": true with "reviewReasons": ["missing_correct_answer"].
7. If any text/option is cut off, uncertain, or unreadable, keep what is visible and flag "needsReview": true with descriptive "reviewReasons" and "uncertainFields".

Return a JSON array of extracted question objects matching these keys:
questionNumber, sourceQuestionId, questionType, questionText, questionData, passage, tableData, options ({A,B,C,D}), correctOption (or null), explanation, subject, chapter, topic, needsReview, reviewReasons, uncertainFields, extractionConfidence.
${contextHint ? `\nCONTEXT:\n${contextHint}` : ''}`;
}

async function callGeminiExtraction({ parts, contextHint = '' }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') return null;
  const ai = new GoogleGenAI({ apiKey });
  const contents = [buildGeminiExtractionPrompt(contextHint), ...parts];
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents,
    config: { responseMimeType: 'application/json' },
  });
  const parsed = JSON.parse(response.text);
  return Array.isArray(parsed) ? parsed.map((item, idx) => normalizeAiQuestionObject(item, idx)).filter(Boolean) : null;
}

/**
 * Extracts structured questions from spreadsheets (CSV, XLS, XLSX),
 * detecting the real header row even when title/instruction rows appear above it.
 */
function extractFromSpreadsheet(buffer) {
  const workbook = xlsx.read(buffer, { type: 'buffer' });
  const sheetName = workbook.SheetNames[0];
  const matrix = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '' });

  let headerRowIdx = 0;
  for (let r = 0; r < Math.min(matrix.length, 15); r++) {
    const cells = (matrix[r] || []).map((c) => String(c || '').trim().toLowerCase());
    const hasQ = cells.some((c) => ['question', 'questiontext', 'question text', 'q'].includes(c));
    const hasOpt = cells.some((c) => ['optiona', 'option a', 'a', 'option1'].includes(c));
    if (hasQ && hasOpt) {
      headerRowIdx = r;
      break;
    }
  }

  const headers = (matrix[headerRowIdx] || []).map((h) => String(h || '').trim());
  const questions = [];

  for (let r = headerRowIdx + 1; r < matrix.length; r++) {
    const rowArr = matrix[r] || [];
    const rowObj = {};
    headers.forEach((h, idx) => {
      if (h) rowObj[h] = rowArr[idx] !== undefined ? rowArr[idx] : '';
    });

    const getVal = (keys) => {
      const foundKey = Object.keys(rowObj).find((k) => keys.includes(k.trim().toLowerCase()));
      return foundKey ? String(rowObj[foundKey]).trim() : '';
    };

    const questionText = getVal(['question', 'questiontext', 'question text', 'q']);
    if (!questionText) continue;

    const rawType = getVal(['questiontype', 'question type', 'type']);
    const imageUrlVal = getVal(['imageurl', 'image url', 'image']);
    const s1Col = getVal(['statement1', 'statement 1', 'statement i', 'statementi']);
    const s2Col = getVal(['statement2', 'statement 2', 'statement ii', 'statementii']);
    const assertCol = getVal(['assertion', 'assertion (a)']);
    const reasonCol = getVal(['reason', 'reason (r)']);
    const stmtsCol = getVal(['statements', 'multiple statements']);
    const mainStmtCol = getVal(['mainstatement', 'main statement', 'statement']);
    const subCol = getVal(['substatements', 'assumptions', 'conclusions', 'arguments']);
    const caseCol = getVal(['casedescription', 'case description', 'case', 'vignette']);

    let questionType = rawType ? normalizeQuestionType(rawType) : null;
    let autoClassified = null;
    if (!questionType) {
      if (assertCol || reasonCol) {
        questionType = 'assertion_reason';
      } else if (s1Col || s2Col) {
        questionType = 'two_statement';
      } else if (stmtsCol) {
        questionType = 'multiple_statement';
      } else if (mainStmtCol && subCol) {
        if (getVal(['assumptions'])) questionType = 'statement_assumption';
        else if (getVal(['conclusions'])) questionType = 'statement_conclusion';
        else questionType = 'statement_argument';
      } else if (caseCol) {
        questionType = 'clinical_case';
      } else {
        autoClassified = classifyStructuredStem(
          questionText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          questionText
        );
        questionType = autoClassified.questionType;
        if (imageUrlVal && questionType === 'standard_mcq' && !autoClassified.ambiguousStructure) {
          questionType = 'image_based';
        }
      }
    }
    const options = {
      A: getVal(['optiona', 'option a', 'a', 'option1']),
      B: getVal(['optionb', 'option b', 'b', 'option2']),
      C: getVal(['optionc', 'option c', 'c', 'option3']),
      D: getVal(['optiond', 'option d', 'd', 'option4']),
    };

    const rawAns = getVal(['correctoption', 'correct option', 'answer', 'correct answer', 'ans']);
    const parsedAns = parseExplicitCorrectAnswer(rawAns);

    let questionData = autoClassified?.questionData || null;
    let passageVal = getVal(['passage']) || autoClassified?.passage || null;
    let resolvedQuestionText = (autoClassified && autoClassified.questionType !== 'standard_mcq' && autoClassified.questionText)
      ? autoClassified.questionText
      : questionText;
    if (questionType === 'two_statement' && (s1Col || s2Col)) {
      questionData = { statement1: s1Col, statement2: s2Col };
    } else if (questionType === 'assertion_reason' && (assertCol || reasonCol)) {
      questionData = { assertion: assertCol, reason: reasonCol };
    } else if (questionType === 'multiple_statement' && stmtsCol) {
      const list = stmtsCol.split(/\n|\|\|/).map((s) => s.trim()).filter(Boolean);
      questionData = { statements: list.map((text, idx) => ({ label: ['I', 'II', 'III', 'IV', 'V', 'VI'][idx] || String(idx + 1), text })) };
    } else if (['statement_assumption', 'statement_conclusion', 'statement_argument'].includes(questionType) && (mainStmtCol || subCol)) {
      const list = subCol.split(/\n|\|\|/).map((s) => s.trim()).filter(Boolean);
      questionData = {
        mainStatement: mainStmtCol,
        subStatementKind: questionType.replace('statement_', ''),
        subStatements: list.map((text, idx) => ({ label: ['I', 'II', 'III', 'IV'][idx] || String(idx + 1), text })),
      };
    } else if (questionType === 'clinical_case' && caseCol) {
      questionData = { caseDescription: caseCol };
      if (!passageVal) passageVal = caseCol;
    }

    const reviewReasons = [];
    const uncertainFields = [];
    if (autoClassified?.ambiguousStructure) {
      reviewReasons.push('ambiguous_question_structure');
      uncertainFields.push('questionType');
    }
    if (!parsedAns.letter) {
      reviewReasons.push('missing_correct_answer');
      uncertainFields.push('correctOption');
    }
    for (const k of ['A', 'B', 'C', 'D']) {
      if (!options[k]) {
        if (!reviewReasons.includes('incomplete_options')) reviewReasons.push('incomplete_options');
        uncertainFields.push(`options.${k}`);
      }
    }

    questions.push({
      questionNumber: questions.length + 1,
      sourceQuestionId: getVal(['questionid', 'question id', 'qid']) || null,
      questionType,
      questionText: resolvedQuestionText,
      questionData,
      passage: passageVal,
      tableData: null,
      imageUrl: imageUrlVal || null,
      imageCaption: getVal(['imagecaption', 'image caption']) || null,
      optionImages: null,
      options,
      correctOption: parsedAns.letter,
      explanation: getVal(['explanation', 'solution', 'rationale']) || '',
      subject: getVal(['subject']) || null,
      chapter: getVal(['chapter']) || null,
      topic: getVal(['topic']) || null,
      pageNumbers: [1],
      needsReview: reviewReasons.length > 0,
      reviewReasons,
      uncertainFields,
      extractionConfidence: reviewReasons.length > 0 ? 0.75 : 1.0,
      approved: reviewReasons.length === 0,
    });
  }

  return questions;
}

/**
 * Main document-independent extraction entrypoint supporting:
 * PDF (digital, hybrid image+text, scanned), DOCX, Images (PNG/JPG/WEBP), and Spreadsheets (CSV/XLS/XLSX).
 */
async function extractQuestionsFromPaper(file, options = {}) {
  const fileName = String(file?.originalname || '').toLowerCase();
  const buffer = file?.buffer;
  const useAi = options.useAi !== false &&
    Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here');

  if (!buffer || !Buffer.isBuffer(buffer)) {
    throw new Error('Uploaded file buffer is missing.');
  }

  // 1. Spreadsheets (CSV / XLS / XLSX)
  if (fileName.endsWith('.xlsx') || fileName.endsWith('.xls') || fileName.endsWith('.csv')) {
    const questions = extractFromSpreadsheet(buffer);
    return buildExtractionResult(questions, { documentType: 'spreadsheet', totalPages: 1, ignoredNoiseCount: 0 });
  }

function normalizePlainTextInput(rawText) {
  let text = String(rawText || '');
  text = text
    .replace(/&#x([0-9a-fA-F]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\\+\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/[ \t]*\\+$/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*\*/g, '');
  return text;
}

  // 2. Plain text / TXT
  if (fileName.endsWith('.txt')) {
    const rawText = normalizePlainTextInput(buffer.toString('utf8'));
    const questions = await extractFromCleanedTextOrAi(rawText, { useAi });
    return buildExtractionResult(questions, { documentType: 'text', totalPages: 1, ignoredNoiseCount: 0 });
  }

  // 3. Standalone Image (PNG / JPG / JPEG / WEBP)
  if (/\.(png|jpe?g|webp)$/i.test(fileName)) {
    const mimeType = fileName.endsWith('.png') ? 'image/png' : (fileName.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    let questions = null;
    if (useAi) {
      try {
        questions = await callGeminiExtraction({
          parts: [{ inlineData: { mimeType, data: buffer.toString('base64') } }],
          contextHint: 'Extract all questions shown in this exam image in exact top-to-bottom order.',
        });
      } catch (err) {
        console.warn('[Extractor AI Image fallback]:', err.message);
      }
    }
    if (!questions || questions.length === 0) {
      const processedBuffer = await preprocessImageForOcr(buffer);
      let ocrText = '';
      let confidence = 0;
      let ocrWorker = null;
      try {
        ocrWorker = await createOfflineAwareOcrWorker();
        const { data } = await ocrWorker.recognize(processedBuffer);
        ocrText = data?.text || '';
        confidence = typeof data?.confidence === 'number' ? data.confidence : 0;
      } catch (ocrErr) {
        console.warn('[Extractor OCR error]:', ocrErr.message);
      } finally {
        if (ocrWorker) await ocrWorker.terminate().catch(() => {});
      }
      questions = splitMultiQuestionsInText(ocrText)
        .map((blk) => parseStructuredQuestionText(blk, { confidence: confidence ? confidence / 100 : undefined }))
        .filter(Boolean);
    }
    if (questions.length === 0) {
      questions = [buildUnreadablePlaceholder(1, 'Unreadable or empty image content')];
    }
    return buildExtractionResult(questions, { documentType: 'image', totalPages: 1, ignoredNoiseCount: 0 });
  }

  // 4. DOCX
  if (fileName.endsWith('.docx')) {
    const docx = extractDocxContent(buffer);
    const stream = [];
    docx.items.forEach((it, idx) => {
      if (it.type === 'text') {
        stream.push({ kind: 'text', pageNumber: 1, y: 10000 - idx, text: it.text });
      } else if (it.type === 'image') {
        stream.push({ kind: 'image', pageNumber: 1, y: 10000 - idx, image: { ...it, width: 400, height: 200 } });
      }
    });

    const { stream: cleanedStream, ignoredNoiseCount } = buildUnifiedDocumentStream([
      {
        pageNumber: 1,
        height: 10000,
        textLines: stream.filter((s) => s.kind === 'text').map((s) => ({ text: s.text, y: s.y, x: 0 })),
        images: stream.filter((s) => s.kind === 'image').map((s) => ({ ...s.image, yTop: s.y })),
      },
    ]);

    let questions = null;
    if (useAi && docx.images.length === 0 && docx.text.trim()) {
      try {
        const cleanText = cleanedStream.filter((s) => s.kind === 'text').map((s) => s.text).join('\n');
        questions = await extractFromCleanedTextOrAi(cleanText, { useAi: true });
      } catch (err) {
        console.warn('[Extractor DOCX AI fallback]:', err.message);
      }
    }
    if (!questions || questions.length === 0) {
      questions = await extractQuestionsFromUnifiedStream(cleanedStream, { totalPages: 1 });
    }
    return buildExtractionResult(questions, { documentType: 'docx', totalPages: 1, ignoredNoiseCount });
  }

  // 5. PDF (Digital, Hybrid Text+Image, or Scanned)
  if (fileName.endsWith('.pdf')) {
    if (typeof options.onProgress === 'function') {
      options.onProgress({ stage: 'pdf_parsing', percent: 10, message: 'Reading PDF pages...' });
    }
    const inspected = await inspectPdfPages(buffer, { maxPages: options.maxPages || null });
    const { stream, ignoredNoiseCount } = buildUnifiedDocumentStream(inspected.pages);

    const totalTextChars = stream.filter((s) => s.kind === 'text').reduce((acc, s) => acc + s.text.length, 0);
    const totalImages = stream.filter((s) => s.kind === 'image').length;
    const isDigitalTextOnly = totalImages === 0 && totalTextChars > 80;
    const detectedType = totalImages === 0
      ? 'digital_pdf'
      : (totalTextChars > 100 ? 'hybrid_pdf' : 'scanned_pdf');

    let questions = null;
    if (useAi && isDigitalTextOnly) {
      try {
        const cleanText = stream.filter((s) => s.kind === 'text').map((s) => s.text).join('\n');
        questions = await extractFromCleanedTextOrAi(cleanText, { useAi: true });
      } catch (err) {
        console.warn('[Extractor Digital PDF AI fallback]:', err.message);
      }
    } else if (useAi && !isDigitalTextOnly && stream.length > 0) {
      // Multimodal Vision path on cleaned stream in page/question batches
      try {
        questions = await extractHybridStreamWithGemini(stream, inspected.pages.length);
      } catch (err) {
        console.warn('[Extractor Hybrid PDF AI fallback]:', err.message);
      }
    }

    if (!questions || questions.length === 0) {
      questions = await extractQuestionsFromUnifiedStream(stream, {
        totalPages: inspected.pages.length,
        onProgress: options.onProgress,
      });
    }

    if (questions.length === 0) {
      questions = [buildUnreadablePlaceholder(1, 'No readable MCQ regions detected in uploaded PDF')];
    }

    return buildExtractionResult(questions, {
      documentType: detectedType,
      totalPages: inspected.numPages,
      ignoredNoiseCount: ignoredNoiseCount + inspected.ignoredImageCount,
    });
  }

  throw new Error('Unsupported file extension.');
}

async function extractFromCleanedTextOrAi(cleanText, { useAi = false } = {}) {
  if (!cleanText || !cleanText.trim()) return [];
  if (useAi) {
    // Chunk text around ~12,000 chars preserving question boundaries
    const chunks = splitTextIntoQuestionChunks(cleanText, 12000);
    const all = [];
    for (const chunk of chunks) {
      const parsed = await callGeminiExtraction({ parts: [chunk] });
      if (parsed && parsed.length > 0) all.push(...parsed);
    }
    if (all.length > 0) return all;
  }
  return splitMultiQuestionsInText(cleanText)
    .map((blk) => parseStructuredQuestionText(blk))
    .filter(Boolean);
}

async function extractHybridStreamWithGemini(stream, totalPages) {
  // Batch stream items into groups of <= 12 images so Gemini requests stay compact & accurate
  const batches = [];
  let currentParts = [];
  let imgCount = 0;

  for (const item of stream) {
    if (item.kind === 'text') {
      currentParts.push(`[Page ${item.pageNumber}] ${item.text}`);
    } else if (item.kind === 'image') {
      if (imgCount >= 10) {
        batches.push(currentParts);
        currentParts = [];
        imgCount = 0;
      }
      currentParts.push({
        inlineData: {
          mimeType: item.image.mimeType,
          data: item.image.buffer.toString('base64'),
        },
      });
      imgCount++;
    }
  }
  if (currentParts.length > 0) batches.push(currentParts);

  const allQuestions = [];
  for (const parts of batches) {
    const res = await callGeminiExtraction({
      parts,
      contextHint: `Document spans ${totalPages} pages. Text markers and embedded question images are ordered chronologically across pages; combine split metadata/answers with their corresponding image.`,
    });
    if (res && res.length > 0) allQuestions.push(...res);
  }
  return allQuestions;
}

function splitTextIntoQuestionChunks(text, maxChars) {
  if (text.length <= maxChars) return [text];
  const blocks = splitMultiQuestionsInText(text);
  const chunks = [];
  let buf = '';
  for (const b of blocks) {
    if ((buf.length + b.length + 2) > maxChars && buf.length > 0) {
      chunks.push(buf);
      buf = b;
    } else {
      buf = buf ? `${buf}\n\n${b}` : b;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

function buildUnreadablePlaceholder(pageNumber, reason) {
  return {
    questionNumber: 1,
    sourceQuestionId: null,
    questionType: 'standard_mcq',
    questionText: `Flagged Page ${pageNumber} Content (Requires Manual Admin Review)`,
    questionData: null,
    passage: null,
    tableData: null,
    imageUrl: null,
    imageCaption: null,
    optionImages: null,
    options: { A: '', B: '', C: '', D: '' },
    correctOption: null,
    explanation: reason || '',
    subject: null,
    chapter: null,
    topic: null,
    pageNumbers: [pageNumber],
    needsReview: true,
    reviewReasons: ['unreadable_or_empty_region', 'missing_correct_answer'],
    uncertainFields: ['questionText', 'options.A', 'options.B', 'options.C', 'options.D', 'correctOption'],
    extractionConfidence: 0.1,
    approved: false,
  };
}

function buildExtractionResult(questions, meta = {}) {
  const needsReviewQuestions = questions.filter((q) => q.needsReview);
  const flaggedPages = [...new Set(needsReviewQuestions.flatMap((q) => q.pageNumbers || []))].sort((a, b) => a - b);
  const breakdown = {};
  for (const q of questions) {
    breakdown[q.questionType] = (breakdown[q.questionType] || 0) + 1;
  }

  return {
    questions,
    extractionSummary: {
      documentType: meta.documentType || 'unknown',
      totalPages: meta.totalPages || 1,
      totalExtracted: questions.length,
      needsReviewCount: needsReviewQuestions.length,
      flaggedPages,
      ignoredNoiseBlocks: meta.ignoredNoiseCount || 0,
      questionTypesBreakdown: breakdown,
    },
    warnings: needsReviewQuestions.length > 0
      ? [`${needsReviewQuestions.length} extracted question(s) are flagged for admin review (missing answers, incomplete options, or low OCR confidence).`]
      : [],
  };
}

module.exports = {
  extractQuestionsFromPaper,
  inspectPdfPages,
  buildUnifiedDocumentStream,
  extractQuestionsFromUnifiedStream,
  parseStructuredQuestionText,
  splitMultiQuestionsInText,
  extractFromSpreadsheet,
  isBoilerplateLine,
  parseExplicitCorrectAnswer,
  normalizeAiQuestionObject,
  resolveTesseractCacheDir,
};
