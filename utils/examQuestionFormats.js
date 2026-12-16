const crypto = require('crypto');
const mongoose = require('mongoose');
const { normalizeS3Reference } = require('./s3MediaSigner');

const QUESTION_TYPES = Object.freeze([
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

const QUESTION_TYPE_ALIASES = Object.freeze({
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
  statement_conclusion: 'statement_conclusion',
  statement_and_conclusion: 'statement_conclusion',
  statement_argument: 'statement_argument',
  statement_and_argument: 'statement_argument',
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

const DEFAULT_PROMPTS = Object.freeze({
  two_statement: 'Consider the following two statements and choose the correct option:',
  assertion_reason: 'Given below are two statements: one is labelled as Assertion (A) and the other as Reason (R).',
  multiple_statement: 'Consider the following statements and select the correct option:',
  statement_assumption: 'Evaluate the following statement and the given assumptions:',
  statement_conclusion: 'Evaluate the following statement and the given conclusions:',
  statement_argument: 'Evaluate the following statement and the given arguments:',
  clinical_case: 'Read the clinical case and choose the most appropriate option:',
  image_based: 'Observe the given image and select the correct option:',
});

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

function normalizeQuestionType(rawType) {
  if (rawType === undefined || rawType === null || String(rawType).trim() === '') {
    return 'standard_mcq';
  }
  const key = String(rawType)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '');
  return QUESTION_TYPE_ALIASES[key] || null;
}

const MAX_MEDIA_URL_LENGTH = 4096;
const FORBIDDEN_MEDIA_SCHEME_RE = /^(?:data:|javascript:|vbscript:|file:|blob:)/i;
const EMBEDDED_BASE64_DATA_URI_RE = /data:(?:image|audio|video|application)\/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*;base64,/i;
const ALLOWED_OPTION_IMAGE_KEYS = new Set(['A', 'B', 'C', 'D', 'a', 'b', 'c', 'd']);

function findForbiddenInlineMedia(value, pathLabel) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^data:/i.test(trimmed) || EMBEDDED_BASE64_DATA_URI_RE.test(trimmed)) {
      return `${pathLabel}: inline Base64/data URI media is not allowed. Upload media to hosted storage first.`;
    }
    if (/^(?:javascript:|vbscript:|file:|blob:)/i.test(trimmed)) {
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
  if (!trimmed) {
    return { valid: true, value: null };
  }
  if (/[\r\n\t\0]/.test(trimmed)) {
    return { valid: false, error: `${fieldLabel}: media URL contains invalid control characters.` };
  }
  if (/^data:/i.test(trimmed)) {
    return {
      valid: false,
      error: `${fieldLabel}: inline Base64/data URI media is not allowed. Upload media to hosted storage first.`,
    };
  }
  if (FORBIDDEN_MEDIA_SCHEME_RE.test(trimmed)) {
    return { valid: false, error: `${fieldLabel}: unsupported media URI scheme is not allowed.` };
  }
  if (trimmed.length > MAX_MEDIA_URL_LENGTH) {
    return { valid: false, error: `${fieldLabel}: media URL exceeds maximum allowed length.` };
  }

  const s3Ref = typeof normalizeS3Reference === 'function' ? normalizeS3Reference(trimmed) : null;
  if (s3Ref && s3Ref.s3Key) {
    const { bucket: mediaBucket, region: mediaRegion } = require('../config/s3');
    return {
      valid: true,
      value: `https://${mediaBucket}.s3.${mediaRegion}.amazonaws.com/${s3Ref.s3Key}`,
    };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) {
        return { valid: false, error: `${fieldLabel}: malformed HTTP(S) media URL.` };
      }
      return { valid: true, value: trimmed };
    } catch (_) {
      return { valid: false, error: `${fieldLabel}: malformed HTTP(S) media URL.` };
    }
  }

  if (/^\/uploads\/[a-zA-Z0-9._\/-]+$/i.test(trimmed) && !trimmed.includes('..')) {
    return { valid: true, value: trimmed };
  }

  return {
    valid: false,
    error: `${fieldLabel}: invalid or unsupported media URL. Expected an HTTP(S) URL or supported S3 media key.`,
  };
}

function normalizeMediaUrlValue(rawUrl) {
  const res = validateAndNormalizeMediaUrl(rawUrl, 'Media URL');
  return res.valid ? res.value : null;
}

function normalizeOptionalString(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveQuestionNumber(question, fallbackIndex = 0) {
  const raw = question && typeof question === 'object' ? question.questionNumber : question;
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallbackIndex + 1;
}

function normalizeLabeledList(rawList, { defaultLabelFn }) {
  if (!Array.isArray(rawList)) return [];
  const normalized = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) {
        normalized.push({ label: defaultLabelFn(i), text });
      }
    } else if (item && typeof item === 'object') {
      const text = normalizeOptionalString(
        item.text ?? item.statement ?? item.value ?? item.content ?? item.description
      );
      const label = normalizeOptionalString(item.label ?? item.number ?? item.key) || defaultLabelFn(i);
      if (text) {
        normalized.push({ label, text });
      }
    }
  }
  return normalized;
}

function normalizeOptionImages(rawOptionImages, questionIndex) {
  if (rawOptionImages === undefined || rawOptionImages === null || rawOptionImages === '') {
    return { valid: true, value: null };
  }
  if (typeof rawOptionImages !== 'object' || Array.isArray(rawOptionImages)) {
    return { valid: false, error: `Question ${questionIndex + 1}: optionImages must be an object keyed by A, B, C, D.` };
  }

  for (const rawKey of Object.keys(rawOptionImages)) {
    if (!ALLOWED_OPTION_IMAGE_KEYS.has(rawKey)) {
      return {
        valid: false,
        error: `Question ${questionIndex + 1}: unsupported optionImages key "${rawKey}". Only A, B, C, D are allowed.`,
      };
    }
  }

  const out = {};
  for (const key of ['A', 'B', 'C', 'D']) {
    const entry = rawOptionImages[key] ?? rawOptionImages[key.toLowerCase()];
    if (entry === undefined || entry === null || entry === '') continue;
    if (typeof entry === 'string') {
      const mediaRes = validateAndNormalizeMediaUrl(entry, `Question ${questionIndex + 1} optionImages.${key}`);
      if (!mediaRes.valid) return mediaRes;
      if (mediaRes.value) out[key] = { url: mediaRes.value, caption: '' };
    } else if (typeof entry === 'object' && !Array.isArray(entry)) {
      const deepMediaErr = findForbiddenInlineMedia(entry, `Question ${questionIndex + 1} optionImages.${key}`);
      if (deepMediaErr) return { valid: false, error: deepMediaErr };

      const rawUrl = entry.url ?? entry.imageUrl ?? entry.image_url ?? entry.src;
      if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === 'string' && !rawUrl.trim())) {
        return {
          valid: false,
          error: `Question ${questionIndex + 1}: optionImages.${key} must include a valid url.`,
        };
      }
      const mediaRes = validateAndNormalizeMediaUrl(rawUrl, `Question ${questionIndex + 1} optionImages.${key}.url`);
      if (!mediaRes.valid) return mediaRes;
      const caption = normalizeOptionalString(entry.caption ?? entry.imageCaption) || '';
      if (mediaRes.value) out[key] = { url: mediaRes.value, caption };
    } else {
      return { valid: false, error: `Question ${questionIndex + 1}: optionImages.${key} must be a URL string or { url, caption } object.` };
    }
  }

  return { valid: true, value: Object.keys(out).length > 0 ? out : null };
}

function normalizeClinicalAttachments(rawAttachments, questionIndex) {
  if (rawAttachments === undefined || rawAttachments === null || rawAttachments === '') {
    return { valid: true, value: [] };
  }
  if (!Array.isArray(rawAttachments)) {
    return { valid: false, error: `Question ${questionIndex + 1}: clinical case attachments must be an array.` };
  }
  const attachments = [];
  for (let i = 0; i < rawAttachments.length; i++) {
    const item = rawAttachments[i];
    if (item === undefined || item === null || item === '') continue;
    if (typeof item === 'string') {
      const mediaRes = validateAndNormalizeMediaUrl(item, `Question ${questionIndex + 1} attachments[${i}]`);
      if (!mediaRes.valid) return mediaRes;
      if (mediaRes.value) attachments.push({ url: mediaRes.value, caption: '' });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const deepMediaErr = findForbiddenInlineMedia(item, `Question ${questionIndex + 1} attachments[${i}]`);
      if (deepMediaErr) return { valid: false, error: deepMediaErr };

      const rawUrl = item.url ?? item.imageUrl ?? item.image_url ?? item.src;
      if (rawUrl === undefined || rawUrl === null || (typeof rawUrl === 'string' && !rawUrl.trim())) {
        return {
          valid: false,
          error: `Question ${questionIndex + 1}: attachments[${i}] must include a valid url.`,
        };
      }
      const mediaRes = validateAndNormalizeMediaUrl(rawUrl, `Question ${questionIndex + 1} attachments[${i}].url`);
      if (!mediaRes.valid) return mediaRes;
      const caption = normalizeOptionalString(item.caption ?? item.imageCaption) || '';
      if (mediaRes.value) attachments.push({ url: mediaRes.value, caption });
    } else {
      return {
        valid: false,
        error: `Question ${questionIndex + 1}: attachments[${i}] must be a URL string or { url, caption } object.`,
      };
    }
  }
  return { valid: true, value: attachments };
}

function validateAndSanitizeQuestionData(q, questionType, imageUrl, optionImages, index) {
  const rawData = (q.questionData && typeof q.questionData === 'object' && !Array.isArray(q.questionData))
    ? q.questionData
    : {};
  const rawCaption = q.imageCaption !== undefined
    ? q.imageCaption
    : (q.image_caption !== undefined ? q.image_caption : (rawData.imageCaption ?? rawData.image_caption));
  const imageCaption = normalizeOptionalString(rawCaption);

  const rawAttachmentsInput = q.attachments !== undefined ? q.attachments : rawData.attachments;
  if (rawAttachmentsInput !== undefined && rawAttachmentsInput !== null && questionType !== 'clinical_case' && questionType !== 'image_based') {
    const attachCheck = normalizeClinicalAttachments(rawAttachmentsInput, index);
    if (!attachCheck.valid) return attachCheck;
  }

  const deepMediaError = findForbiddenInlineMedia(rawData, `Question ${index + 1} questionData`);
  if (deepMediaError) {
    return { valid: false, error: deepMediaError };
  }

  if (questionType === 'standard_mcq') {
    const attachRes = normalizeClinicalAttachments(rawAttachmentsInput, index);
    if (!attachRes.valid) return attachRes;
    const cleanedData = {};
    if (imageCaption) cleanedData.imageCaption = imageCaption;
    if (attachRes.value.length > 0) cleanedData.attachments = attachRes.value;
    return {
      valid: true,
      questionData: Object.keys(cleanedData).length > 0 ? cleanedData : null,
      imageCaption,
    };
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
    const kind = questionType.replace('statement_', ''); // assumption | conclusion | argument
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
    const attachRes = normalizeClinicalAttachments(
      q.attachments !== undefined ? q.attachments : rawData.attachments,
      index
    );
    if (!attachRes.valid) return attachRes;

    const patientMeta = q.patientMeta !== undefined ? q.patientMeta : rawData.patientMeta;
    if (patientMeta !== undefined && patientMeta !== null) {
      const patientMetaErr = findForbiddenInlineMedia(patientMeta, `Question ${index + 1} patientMeta`);
      if (patientMetaErr) return { valid: false, error: patientMetaErr };
    }
    const clinicalData = {
      caseDescription,
      ...(patientMeta ? { patientMeta } : {}),
      ...(attachRes.value.length > 0 ? { attachments: attachRes.value } : {}),
      ...(imageCaption ? { imageCaption } : {}),
    };
    return {
      valid: true,
      questionData: clinicalData,
      imageCaption,
    };
  }

  if (questionType === 'image_based') {
    const attachRes = normalizeClinicalAttachments(
      q.attachments !== undefined ? q.attachments : rawData.attachments,
      index
    );
    if (!attachRes.valid) return attachRes;

    const hasPrimaryImage = Boolean(imageUrl) || attachRes.value.length > 0;
    const hasOptionImage = Boolean(optionImages && Object.keys(optionImages).length > 0);
    if (!hasPrimaryImage && !hasOptionImage) {
      return {
        valid: false,
        error: `Question ${index + 1} (image_based) requires a question imageUrl, attachment, or at least one option image.`,
      };
    }
    return {
      valid: true,
      questionData: {
        ...(imageCaption ? { imageCaption } : {}),
        ...(attachRes.value.length > 0 ? { attachments: attachRes.value } : {}),
      },
      imageCaption,
    };
  }

  return { valid: true, questionData: null, imageCaption };
}

const SUBSTANTIVE_QUESTION_FIELDS = new Set([
  'questionType', 'type',
  'questionText', 'text', 'question',
  'options', 'correctOption', 'correctAnswer',
  'passage',
  'imageUrl', 'image_url', 'image', 'questionImage', 'imgUrl',
  'imageCaption', 'image_caption',
  'optionImages', 'option_images', 'optionMedia',
  'questionData',
  'statement1', 'statement2', 'statementI', 'statementII', 'statement_1', 'statement_2',
  'assertion', 'reason', 'assertionA', 'reasonR',
  'mainStatement', 'statement', 'premise',
  'statements', 'subStatements', 'assumptions', 'conclusions', 'arguments',
  'caseDescription', 'caseText', 'clinicalCase', 'vignette',
  'attachments', 'patientMeta',
  'tableData',
  'explanation',
]);

function normalizeStringArrayField(rawVal, fieldLabel) {
  if (rawVal === undefined || rawVal === null) {
    return { valid: true, provided: false, value: undefined };
  }
  if (!Array.isArray(rawVal)) {
    return { valid: false, error: `${fieldLabel} must be an array of strings.` };
  }
  const normalized = [];
  for (let i = 0; i < rawVal.length; i++) {
    const entry = rawVal[i];
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== 'string') {
      return { valid: false, error: `${fieldLabel}[${i}] must be a string.` };
    }
    const trimmed = entry.trim();
    if (trimmed && !normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  return { valid: true, provided: true, value: normalized };
}

function isExtractionTrackedQuestion(q) {
  if (!q || typeof q !== 'object') return false;
  if (q.isExtracted === true) return true;
  if (q.extractionSessionId || q.extractedQuestionId) return true;
  if (typeof q.approved === 'boolean') return true;
  if (typeof q.needsReview === 'boolean') return true;
  if (Array.isArray(q.reviewReasons) && q.reviewReasons.length > 0) return true;
  if (Array.isArray(q.uncertainFields) && q.uncertainFields.length > 0) return true;
  if (q.extractionConfidence !== undefined && q.extractionConfidence !== null) return true;
  return false;
}

function isQuestionPublishReady(q) {
  if (!isExtractionTrackedQuestion(q)) return true;
  if (q.needsReview === true) return false;
  if (q.approved !== true) return false;
  if (!q.reviewedBy || !q.reviewedAt) return false;
  return true;
}

function validateExamPublishReadiness(questions, status = 'Published') {
  const normalizedStatus = typeof status === 'string' ? status.trim().toLowerCase() : 'published';
  if (normalizedStatus !== 'published') {
    return { valid: true, blockingQuestions: [] };
  }
  if (!Array.isArray(questions) || questions.length === 0) {
    return { valid: true, blockingQuestions: [] };
  }

  const blocking = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!isExtractionTrackedQuestion(q)) continue;
    if (q.needsReview === true) {
      const reasons = Array.isArray(q.reviewReasons) && q.reviewReasons.length > 0
        ? ` (${q.reviewReasons.join(', ')})`
        : '';
      const label = q.questionNumber ? `Question ${i + 1} (Paper Q#${q.questionNumber})` : `Question ${i + 1}`;
      blocking.push(`${label} still needs review${reasons}`);
    } else if (q.approved !== true || !q.reviewedBy || !q.reviewedAt) {
      const label = q.questionNumber ? `Question ${i + 1} (Paper Q#${q.questionNumber})` : `Question ${i + 1}`;
      blocking.push(`${label} is not approved`);
    }
  }

  if (blocking.length > 0) {
    const preview = blocking.slice(0, 5).join('; ');
    const suffix = blocking.length > 5 ? ` (+${blocking.length - 5} more)` : '';
    return {
      valid: false,
      blockingQuestions: blocking,
      error: `Cannot publish exam until all extracted questions are reviewed and approved: ${preview}${suffix}.`,
    };
  }

  return { valid: true, blockingQuestions: [] };
}

function normalizeQuestionReviewMetadata(q, index) {
  if (q.approved !== undefined && q.approved !== null && typeof q.approved !== 'boolean') {
    return { valid: false, error: `Question ${index + 1}: approved must be a boolean.` };
  }
  if (q.needsReview !== undefined && q.needsReview !== null && typeof q.needsReview !== 'boolean') {
    return { valid: false, error: `Question ${index + 1}: needsReview must be a boolean.` };
  }
  if (q.isExtracted !== undefined && q.isExtracted !== null && typeof q.isExtracted !== 'boolean') {
    return { valid: false, error: `Question ${index + 1}: isExtracted must be a boolean.` };
  }

  const reasonsRes = normalizeStringArrayField(q.reviewReasons, `Question ${index + 1}: reviewReasons`);
  if (!reasonsRes.valid) return reasonsRes;

  const uncertainRes = normalizeStringArrayField(q.uncertainFields, `Question ${index + 1}: uncertainFields`);
  if (!uncertainRes.valid) return uncertainRes;

  let extractionConfidence;
  if (q.extractionConfidence !== undefined && q.extractionConfidence !== null && q.extractionConfidence !== '') {
    const parsedConf = Number(q.extractionConfidence);
    if (!Number.isFinite(parsedConf) || parsedConf < 0 || parsedConf > 100) {
      return {
        valid: false,
        error: `Question ${index + 1}: extractionConfidence must be a finite number between 0 and 100.`,
      };
    }
    extractionConfidence = parsedConf;
  }

  const tracked = isExtractionTrackedQuestion({
    isExtracted: q.isExtracted,
    approved: typeof q.approved === 'boolean' ? q.approved : undefined,
    needsReview: typeof q.needsReview === 'boolean' ? q.needsReview : undefined,
    reviewReasons: reasonsRes.value,
    uncertainFields: uncertainRes.value,
    extractionConfidence,
  });

  if (!tracked) {
    return { valid: true, tracked: false, fields: {} };
  }

  const hasUnresolvedReasons = Boolean(
    (reasonsRes.value && reasonsRes.value.length > 0) ||
    (uncertainRes.value && uncertainRes.value.length > 0)
  );

  if (hasUnresolvedReasons && (q.needsReview === false || q.approved === true)) {
    return {
      valid: false,
      error: `Question ${index + 1}: cannot mark needsReview=false or approved=true while reviewReasons or uncertainFields are non-empty.`,
    };
  }

  const needsReview = hasUnresolvedReasons
    ? true
    : (typeof q.needsReview === 'boolean' ? q.needsReview : false);

  // A question requiring review must NEVER be treated as approved, regardless of client flags.
  // An extracted question without an explicit approved=true defaults to false.
  const approved = needsReview ? false : (q.approved === true);

  return {
    valid: true,
    tracked: true,
    fields: {
      isExtracted: typeof q.isExtracted === 'boolean' ? q.isExtracted : true,
      approved,
      needsReview,
      reviewReasons: reasonsRes.provided ? reasonsRes.value : [],
      uncertainFields: uncertainRes.provided ? uncertainRes.value : [],
      extractionConfidence: extractionConfidence !== undefined ? extractionConfidence : null,
      ...(q.reviewedBy ? { reviewedBy: String(q.reviewedBy).trim() } : {}),
      ...(q.reviewedAt ? { reviewedAt: q.reviewedAt } : {}),
    },
  };
}

/**
 * Validates and sanitizes a single question across standard & advanced Homeopathy MCQ formats.
 * Preserves 100% backward compatibility for standard MCQs.
 */
function formatMatchPairOption(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;

  // Quick guard: only A-F, I, V, J, L, 1, and match-pair punctuation
  if (!/^[A-FIVJL1,.;:\-\u2013\u2014\s]+$/i.test(trimmed)) return trimmed;

  const chunks = trimmed
    .split(/[,.;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (chunks.length < 3) return trimmed;

  const parsed = [];
  const usedRomans = new Set();

  for (let chunk of chunks) {
    // Normalize en-dash / em-dash / colon to hyphen
    chunk = chunk.replace(/[\u2013\u2014:]/g, '-');
    // Fix OCR doubled-A before Roman: AAI / AAII / AAIV -> A-I / A-II / A-IV
    chunk = chunk.replace(/^AA(I{1,3}|IV|VI?)$/i, 'A-$1');
    // Fix OCR AJ / AJL -> A-I
    chunk = chunk.replace(/^A-?(?:JL|J)$/i, 'A-I');

    // Bare key (e.g. "A" in "A B-II, CII, D-IV") -> defer Roman inference
    if (/^[A-F]$/i.test(chunk)) {
      parsed.push({ key: chunk.toUpperCase(), roman: null, ambiguousIL: false });
      continue;
    }

    const m = chunk.match(/^([A-F])\s*-?\s*([IVJL1]{1,4})$/i);
    if (!m) return trimmed;
    const key = m[1].toUpperCase();
    let rawRom = m[2].toUpperCase();

    // OCR artifact "C-1IV" -> "IV" (leading '1' noise before IV)
    if (/^1IV$/.test(rawRom)) {
      rawRom = 'IV';
    } else {
      rawRom = rawRom.replace(/1/g, 'I').replace(/J/g, 'I');
    }

    const isAmbiguousIL = rawRom === 'IL';
    if (isAmbiguousIL) {
      rawRom = 'II';
    } else {
      rawRom = rawRom.replace(/L/g, 'I');
    }

    if (!/^(?:I{1,3}|IV|VI?)$/.test(rawRom)) return trimmed;
    usedRomans.add(rawRom);
    parsed.push({ key, roman: rawRom, ambiguousIL: isAmbiguousIL });
  }

  const romanPairCount = parsed.filter((p) => p.roman !== null).length;
  if (romanPairCount < 2) return trimmed;

  // Context-aware disambiguation for ambiguous "IL" (II vs III) and bare key
  for (const item of parsed) {
    if (item.ambiguousIL && usedRomans.has('II') && !usedRomans.has('III')) {
      // If another pair already uses II, IL was likely III
      const otherHasII = parsed.some((p) => p !== item && p.roman === 'II');
      if (otherHasII) {
        item.roman = 'III';
        usedRomans.add('III');
      }
    }
    if (item.roman === null) {
      item.roman = !usedRomans.has('I') ? 'I' : (!usedRomans.has('III') ? 'III' : 'I');
      usedRomans.add(item.roman);
    }
  }

  const distinctKeys = new Set(parsed.map((p) => p.key));
  if (parsed.length < 3 || distinctKeys.size < 3) return trimmed;
  return parsed.map((p) => `${p.key}-${p.roman}`).join(', ');
}

function formatOptionSequence(raw, { isSequenceContext = false } = {}) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;

  // Reject anything containing digits, lowercase letters, or unexpected punctuation
  if (!/^[A-Z,.;\-\s]+$/.test(trimmed)) {
    return trimmed;
  }

  const hasSeparator = /[,.;\-\s]/.test(trimmed);
  if (hasSeparator) {
    const tokens = trimmed.split(/[,.;\-\s]+/).filter(Boolean);
    if (tokens.length === 0) return trimmed;

    // Expand tokens: either all single letters (e.g. "D,C,B A", "A B C D")
    // or mixed compact/single tokens where all letters are in A-F (e.g. "C,ABD")
    const expanded = [];
    for (const tok of tokens) {
      if (tok.length === 1) {
        expanded.push(tok);
      } else if (tok.length <= 5 && /^[A-F]+$/.test(tok)) {
        expanded.push(...tok.split(''));
      } else {
        return trimmed;
      }
    }

    if (expanded.length < 2 || expanded.length > 6) return trimmed;
    if (new Set(expanded).size !== expanded.length) return trimmed;
    if (!isSequenceContext && expanded.length === 2 && !expanded.every((c) => 'ABCDEF'.includes(c))) {
      return trimmed;
    }
    return expanded.join(', ');
  }

  // Compact representation without separators (e.g. "ABCD", "ABDC")
  if (!/^[A-Z]{2,6}$/.test(trimmed)) return trimmed;
  const chars = trimmed.split('');
  if (new Set(chars).size !== chars.length) return trimmed;

  if (chars.length === 2) {
    // Ambiguous 2-letter string like "AB": normalize only when sequence context is established
    return (isSequenceContext && /^[A-F]{2}$/.test(trimmed)) ? chars.join(', ') : trimmed;
  }

  // 3-6 unique uppercase letters: normalize if sequence context OR permutation of option labels A-D / A-E
  const isOptionLabelPerm =
    (chars.length === 4 && chars.every((c) => 'ABCD'.includes(c))) ||
    (chars.length === 5 && chars.every((c) => 'ABCDE'.includes(c)));
  if (isSequenceContext || isOptionLabelPerm) {
    return chars.join(', ');
  }
  return trimmed;
}

function normalizeOptionsSequences(options, { questionType = null } = {}) {
  if (!options || typeof options !== 'object') return options;
  const values = ['A', 'B', 'C', 'D'].map((k) => String(options[k] || '').trim());
  const sepSeqCount = values.filter((v) => /^[A-Z](?:[,.;\-\s]+[A-Z]){1,5}$/.test(v) || /^[A-F]+(?:[,.;\-\s]+[A-F]+){1,5}$/.test(v)).length;
  const compactPermCount = values.filter((v) => /^[ABCD]{4}$/.test(v) && new Set(v.split('')).size === 4).length;
  const isSequenceContext = sepSeqCount >= 1 || compactPermCount >= 2 || questionType === 'multiple_statement' || questionType === 'match_list';

  const normalized = { ...options };
  for (const k of ['A', 'B', 'C', 'D']) {
    if (typeof normalized[k] === 'string') {
      const matchFormatted = formatMatchPairOption(normalized[k]);
      normalized[k] = matchFormatted !== normalized[k]
        ? matchFormatted
        : formatOptionSequence(normalized[k], { isSequenceContext });
    }
  }
  return normalized;
}

function validateAndSanitizeQuestion(q, index = 0) {
  if (!q || typeof q !== 'object') {
    return { valid: false, error: `Question at index ${index} must be an object.` };
  }

  const questionType = normalizeQuestionType(q.questionType ?? q.type);
  if (!questionType) {
    return {
      valid: false,
      error: `Question ${index + 1} has unsupported questionType "${q.questionType ?? q.type}".`,
    };
  }

  // Validate all primary image aliases so inline data URIs cannot hide in secondary alias keys
  for (const aliasKey of ['imageUrl', 'image_url', 'image', 'questionImage', 'imgUrl']) {
    const candidate = q[aliasKey];
    if (candidate !== undefined && candidate !== null && candidate !== '') {
      if (typeof candidate !== 'string') {
        return { valid: false, error: `Question ${index + 1}: ${aliasKey} must be a string URL.` };
      }
      const checkRes = validateAndNormalizeMediaUrl(candidate, `Question ${index + 1}: ${aliasKey}`);
      if (!checkRes.valid) {
        return checkRes;
      }
    }
  }

  // Image URL (optional string, normalized to canonical S3 URL if applicable)
  const rawImageUrl = (q.imageUrl !== undefined && q.imageUrl !== null && q.imageUrl !== '')
    ? q.imageUrl
    : (q.image_url || q.image || q.questionImage || q.imgUrl);

  let normalizedImageUrl = null;
  if (rawImageUrl !== undefined && rawImageUrl !== null && rawImageUrl !== '') {
    const mediaRes = validateAndNormalizeMediaUrl(rawImageUrl, `Question ${index + 1}: imageUrl`);
    if (!mediaRes.valid) {
      return mediaRes;
    }
    normalizedImageUrl = mediaRes.value;
  }

  // Option images (optional { A: { url, caption }, ... })
  const optionImagesRes = normalizeOptionImages(
    q.optionImages ?? q.option_images ?? q.optionMedia,
    index
  );
  if (!optionImagesRes.valid) {
    return optionImagesRes;
  }
  const optionImages = optionImagesRes.value;

  // Validate per-type questionData first
  const structuredRes = validateAndSanitizeQuestionData(
    q,
    questionType,
    normalizedImageUrl,
    optionImages,
    index
  );
  if (!structuredRes.valid) {
    return structuredRes;
  }

  const reviewRes = normalizeQuestionReviewMetadata(q, index);
  if (!reviewRes.valid) {
    return reviewRes;
  }

  const rawQuestionText = q.questionText !== undefined ? q.questionText : (q.text !== undefined ? q.text : q.question);
  if (!rawQuestionText || typeof rawQuestionText !== 'string' || !rawQuestionText.trim()) {
    return { valid: false, error: `Question ${index + 1} is missing a valid questionText.` };
  }
  const finalQuestionText = rawQuestionText.trim();
  const qTextInlineErr = findForbiddenInlineMedia(finalQuestionText, `Question ${index + 1} questionText`);
  if (qTextInlineErr) {
    return { valid: false, error: qTextInlineErr };
  }
  if (structuredRes.imageCaption) {
    const capInlineErr = findForbiddenInlineMedia(structuredRes.imageCaption, `Question ${index + 1} imageCaption`);
    if (capInlineErr) {
      return { valid: false, error: capInlineErr };
    }
  }

  if (!q.options || typeof q.options !== 'object') {
    return { valid: false, error: `Question ${index + 1} is missing valid options.` };
  }

  const sanitizedOptions = {};
  for (const opt of ['A', 'B', 'C', 'D']) {
    const val = q.options[opt];
    if (val === undefined || val === null || String(val).trim() === '') {
      return { valid: false, error: `Question ${index + 1} is missing option ${opt}.` };
    }
    const optInlineErr = findForbiddenInlineMedia(String(val), `Question ${index + 1} options.${opt}`);
    if (optInlineErr) {
      return { valid: false, error: optInlineErr };
    }
    sanitizedOptions[opt] = String(val).trim();
  }
  Object.assign(sanitizedOptions, normalizeOptionsSequences(sanitizedOptions, { questionType }));

  const rawCorrect = q.correctOption !== undefined ? q.correctOption : q.correctAnswer;
  const normalizedCorrect = rawCorrect ? String(rawCorrect).trim().toUpperCase() : '';
  if (!['A', 'B', 'C', 'D'].includes(normalizedCorrect)) {
    return { valid: false, error: `Question ${index + 1} must have correctOption as 'A', 'B', 'C', or 'D'.` };
  }

  const sanitizedQuestion = {
    questionType,
    questionText: finalQuestionText,
    options: sanitizedOptions,
    correctOption: normalizedCorrect,
    passage: null,
    imageUrl: normalizedImageUrl,
    imageCaption: structuredRes.imageCaption || null,
    optionImages,
    questionData: structuredRes.questionData,
    tableData: null,
    explanation: '',
    subject: normalizeOptionalString(q.subject ?? q.category),
    chapter: normalizeOptionalString(q.chapter),
    topic: normalizeOptionalString(q.topic),
    questionNumber: (q.questionNumber !== undefined && q.questionNumber !== null && q.questionNumber !== '' && Number.isFinite(Number(q.questionNumber)))
      ? Number(q.questionNumber)
      : null,
    sourceQuestionId: normalizeOptionalString(q.sourceQuestionId),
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
    ...(reviewRes.tracked ? reviewRes.fields : {}),
  };

  if (q.explanation !== undefined && q.explanation !== null && q.explanation !== '') {
    const explStr = String(q.explanation).trim();
    const explInlineErr = findForbiddenInlineMedia(explStr, `Question ${index + 1} explanation`);
    if (explInlineErr) {
      return { valid: false, error: explInlineErr };
    }
    sanitizedQuestion.explanation = explStr;
  }

  if (q._id && mongoose.Types.ObjectId.isValid(q._id)) {
    sanitizedQuestion._id = q._id;
  }

  // passage (optional String)
  if (q.passage !== undefined && q.passage !== null && q.passage !== '') {
    if (typeof q.passage !== 'string') {
      return { valid: false, error: `Question ${index + 1}: passage must be a string.` };
    }
    const passageInlineErr = findForbiddenInlineMedia(q.passage, `Question ${index + 1} passage`);
    if (passageInlineErr) {
      return { valid: false, error: passageInlineErr };
    }
    sanitizedQuestion.passage = q.passage.trim();
  }

  // tableData (optional JSON/Array structure)
  if (q.tableData !== undefined && q.tableData !== null && q.tableData !== '') {
    if (typeof q.tableData === 'string') {
      try {
        sanitizedQuestion.tableData = JSON.parse(q.tableData);
      } catch (e) {
        return { valid: false, error: `Question ${index + 1}: tableData must be a valid JSON or Array structure.` };
      }
    } else if (Array.isArray(q.tableData) || typeof q.tableData === 'object') {
      sanitizedQuestion.tableData = q.tableData;
    } else {
      return { valid: false, error: `Question ${index + 1}: tableData must be a JSON object or Array.` };
    }
    const tableInlineErr = findForbiddenInlineMedia(sanitizedQuestion.tableData, `Question ${index + 1} tableData`);
    if (tableInlineErr) {
      return { valid: false, error: tableInlineErr };
    }
  }

  return { valid: true, question: sanitizedQuestion };
}

/**
 * Collects all image URLs associated with a question (primary, option images, clinical attachments).
 */
function getQuestionImageUrls(question) {
  if (!question || typeof question !== 'object') return [];
  const urls = [];
  const primary = question.imageUrl || question.image || question.questionImage || question.imgUrl;
  if (typeof primary === 'string' && primary.trim()) {
    urls.push(primary.trim());
  }
  if (question.optionImages && typeof question.optionImages === 'object') {
    for (const key of ['A', 'B', 'C', 'D']) {
      const opt = question.optionImages[key];
      const u = typeof opt === 'string' ? opt : opt?.url;
      if (typeof u === 'string' && u.trim()) urls.push(u.trim());
    }
  }
  if (question.questionData && Array.isArray(question.questionData.attachments)) {
    for (const att of question.questionData.attachments) {
      const u = typeof att === 'string' ? att : att?.url;
      if (typeof u === 'string' && u.trim()) urls.push(u.trim());
    }
  }
  return urls;
}

/**
 * Signs all image URLs on a plain question object using the provided async signer(url) function.
 */
async function signQuestionMediaLinks(questionObj, signerFn) {
  if (!questionObj || typeof questionObj !== 'object' || typeof signerFn !== 'function') {
    return questionObj;
  }
  const plain = typeof questionObj.toJSON === 'function'
    ? questionObj.toJSON()
    : (typeof questionObj.toObject === 'function' ? questionObj.toObject() : questionObj);
  const out = { ...plain };

  const rawPrimary = out.imageUrl || out.image || out.questionImage || out.imgUrl;
  if (typeof rawPrimary === 'string' && rawPrimary.trim()) {
    try {
      const signed = await signerFn(rawPrimary.trim());
      out.imageUrl = signed;
      out.image = signed;
      out.questionImage = signed;
    } catch (_) { /* keep existing */ }
  }

  if (out.optionImages && typeof out.optionImages === 'object') {
    const signedOpts = { ...out.optionImages };
    await Promise.all(['A', 'B', 'C', 'D'].map(async (key) => {
      const entry = signedOpts[key];
      if (!entry) return;
      if (typeof entry === 'string' && entry.trim()) {
        try {
          signedOpts[key] = await signerFn(entry.trim());
        } catch (_) {}
      } else if (typeof entry === 'object' && typeof entry.url === 'string' && entry.url.trim()) {
        try {
          signedOpts[key] = { ...entry, url: await signerFn(entry.url.trim()) };
        } catch (_) {}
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

/**
 * Extracts structured display lines (clinical case, assertion/reason, statements, etc.) for PDF rendering.
 */
function formatStructuredPromptLines(q) {
  if (!q || typeof q !== 'object') return [];
  const qType = normalizeQuestionType(q.questionType) || 'standard_mcq';
  const data = (q.questionData && typeof q.questionData === 'object') ? q.questionData : {};
  const lines = [];

  if (qType === 'two_statement') {
    if (data.statement1) lines.push(`${data.statement1Label || 'Statement I'}: ${data.statement1}`);
    if (data.statement2) lines.push(`${data.statement2Label || 'Statement II'}: ${data.statement2}`);
  } else if (qType === 'assertion_reason') {
    if (data.assertion) lines.push(`${data.assertionLabel || 'Assertion (A)'}: ${data.assertion}`);
    if (data.reason) lines.push(`${data.reasonLabel || 'Reason (R)'}: ${data.reason}`);
  } else if (qType === 'multiple_statement' && Array.isArray(data.statements)) {
    for (const s of data.statements) {
      if (s && s.text) lines.push(`${s.label || '•'}. ${s.text}`);
    }
  } else if (SUB_STATEMENT_TYPES.has(qType)) {
    if (data.mainStatement) lines.push(`Statement: ${data.mainStatement}`);
    const kindHeading = data.subStatementKind === 'assumption'
      ? 'Assumptions'
      : (data.subStatementKind === 'conclusion' ? 'Conclusions' : 'Arguments');
    if (Array.isArray(data.subStatements) && data.subStatements.length > 0) {
      lines.push(`${kindHeading}:`);
      for (const s of data.subStatements) {
        if (s && s.text) lines.push(`   ${s.label || '•'}. ${s.text}`);
      }
    }
  } else if (qType === 'clinical_case') {
    if (data.caseDescription) lines.push(`Clinical Case: ${data.caseDescription}`);
    if (data.patientMeta && typeof data.patientMeta === 'object') {
      const metaText = Object.entries(data.patientMeta)
        .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
        .map(([k, v]) => `${k}: ${v}`)
        .join(' | ');
      if (metaText) lines.push(`Patient Info: ${metaText}`);
    } else if (typeof data.patientMeta === 'string' && data.patientMeta.trim()) {
      lines.push(`Patient Info: ${data.patientMeta.trim()}`);
    }
  }

  return lines;
}

/**
 * Merges a partial question update onto an existing question subdocument
 * while preserving untouched structured fields in questionData and giving
 * top-level alias updates priority over stale stored questionData.
 */
function mergeQuestionUpdate(existingObj, patchObj) {
  const existing = (existingObj && typeof existingObj === 'object') ? { ...existingObj } : {};
  const patch = (patchObj && typeof patchObj === 'object') ? { ...patchObj } : {};

  const existingType = normalizeQuestionType(existing.questionType ?? existing.type) || 'standard_mcq';
  const nextType = (patch.questionType !== undefined || patch.type !== undefined)
    ? normalizeQuestionType(patch.questionType ?? patch.type)
    : existingType;
  const sameType = Boolean(nextType && nextType === existingType);

  let mergedQuestionData = existing.questionData ?? null;
  if (Object.prototype.hasOwnProperty.call(patch, 'questionData')) {
    if (patch.questionData === null) {
      mergedQuestionData = null;
    } else if (patch.questionData && typeof patch.questionData === 'object' && !Array.isArray(patch.questionData)) {
      mergedQuestionData = (sameType && existing.questionData && typeof existing.questionData === 'object' && !Array.isArray(existing.questionData))
        ? { ...existing.questionData, ...patch.questionData }
        : { ...patch.questionData };
    } else {
      mergedQuestionData = patch.questionData;
    }
  } else if (!sameType) {
    mergedQuestionData = null;
  }

  if (
    mergedQuestionData &&
    typeof mergedQuestionData === 'object' &&
    !Array.isArray(mergedQuestionData) &&
    (Object.prototype.hasOwnProperty.call(patch, 'imageCaption') || Object.prototype.hasOwnProperty.call(patch, 'image_caption'))
  ) {
    const patchCaption = Object.prototype.hasOwnProperty.call(patch, 'imageCaption') ? patch.imageCaption : patch.image_caption;
    if (patchCaption === null || String(patchCaption).trim() === '') {
      mergedQuestionData = { ...mergedQuestionData };
      delete mergedQuestionData.imageCaption;
      delete mergedQuestionData.image_caption;
    }
  }

  const merged = {
    ...existing,
    ...patch,
    questionData: mergedQuestionData,
  };

  // Preserve sourceQuestionId unless explicitly overwritten by caller
  if (!Object.prototype.hasOwnProperty.call(patch, 'sourceQuestionId') && existing.sourceQuestionId !== undefined) {
    merged.sourceQuestionId = existing.sourceQuestionId;
  }
  if (!Object.prototype.hasOwnProperty.call(patch, 'optionLabels') && existing.optionLabels !== undefined) {
    merged.optionLabels = existing.optionLabels;
  }
  if (!Object.prototype.hasOwnProperty.call(patch, 'optionLabelStyle') && existing.optionLabelStyle !== undefined) {
    merged.optionLabelStyle = existing.optionLabelStyle;
  }

  const tracked = isExtractionTrackedQuestion(existing) || isExtractionTrackedQuestion(patch);
  if (tracked) {
    const substantiveEdited = Object.keys(patch).some(
      (k) => SUBSTANTIVE_QUESTION_FIELDS.has(k) && patch[k] !== undefined
    );
    const explicitlyApprovedInPatch = patch.approved === true && patch.needsReview !== true;

    // Editing substantive content of an extracted question MUST invalidate stale prior approval
    // unless this request explicitly sets approved: true (with needsReview !== true).
    if (substantiveEdited && !explicitlyApprovedInPatch) {
      merged.approved = false;
    } else if (!Object.prototype.hasOwnProperty.call(patch, 'approved')) {
      merged.approved = existing.approved === true && merged.needsReview !== true;
    }

    if (merged.needsReview === true) {
      merged.approved = false;
    }
  }

  return merged;
}

function stableNormalizeForCompare(val) {
  if (val === undefined || val === null) return null;
  if (Array.isArray(val)) return val.map(stableNormalizeForCompare);
  if (typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      const normalized = stableNormalizeForCompare(val[k]);
      if (normalized !== null) out[k] = normalized;
    }
    return out;
  }
  return typeof val === 'string' ? val.trim() : val;
}

function haveSubstantiveFieldsChanged(existing, incoming) {
  const norm = (q) => ({
    questionType: normalizeQuestionType(q?.questionType ?? q?.type) || 'standard_mcq',
    questionText: normalizeOptionalString(q?.questionText ?? q?.text ?? q?.question),
    options: {
      A: normalizeOptionalString(q?.options?.A),
      B: normalizeOptionalString(q?.options?.B),
      C: normalizeOptionalString(q?.options?.C),
      D: normalizeOptionalString(q?.options?.D),
    },
    correctOption: normalizeOptionalString(q?.correctOption ?? q?.correctAnswer)?.toUpperCase() || null,
    questionData: stableNormalizeForCompare(q?.questionData ?? null),
    tableData: stableNormalizeForCompare(q?.tableData ?? null),
    imageUrl: normalizeMediaUrlValue(q?.imageUrl ?? q?.image_url ?? q?.image ?? q?.questionImage ?? q?.imgUrl) || null,
    imageCaption: normalizeOptionalString(q?.imageCaption ?? q?.image_caption),
    optionImages: stableNormalizeForCompare(q?.optionImages ?? q?.option_images ?? q?.optionMedia ?? null),
    passage: normalizeOptionalString(q?.passage),
  });
  return JSON.stringify(norm(existing)) !== JSON.stringify(norm(incoming));
}

function isCleanAutoApprovableQuestion(q) {
  if (!q || typeof q !== 'object') return false;
  if (q.needsReview === true) return false;
  if (Array.isArray(q.reviewReasons) && q.reviewReasons.length > 0) return false;
  if (Array.isArray(q.uncertainFields) && q.uncertainFields.length > 0) return false;
  const opts = q.options && typeof q.options === 'object' ? q.options : null;
  if (!opts || !['A', 'B', 'C', 'D'].every((k) => typeof opts[k] === 'string' && opts[k].trim().length > 0)) {
    return false;
  }
  const ans = typeof q.correctOption === 'string' ? q.correctOption.trim().toUpperCase() : '';
  if (!['A', 'B', 'C', 'D'].includes(ans)) return false;
  const qType = normalizeQuestionType(q.questionType) || 'standard_mcq';
  if (qType === 'image_based') {
    const hasImg = Boolean(q.imageUrl && String(q.imageUrl).trim()) ||
      (Array.isArray(q.questionData?.attachments) && q.questionData.attachments.some((a) => Boolean(typeof a === 'string' ? a : a?.url)));
    if (!hasImg) return false;
  }
  return true;
}

function enforceCreateExtractionApproval(questions, reviewerId = null) {
  if (!Array.isArray(questions)) return questions;
  const now = new Date();
  const actor = reviewerId ? String(reviewerId) : 'system:auto-approved';
  return questions.map((q) => {
    if (!q || typeof q !== 'object' || !isExtractionTrackedQuestion(q)) return q;
    if (isCleanAutoApprovableQuestion(q)) {
      return {
        ...q,
        isExtracted: true,
        approved: true,
        needsReview: false,
        reviewReasons: [],
        uncertainFields: [],
        reviewedBy: actor,
        reviewedAt: now,
      };
    }
    return {
      ...q,
      isExtracted: true,
      approved: false,
      needsReview: true,
      reviewedBy: undefined,
      reviewedAt: undefined,
    };
  });
}

/**
 * Merges an incoming question array from an exam PUT request against persisted DB questions,
 * preventing removal of extraction tracking, stale approval reuse, or reordering approval theft.
 */
function mergeExamQuestionsWithExisting(existingQuestions, incomingQuestions) {
  if (!Array.isArray(incomingQuestions)) return { valid: true, questions: incomingQuestions };
  const existingList = Array.isArray(existingQuestions)
    ? existingQuestions.map((q) => (q && typeof q.toObject === 'function' ? q.toObject() : q)).filter(Boolean)
    : [];

  const hasTrackedExisting = existingList.some(isExtractionTrackedQuestion);
  const existingById = new Map();
  const existingBySourceId = new Map();
  const existingByNumber = new Map();
  const existingByText = new Map();

  for (const plain of existingList) {
    if (plain._id) existingById.set(String(plain._id), plain);
    if (plain.sourceQuestionId) {
      const k = String(plain.sourceQuestionId).trim();
      existingBySourceId.set(k, existingBySourceId.has(k) ? null : plain);
    }
    if (plain.questionNumber !== undefined && plain.questionNumber !== null) {
      const n = Number(plain.questionNumber);
      existingByNumber.set(n, existingByNumber.has(n) ? null : plain);
    }
    if (plain.questionText) {
      const t = String(plain.questionText).trim();
      existingByText.set(t, existingByText.has(t) ? null : plain);
    }
  }

  const matchedExistingIds = new Set();
  const mergedQuestions = [];

  for (let i = 0; i < incomingQuestions.length; i++) {
    const incoming = incomingQuestions[i];
    if (!incoming || typeof incoming !== 'object') {
      mergedQuestions.push(incoming);
      continue;
    }

    let existing = null;
    if (incoming._id && existingById.has(String(incoming._id))) {
      existing = existingById.get(String(incoming._id));
    } else if (!incoming._id && hasTrackedExisting) {
      if (incoming.sourceQuestionId && existingBySourceId.get(String(incoming.sourceQuestionId).trim())) {
        existing = existingBySourceId.get(String(incoming.sourceQuestionId).trim());
      } else if (incoming.questionNumber !== undefined && incoming.questionNumber !== null && existingByNumber.get(Number(incoming.questionNumber))) {
        existing = existingByNumber.get(Number(incoming.questionNumber));
      } else if (incoming.questionText && existingByText.get(String(incoming.questionText).trim())) {
        existing = existingByText.get(String(incoming.questionText).trim());
      }
    }

    if (!existing) {
      if (hasTrackedExisting) {
        return {
          valid: false,
          error: `Question ${i + 1}: cannot replace or add untracked questions over an exam with tracked extracted questions without preserving question _id.`,
        };
      }
      mergedQuestions.push(incoming);
      continue;
    }

    if (existing._id) {
      if (matchedExistingIds.has(String(existing._id))) {
        return {
          valid: false,
          error: `Question ${i + 1}: duplicate mapping to persisted question ${existing._id}.`,
        };
      }
      matchedExistingIds.add(String(existing._id));
    }

    const merged = { ...incoming };
    if (existing._id && !merged._id) merged._id = existing._id;
    if ((!merged.sourceQuestionId || String(merged.sourceQuestionId).trim() === '') && existing.sourceQuestionId) {
      merged.sourceQuestionId = existing.sourceQuestionId;
    }

    if (isExtractionTrackedQuestion(existing)) {
      merged.isExtracted = true;
      if (merged.needsReview === undefined && existing.needsReview !== undefined) {
        merged.needsReview = existing.needsReview;
      }
      if (merged.reviewReasons === undefined && Array.isArray(existing.reviewReasons)) {
        merged.reviewReasons = existing.reviewReasons;
      }
      if (merged.uncertainFields === undefined && Array.isArray(existing.uncertainFields)) {
        merged.uncertainFields = existing.uncertainFields;
      }
      if (merged.extractionConfidence === undefined && existing.extractionConfidence !== undefined) {
        merged.extractionConfidence = existing.extractionConfidence;
      }

      if (haveSubstantiveFieldsChanged(existing, merged)) {
        // Content changed -> invalidate any prior approval
        merged.approved = false;
        merged.reviewedBy = undefined;
        merged.reviewedAt = undefined;
      } else {
        // Unchanged content -> preserve persisted approval state; bulk PUT cannot self-approve
        merged.approved = existing.approved === true && merged.needsReview !== true;
        if (merged.approved && existing.reviewedBy) merged.reviewedBy = existing.reviewedBy;
        if (merged.approved && existing.reviewedAt) merged.reviewedAt = existing.reviewedAt;
      }
    }
    mergedQuestions.push(merged);
  }

  // Prevent dropping unapproved/needsReview extracted questions during bulk replacement
  for (const plain of existingList) {
    if (isExtractionTrackedQuestion(plain) && plain._id && !matchedExistingIds.has(String(plain._id))) {
      if (plain.needsReview === true || plain.approved !== true) {
        return {
          valid: false,
          error: 'Cannot remove unapproved or flagged extracted questions via bulk update.',
        };
      }
    }
  }

  return { valid: true, questions: mergedQuestions };
}

function computeQuestionContentHash(q) {
  const payload = {
    questionType: normalizeQuestionType(q?.questionType ?? q?.type) || 'standard_mcq',
    questionText: normalizeOptionalString(q?.questionText ?? q?.text ?? q?.question) || '',
    options: {
      A: normalizeOptionalString(q?.options?.A) || '',
      B: normalizeOptionalString(q?.options?.B) || '',
      C: normalizeOptionalString(q?.options?.C) || '',
      D: normalizeOptionalString(q?.options?.D) || '',
    },
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function isModelActiveForQueries(ModelClass, methodName) {
  if (!ModelClass) return false;
  if (mongoose.connection && mongoose.connection.readyState === 1) return true;
  if (methodName && ModelClass[methodName] && ModelClass[methodName] !== mongoose.Model[methodName]) return true;
  return false;
}

async function createExtractionProvenanceSession({ questions, user, fileName = '', ExtractionSession }) {
  const extractionSessionId = crypto.randomBytes(24).toString('hex');
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const items = [];
  const boundQuestions = (Array.isArray(questions) ? questions : []).map((q) => {
    const extractedQuestionId = crypto.randomUUID();
    items.push({
      extractedQuestionId,
      questionNumber: (q.questionNumber !== undefined && q.questionNumber !== null && Number.isFinite(Number(q.questionNumber)))
        ? Number(q.questionNumber)
        : null,
      sourceQuestionId: normalizeOptionalString(q.sourceQuestionId),
      contentHash: computeQuestionContentHash(q),
      needsReview: Boolean(q.needsReview),
      reviewReasons: Array.isArray(q.reviewReasons) ? [...q.reviewReasons] : [],
      uncertainFields: Array.isArray(q.uncertainFields) ? [...q.uncertainFields] : [],
      extractionConfidence: typeof q.extractionConfidence === 'number' ? q.extractionConfidence : null,
      invalidated: false,
    });
    return {
      ...q,
      isExtracted: true,
      approved: isCleanAutoApprovableQuestion(q),
      extractionSessionId,
      extractedQuestionId,
    };
  });

  if (isModelActiveForQueries(ExtractionSession, 'create')) {
    const createdBy = String(user?.id || user?._id || user?.email || user?.role || 'admin');
    await ExtractionSession.create({
      extractionSessionId,
      createdBy,
      fileName: String(fileName || ''),
      items,
      expiresAt,
    });
  }

  return { extractionSessionId, expiresAt, questions: boundQuestions };
}

async function verifyAndBindExtractionProvenance(questions, { extractionSessionId, ExtractionSession, examId = null }) {
  if (!Array.isArray(questions)) return { valid: true, questions };

  const sessionMap = new Map();
  const canQuerySessions = isModelActiveForQueries(ExtractionSession, 'findOne');

  const loadSession = async (sid) => {
    if (!sid) return null;
    if (sessionMap.has(sid)) return sessionMap.get(sid);
    if (!canQuerySessions) return null;
    const doc = await ExtractionSession.findOne({ extractionSessionId: sid });
    sessionMap.set(sid, doc || null);
    return doc || null;
  };

  // Preload active sessions if any question omits provenance so stripped extracted questions are caught by contentHash
  let activeSessions = null;
  const hasUnboundQuestion = questions.some((q) => q && typeof q === 'object' && !q.extractionSessionId && !extractionSessionId);
  if (hasUnboundQuestion && isModelActiveForQueries(ExtractionSession, 'find')) {
    activeSessions = await ExtractionSession.find({ expiresAt: { $gt: new Date() } });
  }

  const bound = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!q || typeof q !== 'object') {
      bound.push(q);
      continue;
    }

    const qSid = normalizeOptionalString(q.extractionSessionId) || normalizeOptionalString(extractionSessionId);
    const qEid = normalizeOptionalString(q.extractedQuestionId);

    if (qSid || qEid) {
      if (!qSid || !qEid) {
        return {
          valid: false,
          error: `Question ${i + 1}: both extractionSessionId and extractedQuestionId are required for extracted questions.`,
        };
      }
      if (canQuerySessions) {
        const session = await loadSession(qSid);
        if (!session) {
          return {
            valid: false,
            error: `Question ${i + 1}: unknown or invalid extractionSessionId.`,
          };
        }
        if (session.expiresAt && new Date(session.expiresAt) <= new Date()) {
          return {
            valid: false,
            error: `Question ${i + 1}: extraction session has expired.`,
          };
        }
        if (session.boundExamId && String(session.boundExamId) !== String(examId || '')) {
          return {
            valid: false,
            error: `Question ${i + 1}: extraction session is already bound to another exam.`,
          };
        }
        const matchedItem = Array.isArray(session.items)
          ? session.items.find((item) => item.extractedQuestionId === qEid)
          : null;
        if (!matchedItem || matchedItem.invalidated) {
          return {
            valid: false,
            error: `Question ${i + 1}: extractedQuestionId does not belong to this extraction session or was invalidated.`,
          };
        }
        // Bind server-recorded provenance & review state; ignore client-forged metadata
        bound.push({
          ...q,
          isExtracted: true,
          approved: false,
          extractionSessionId: qSid,
          extractedQuestionId: qEid,
          sourceQuestionId: matchedItem.sourceQuestionId ?? q.sourceQuestionId ?? null,
          needsReview: Boolean(matchedItem.needsReview),
          reviewReasons: Array.isArray(matchedItem.reviewReasons) ? [...matchedItem.reviewReasons] : [],
          uncertainFields: Array.isArray(matchedItem.uncertainFields) ? [...matchedItem.uncertainFields] : [],
          extractionConfidence: matchedItem.extractionConfidence ?? null,
          reviewedBy: undefined,
          reviewedAt: undefined,
        });
        continue;
      }
    }

    // Check if an extracted question had its provenance stripped (match by contentHash or sourceQuestionId against active sessions)
    if (Array.isArray(activeSessions) && activeSessions.length > 0) {
      const hash = computeQuestionContentHash(q);
      const qSourceId = normalizeOptionalString(q.sourceQuestionId);
      let matchedSession = null;
      let matchedItem = null;
      for (const s of activeSessions) {
        if (s.boundExamId && String(s.boundExamId) !== String(examId || '')) continue;
        const found = Array.isArray(s.items)
          ? s.items.find((item) => !item.invalidated && (
              item.contentHash === hash ||
              (qSourceId && item.sourceQuestionId && String(item.sourceQuestionId) === qSourceId)
            ))
          : null;
        if (found) {
          matchedSession = s;
          matchedItem = found;
          break;
        }
      }
      if (matchedSession && matchedItem) {
        bound.push({
          ...q,
          isExtracted: true,
          approved: false,
          extractionSessionId: matchedSession.extractionSessionId,
          extractedQuestionId: matchedItem.extractedQuestionId,
          sourceQuestionId: matchedItem.sourceQuestionId ?? q.sourceQuestionId ?? null,
          needsReview: Boolean(matchedItem.needsReview),
          reviewReasons: Array.isArray(matchedItem.reviewReasons) ? [...matchedItem.reviewReasons] : [],
          uncertainFields: Array.isArray(matchedItem.uncertainFields) ? [...matchedItem.uncertainFields] : [],
          extractionConfidence: matchedItem.extractionConfidence ?? null,
          reviewedBy: undefined,
          reviewedAt: undefined,
        });
        continue;
      }
    }

    // Reject questions that carry extraction-workflow evidence without valid provenance
    const hasExtractionEvidence = q.isExtracted === true ||
      (q.extractionConfidence !== undefined && q.extractionConfidence !== null) ||
      (Array.isArray(q.reviewReasons) && q.reviewReasons.length > 0) ||
      (Array.isArray(q.uncertainFields) && q.uncertainFields.length > 0) ||
      q.needsReview !== undefined ||
      q.approved !== undefined ||
      Boolean(q.reviewedBy) ||
      Boolean(q.reviewedAt);
    if (hasExtractionEvidence) {
      return {
        valid: false,
        error: `Question ${i + 1}: extraction provenance (extractionSessionId and extractedQuestionId) is required for extracted questions.`,
      };
    }

    bound.push(q);
  }

  return { valid: true, questions: bound };
}

async function bindExtractionSessionsToExam(questions, { ExtractionSession, examId }) {
  if (!examId || !Array.isArray(questions) || questions.length === 0) {
    return { valid: true };
  }
  if (!isModelActiveForQueries(ExtractionSession, 'updateOne')) {
    return { valid: true };
  }
  const sessionIds = [...new Set(
    questions
      .map((q) => normalizeOptionalString(q && q.extractionSessionId))
      .filter(Boolean)
  )];
  for (const sid of sessionIds) {
    const res = await ExtractionSession.updateOne(
      {
        extractionSessionId: sid,
        $or: [{ boundExamId: null }, { boundExamId: String(examId) }],
      },
      { $set: { boundExamId: String(examId) } }
    );
    if (res && res.matchedCount === 0) {
      return {
        valid: false,
        error: 'Extraction session is already bound to another exam.',
      };
    }
  }
  return { valid: true };
}

function applyValidatedQuestionToSubDoc(qSubDoc, validatedQuestion) {
  qSubDoc.questionType = validatedQuestion.questionType;
  qSubDoc.questionText = validatedQuestion.questionText;
  qSubDoc.options = validatedQuestion.options;
  qSubDoc.correctOption = validatedQuestion.correctOption;
  qSubDoc.passage = validatedQuestion.passage;
  qSubDoc.imageUrl = validatedQuestion.imageUrl;
  qSubDoc.imageCaption = validatedQuestion.imageCaption;
  qSubDoc.optionImages = validatedQuestion.optionImages;
  qSubDoc.questionData = validatedQuestion.questionData;
  qSubDoc.tableData = validatedQuestion.tableData;
  qSubDoc.explanation = validatedQuestion.explanation;
  qSubDoc.subject = validatedQuestion.subject;
  qSubDoc.chapter = validatedQuestion.chapter;
  qSubDoc.topic = validatedQuestion.topic;
  qSubDoc.questionNumber = validatedQuestion.questionNumber;
  qSubDoc.sourceQuestionId = validatedQuestion.sourceQuestionId ?? null;
  qSubDoc.optionLabels = validatedQuestion.optionLabels ?? null;
  qSubDoc.optionLabelStyle = validatedQuestion.optionLabelStyle ?? null;
  if (isExtractionTrackedQuestion(validatedQuestion)) {
    qSubDoc.isExtracted = validatedQuestion.isExtracted;
    qSubDoc.extractionSessionId = validatedQuestion.extractionSessionId;
    qSubDoc.extractedQuestionId = validatedQuestion.extractedQuestionId;
    qSubDoc.approved = validatedQuestion.approved;
    qSubDoc.needsReview = validatedQuestion.needsReview;
    qSubDoc.reviewReasons = validatedQuestion.reviewReasons;
    qSubDoc.uncertainFields = validatedQuestion.uncertainFields;
    qSubDoc.extractionConfidence = validatedQuestion.extractionConfidence;
    qSubDoc.reviewedBy = validatedQuestion.reviewedBy;
    qSubDoc.reviewedAt = validatedQuestion.reviewedAt;
  }
}

module.exports = {
  QUESTION_TYPES,
  DEFAULT_PROMPTS,
  normalizeQuestionType,
  normalizeMediaUrlValue,
  validateAndNormalizeMediaUrl,
  resolveQuestionNumber,
  isExtractionTrackedQuestion,
  isQuestionPublishReady,
  validateExamPublishReadiness,
  haveSubstantiveFieldsChanged,
  enforceCreateExtractionApproval,
  computeQuestionContentHash,
  createExtractionProvenanceSession,
  verifyAndBindExtractionProvenance,
  bindExtractionSessionsToExam,
  mergeQuestionUpdate,
  mergeExamQuestionsWithExisting,
  applyValidatedQuestionToSubDoc,
  validateAndSanitizeQuestion,
  formatMatchPairOption,
  formatOptionSequence,
  normalizeOptionsSequences,
  getQuestionImageUrls,
  signQuestionMediaLinks,
  formatStructuredPromptLines,
};
