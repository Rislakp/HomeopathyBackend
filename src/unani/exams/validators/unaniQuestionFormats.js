const mongoose = require('mongoose');

const UNANI_QUESTION_TYPES = Object.freeze([
  'standard_mcq',
  'two_statement',
  'assertion_reason',
  'multiple_statement',
  'statement_assumption',
  'statement_conclusion',
  'statement_argument',
  'clinical_case',
  'image_based',
]);

const UNANI_QUESTION_TYPE_ALIASES = Object.freeze({
  standard_mcq: 'standard_mcq',
  standard: 'standard_mcq',
  mcq: 'standard_mcq',
  single_choice: 'standard_mcq',
  two_statement: 'two_statement',
  two_statements: 'two_statement',
  statement_i_ii: 'two_statement',
  two_statement_evaluation: 'two_statement',
  assertion_reason: 'assertion_reason',
  assertion_and_reason: 'assertion_reason',
  multiple_statement: 'multiple_statement',
  multiple_statements: 'multiple_statement',
  multiple_statement_selection: 'multiple_statement',
  statement_assumption: 'statement_assumption',
  statement_and_assumption: 'statement_assumption',
  statement_assumptions: 'statement_assumption',
  statement_conclusion: 'statement_conclusion',
  statement_and_conclusion: 'statement_conclusion',
  statement_conclusions: 'statement_conclusion',
  statement_argument: 'statement_argument',
  statement_and_argument: 'statement_argument',
  statement_arguments: 'statement_argument',
  clinical_case: 'clinical_case',
  clinical_case_based: 'clinical_case',
  case_based: 'clinical_case',
  image_based: 'image_based',
  image: 'image_based',
  image_mcq: 'image_based',
});

const SUB_STATEMENT_TYPES = new Set([
  'statement_assumption',
  'statement_conclusion',
  'statement_argument',
]);

const MAX_MEDIA_URL_LENGTH = 4096;
const FORBIDDEN_MEDIA_SCHEME_RE = /^(?:data:|javascript:|vbscript:|file:|blob:)/i;
const EMBEDDED_BASE64_DATA_URI_RE = /data:(?:image|audio|video|application)\/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*;base64,/i;

const STUDENT_ANSWER_DENY_KEYS = new Set([
  'answer',
  'answerkey',
  'approved',
  'correctanswer',
  'correctanswertext',
  'correctoption',
  'correctoptiontext',
  'explanation',
  'iscorrect',
  'rationale',
  'solution',
  'solutions',
]);

function toRoman(num) {
  const map = [
    [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ];
  let n = Number(num) || 1;
  let out = '';
  for (const [val, sym] of map) {
    while (n >= val) {
      out += sym;
      n -= val;
    }
  }
  return out || String(num);
}

function normalizeUnaniQuestionType(rawType) {
  if (rawType === undefined || rawType === null || String(rawType).trim() === '') {
    return 'standard_mcq';
  }
  const key = String(rawType)
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '');
  return UNANI_QUESTION_TYPE_ALIASES[key] || null;
}

function normalizeOptionalString(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function findForbiddenInlineMedia(value, pathLabel) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^data:/i.test(trimmed) || EMBEDDED_BASE64_DATA_URI_RE.test(trimmed)) {
      return `${pathLabel}: inline Base64/data URI media is not allowed. Upload media to hosted storage first.`;
    }
    if (FORBIDDEN_MEDIA_SCHEME_RE.test(trimmed)) {
      return `${pathLabel}: unsupported inline or local URI scheme is not allowed.`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const err = findForbiddenInlineMedia(value[i], `${pathLabel}[${i}]`);
      if (err) return err;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const err = findForbiddenInlineMedia(v, `${pathLabel}.${k}`);
      if (err) return err;
    }
  }
  return null;
}

function validateAndNormalizeMediaUrl(rawUrl, fieldLabel) {
  if (typeof rawUrl !== 'string') {
    return { valid: false, error: `${fieldLabel} must be a string URL.` };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return { valid: true, value: null };
  if (trimmed.length > MAX_MEDIA_URL_LENGTH) {
    return { valid: false, error: `${fieldLabel} exceeds maximum allowed URL length.` };
  }
  const inlineErr = findForbiddenInlineMedia(trimmed, fieldLabel);
  if (inlineErr) return { valid: false, error: inlineErr };
  if (!/^https?:\/\//i.test(trimmed) && !/^[a-z0-9._\-/]+$/i.test(trimmed)) {
    return { valid: false, error: `${fieldLabel} must be an http(s) URL or valid storage key.` };
  }
  return { valid: true, value: trimmed };
}

function normalizeLabeledList(rawList, { defaultLabelFn }) {
  if (!Array.isArray(rawList)) return [];
  const items = [];
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (typeof entry === 'string') {
      const text = entry.trim();
      if (text) items.push({ label: defaultLabelFn(items.length), text });
    } else if (entry && typeof entry === 'object') {
      const text = normalizeOptionalString(entry.text ?? entry.value ?? entry.statement ?? entry.content);
      if (text) {
        const label = normalizeOptionalString(entry.label ?? entry.key ?? entry.id) || defaultLabelFn(items.length);
        items.push({ label, text });
      }
    }
  }
  return items;
}

function normalizeOptionImages(rawOptionImages, index) {
  if (rawOptionImages === undefined || rawOptionImages === null) {
    return { valid: true, value: null };
  }
  if (typeof rawOptionImages !== 'object' || Array.isArray(rawOptionImages)) {
    return { valid: false, error: `Question ${index + 1}: optionImages must be an object keyed by A, B, C, D.` };
  }
  const out = {};
  for (const key of ['A', 'B', 'C', 'D']) {
    const entry = rawOptionImages[key] ?? rawOptionImages[key.toLowerCase()];
    if (entry === undefined || entry === null || entry === '') continue;
    const rawUrl = typeof entry === 'string'
      ? entry
      : (typeof entry === 'object' ? (entry.url ?? entry.imageUrl ?? entry.image_url ?? entry.src) : null);
    if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '') {
      const check = validateAndNormalizeMediaUrl(rawUrl, `Question ${index + 1} optionImages.${key}`);
      if (!check.valid) return check;
      if (check.value) {
        const caption = typeof entry === 'object' ? normalizeOptionalString(entry.caption ?? entry.imageCaption) : null;
        out[key] = caption ? { url: check.value, caption } : { url: check.value };
      }
    }
  }
  return { valid: true, value: Object.keys(out).length > 0 ? out : null };
}

function normalizeAttachments(rawAttachments, index) {
  if (rawAttachments === undefined || rawAttachments === null) {
    return { valid: true, value: [] };
  }
  if (!Array.isArray(rawAttachments)) {
    return { valid: false, error: `Question ${index + 1}: attachments must be an array.` };
  }
  const out = [];
  for (let i = 0; i < rawAttachments.length; i++) {
    const att = rawAttachments[i];
    const rawUrl = typeof att === 'string'
      ? att
      : (att && typeof att === 'object' ? (att.url ?? att.imageUrl ?? att.image_url ?? att.src) : null);
    if (!rawUrl) {
      return { valid: false, error: `Question ${index + 1} attachments[${i}] requires a valid url.` };
    }
    const check = validateAndNormalizeMediaUrl(rawUrl, `Question ${index + 1} attachments[${i}]`);
    if (!check.valid) return check;
    const caption = (att && typeof att === 'object') ? normalizeOptionalString(att.caption ?? att.imageCaption) : null;
    if (check.value) {
      out.push(caption ? { url: check.value, caption } : { url: check.value });
    }
  }
  return { valid: true, value: out };
}

function validateAndSanitizeUnaniQuestionData(q, questionType, imageUrl, optionImages, index) {
  const rawData = (q.questionData && typeof q.questionData === 'object' && !Array.isArray(q.questionData))
    ? q.questionData
    : {};
  const imageCaption = normalizeOptionalString(
    q.imageCaption ?? q.image_caption ?? rawData.imageCaption ?? rawData.image_caption
  );

  const deepErr = findForbiddenInlineMedia(rawData, `Question ${index + 1} questionData`);
  if (deepErr) return { valid: false, error: deepErr };

  const attachRes = normalizeAttachments(
    q.attachments !== undefined ? q.attachments : rawData.attachments,
    index
  );
  if (!attachRes.valid) return attachRes;

  if (questionType === 'standard_mcq') {
    const cleaned = {};
    if (imageCaption) cleaned.imageCaption = imageCaption;
    if (attachRes.value.length > 0) cleaned.attachments = attachRes.value;
    return { valid: true, questionData: Object.keys(cleaned).length > 0 ? cleaned : null, imageCaption };
  }

  if (questionType === 'two_statement') {
    const statement1 = normalizeOptionalString(
      q.statement1 ?? q.statementI ?? q.statement_1 ?? rawData.statement1 ?? rawData.statementI ?? rawData.statement_1
    );
    const statement2 = normalizeOptionalString(
      q.statement2 ?? q.statementII ?? q.statement_2 ?? rawData.statement2 ?? rawData.statementII ?? rawData.statement_2
    );
    if (!statement1 || !statement2) {
      return {
        valid: false,
        error: `Question ${index + 1} (two_statement) requires both statement1 (Statement I) and statement2 (Statement II).`,
      };
    }
    return {
      valid: true,
      questionData: {
        statement1Label: normalizeOptionalString(q.statement1Label ?? rawData.statement1Label) || 'Statement I',
        statement1,
        statement2Label: normalizeOptionalString(q.statement2Label ?? rawData.statement2Label) || 'Statement II',
        statement2,
        ...(imageCaption ? { imageCaption } : {}),
      },
      imageCaption,
    };
  }

  if (questionType === 'assertion_reason') {
    const assertion = normalizeOptionalString(
      q.assertion ?? q.assertionA ?? rawData.assertion ?? rawData.assertionA
    );
    const reason = normalizeOptionalString(
      q.reason ?? q.reasonR ?? rawData.reason ?? rawData.reasonR
    );
    if (!assertion || !reason) {
      return {
        valid: false,
        error: `Question ${index + 1} (assertion_reason) requires both assertion (A) and reason (R).`,
      };
    }
    return {
      valid: true,
      questionData: {
        assertionLabel: normalizeOptionalString(q.assertionLabel ?? rawData.assertionLabel) || 'Assertion (A)',
        assertion,
        reasonLabel: normalizeOptionalString(q.reasonLabel ?? rawData.reasonLabel) || 'Reason (R)',
        reason,
        ...(imageCaption ? { imageCaption } : {}),
      },
      imageCaption,
    };
  }

  if (questionType === 'multiple_statement') {
    const rawStatements = q.statements !== undefined ? q.statements : rawData.statements;
    const statements = normalizeLabeledList(rawStatements, {
      defaultLabelFn: (i) => toRoman(i + 1),
    });
    if (statements.length < 2) {
      return {
        valid: false,
        error: `Question ${index + 1} (multiple_statement) requires at least 2 ordered statements.`,
      };
    }
    return {
      valid: true,
      questionData: {
        statements,
        ...(imageCaption ? { imageCaption } : {}),
      },
      imageCaption,
    };
  }

  if (SUB_STATEMENT_TYPES.has(questionType)) {
    const kind = questionType.replace('statement_', '');
    const mainStatement = normalizeOptionalString(
      q.mainStatement ?? q.statement ?? q.premise ?? rawData.mainStatement ?? rawData.statement ?? rawData.premise
    );
    const rawSubList = q.subStatements ??
      q.assumptions ??
      q.conclusions ??
      q.arguments ??
      rawData.subStatements ??
      rawData.assumptions ??
      rawData.conclusions ??
      rawData.arguments ??
      rawData.statements;
    const subStatements = normalizeLabeledList(rawSubList, {
      defaultLabelFn: (i) => toRoman(i + 1),
    });
    if (!mainStatement) {
      return {
        valid: false,
        error: `Question ${index + 1} (${questionType}) requires a non-empty mainStatement.`,
      };
    }
    if (subStatements.length < 1) {
      return {
        valid: false,
        error: `Question ${index + 1} (${questionType}) requires at least one ${kind}.`,
      };
    }
    return {
      valid: true,
      questionData: {
        mainStatement,
        subStatementKind: kind,
        subStatements,
        ...(imageCaption ? { imageCaption } : {}),
      },
      imageCaption,
    };
  }

  if (questionType === 'clinical_case') {
    const caseDescription = normalizeOptionalString(
      q.caseDescription ??
      q.caseText ??
      q.clinicalCase ??
      q.vignette ??
      rawData.caseDescription ??
      rawData.caseText ??
      rawData.clinicalCase ??
      rawData.vignette ??
      q.passage
    );
    if (!caseDescription) {
      return {
        valid: false,
        error: `Question ${index + 1} (clinical_case) requires a non-empty caseDescription.`,
      };
    }
    const cleaned = { caseDescription };
    const patientMeta = q.patientMeta !== undefined ? q.patientMeta : rawData.patientMeta;
    if (patientMeta !== undefined && patientMeta !== null) {
      cleaned.patientMeta = patientMeta;
    }
    if (attachRes.value.length > 0) cleaned.attachments = attachRes.value;
    if (imageCaption) cleaned.imageCaption = imageCaption;
    return { valid: true, questionData: cleaned, imageCaption };
  }

  if (questionType === 'image_based') {
    const hasOptionImgs = Boolean(optionImages && Object.keys(optionImages).length > 0);
    if (!imageUrl && attachRes.value.length === 0 && !hasOptionImgs) {
      return {
        valid: false,
        error: `Question ${index + 1} (image_based) requires an imageUrl, attachments, or optionImages.`,
      };
    }
    const cleaned = {};
    if (imageCaption) cleaned.imageCaption = imageCaption;
    if (attachRes.value.length > 0) cleaned.attachments = attachRes.value;
    return {
      valid: true,
      questionData: Object.keys(cleaned).length > 0 ? cleaned : null,
      imageCaption,
    };
  }

  return { valid: true, questionData: null, imageCaption };
}

function validateAndSanitizeUnaniQuestion(q, index = 0) {
  if (!q || typeof q !== 'object') {
    return { valid: false, error: `Question at index ${index} must be an object.` };
  }

  const questionType = normalizeUnaniQuestionType(q.questionType ?? q.type);
  if (!questionType) {
    return {
      valid: false,
      error: `Question ${index + 1} has unsupported questionType "${q.questionType ?? q.type}".`,
    };
  }

  const rawImageUrl = q.imageUrl ?? q.image_url ?? q.image ?? q.questionImage ?? q.imgUrl;
  let normalizedImageUrl = null;
  if (rawImageUrl !== undefined && rawImageUrl !== null && rawImageUrl !== '') {
    const imgRes = validateAndNormalizeMediaUrl(rawImageUrl, `Question ${index + 1} imageUrl`);
    if (!imgRes.valid) return imgRes;
    normalizedImageUrl = imgRes.value;
  }

  const optImgRes = normalizeOptionImages(q.optionImages ?? q.option_images ?? q.optionMedia, index);
  if (!optImgRes.valid) return optImgRes;

  const structuredRes = validateAndSanitizeUnaniQuestionData(
    q,
    questionType,
    normalizedImageUrl,
    optImgRes.value,
    index
  );
  if (!structuredRes.valid) return structuredRes;

  const rawQuestionText = q.questionText !== undefined ? q.questionText : (q.text !== undefined ? q.text : q.question);
  if (!rawQuestionText || typeof rawQuestionText !== 'string' || !rawQuestionText.trim()) {
    return { valid: false, error: `Question ${index + 1} is missing a valid questionText.` };
  }
  const questionText = rawQuestionText.trim();
  const qTextErr = findForbiddenInlineMedia(questionText, `Question ${index + 1} questionText`);
  if (qTextErr) return { valid: false, error: qTextErr };

  if (!q.options || typeof q.options !== 'object') {
    return { valid: false, error: `Question ${index + 1} is missing valid options (A, B, C, D).` };
  }
  const options = {};
  for (const key of ['A', 'B', 'C', 'D']) {
    const val = q.options[key];
    if (val === undefined || val === null || String(val).trim() === '') {
      return { valid: false, error: `Question ${index + 1} is missing option ${key}.` };
    }
    const optErr = findForbiddenInlineMedia(String(val), `Question ${index + 1} options.${key}`);
    if (optErr) return { valid: false, error: optErr };
    options[key] = String(val).trim();
  }

  const rawCorrect = q.correctOption !== undefined ? q.correctOption : q.correctAnswer;
  const correctOption = rawCorrect ? String(rawCorrect).trim().toUpperCase() : '';
  if (!['A', 'B', 'C', 'D'].includes(correctOption)) {
    return { valid: false, error: `Question ${index + 1} must have correctOption as 'A', 'B', 'C', or 'D'.` };
  }

  let passage = null;
  if (q.passage !== undefined && q.passage !== null && q.passage !== '') {
    if (typeof q.passage !== 'string') {
      return { valid: false, error: `Question ${index + 1}: passage must be a string.` };
    }
    const passErr = findForbiddenInlineMedia(q.passage, `Question ${index + 1} passage`);
    if (passErr) return { valid: false, error: passErr };
    passage = q.passage.trim();
  }

  let tableData = null;
  if (q.tableData !== undefined && q.tableData !== null && q.tableData !== '') {
    if (typeof q.tableData === 'string') {
      try {
        tableData = JSON.parse(q.tableData);
      } catch (_) {
        return { valid: false, error: `Question ${index + 1}: tableData must be valid JSON.` };
      }
    } else if (Array.isArray(q.tableData) || typeof q.tableData === 'object') {
      tableData = q.tableData;
    } else {
      return { valid: false, error: `Question ${index + 1}: tableData must be a JSON object or Array.` };
    }
    const tblErr = findForbiddenInlineMedia(tableData, `Question ${index + 1} tableData`);
    if (tblErr) return { valid: false, error: tblErr };
  }

  let explanation = '';
  if (q.explanation !== undefined && q.explanation !== null && q.explanation !== '') {
    const expStr = String(q.explanation).trim();
    const expErr = findForbiddenInlineMedia(expStr, `Question ${index + 1} explanation`);
    if (expErr) return { valid: false, error: expErr };
    explanation = expStr;
  }

  const sanitized = {
    questionType,
    questionText,
    questionData: structuredRes.questionData,
    passage,
    tableData,
    imageUrl: normalizedImageUrl,
    imageCaption: structuredRes.imageCaption || null,
    optionImages: optImgRes.value,
    options,
    optionLabels: (q.optionLabels && typeof q.optionLabels === 'object' && !Array.isArray(q.optionLabels))
      ? {
          A: String(q.optionLabels.A || 'A').trim(),
          B: String(q.optionLabels.B || 'B').trim(),
          C: String(q.optionLabels.C || 'C').trim(),
          D: String(q.optionLabels.D || 'D').trim(),
        }
      : null,
    optionLabelStyle: ['alpha', 'numeric', 'roman'].includes(String(q.optionLabelStyle || '').trim().toLowerCase())
      ? String(q.optionLabelStyle).trim().toLowerCase()
      : null,
    questionNumber: (q.questionNumber !== undefined && q.questionNumber !== null && q.questionNumber !== '' && Number.isFinite(Number(q.questionNumber)))
      ? Number(q.questionNumber)
      : null,
    correctOption,
    explanation,
  };

  if (q._id && mongoose.Types.ObjectId.isValid(q._id)) {
    sanitized._id = q._id;
  }

  return { valid: true, question: sanitized };
}

function sanitizeUnaniQuestionForStudent(question, isRoot = true) {
  if (!question || typeof question !== 'object') return question;
  const plain = typeof question.toObject === 'function' ? question.toObject() : question;
  const sanitized = {};
  for (const [key, value] of Object.entries(plain)) {
    if (STUDENT_ANSWER_DENY_KEYS.has(key.replace(/[_\s-]/g, '').toLowerCase())) continue;
    if (Array.isArray(value)) {
      sanitized[key] = value.map((item) => sanitizeUnaniQuestionForStudent(item, false));
    } else if (value && typeof value === 'object' && !(value instanceof Date) && !mongoose.Types.ObjectId.isValid(value)) {
      sanitized[key] = sanitizeUnaniQuestionForStudent(value, false);
    } else {
      sanitized[key] = value;
    }
  }
  if (isRoot && !sanitized.questionType) sanitized.questionType = 'standard_mcq';
  return sanitized;
}

async function signUnaniQuestionMediaLinks(questionObj, signerFn) {
  if (!questionObj || typeof questionObj !== 'object' || typeof signerFn !== 'function') {
    return questionObj;
  }
  const plain = typeof questionObj.toObject === 'function' ? questionObj.toObject() : questionObj;
  const out = { ...plain };

  const rawPrimary = out.imageUrl || out.image || out.questionImage || out.imgUrl;
  if (typeof rawPrimary === 'string' && rawPrimary.trim()) {
    try {
      const signed = await signerFn(rawPrimary.trim());
      out.imageUrl = signed;
    } catch (_) { /* keep existing */ }
  }

  if (out.optionImages && typeof out.optionImages === 'object') {
    const signedOpts = { ...out.optionImages };
    await Promise.all(['A', 'B', 'C', 'D'].map(async (key) => {
      const entry = signedOpts[key];
      if (!entry) return;
      if (typeof entry === 'string' && entry.trim()) {
        try { signedOpts[key] = await signerFn(entry.trim()); } catch (_) {}
      } else if (typeof entry === 'object' && typeof entry.url === 'string' && entry.url.trim()) {
        try { signedOpts[key] = { ...entry, url: await signerFn(entry.url.trim()) }; } catch (_) {}
      }
    }));
    out.optionImages = signedOpts;
  }

  if (out.questionData && typeof out.questionData === 'object' && Array.isArray(out.questionData.attachments)) {
    const signedAtts = await Promise.all(out.questionData.attachments.map(async (att) => {
      if (typeof att === 'string' && att.trim()) {
        try { return await signerFn(att.trim()); } catch (_) { return att; }
      }
      if (att && typeof att === 'object' && typeof att.url === 'string' && att.url.trim()) {
        try { return { ...att, url: await signerFn(att.url.trim()) }; } catch (_) { return att; }
      }
      return att;
    }));
    out.questionData = { ...out.questionData, attachments: signedAtts };
  }

  return out;
}

module.exports = {
  UNANI_QUESTION_TYPES,
  normalizeUnaniQuestionType,
  validateAndSanitizeUnaniQuestion,
  sanitizeUnaniQuestionForStudent,
  signUnaniQuestionMediaLinks,
};
