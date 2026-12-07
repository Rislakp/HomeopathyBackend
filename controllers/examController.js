const mongoose = require('mongoose');
const crypto = require('node:crypto');
const { resolveProfileImageUrl, normalizeS3Reference } = require('../utils/s3MediaSigner');
const { logAdminEvent } = require('../services/activityLogService');
const { signQuestion, signExamQuestions } = require('../utils/signQuestionImages');
const { signImageForViewer } = require('../utils/mediaImageProxy');
const {
  validateAndSanitizeQuestion,
  signQuestionMediaLinks,
  mergeQuestionUpdate,
  mergeExamQuestionsWithExisting,
  applyValidatedQuestionToSubDoc,
  validateExamPublishReadiness,
  isQuestionPublishReady,
  isExtractionTrackedQuestion,
  enforceCreateExtractionApproval,
  createExtractionProvenanceSession,
  verifyAndBindExtractionProvenance,
  bindExtractionSessionsToExam,
} = require('../utils/examQuestionFormats');
const ExtractionSession = require('../models/ExtractionSession');
const ExtractionJob = require('../models/ExtractionJob');
const ExtractionLock = require('../models/ExtractionLock');
const {
  acquireClusterExtractionLock,
  releaseClusterExtractionLock,
  startLockHeartbeat,
} = require('../utils/extractionLock');
const pdfParse = require('pdf-parse');
const Tesseract = require('tesseract.js');
const xlsx = require('xlsx');
const sharp = require('sharp');
const { GoogleGenAI } = require('@google/genai');
const Exam = require('../models/Exam');
const { verifyStudentCourseAccessAny } = require('../utils/courseAccessHelper');
const {
  getStudentCandidateIds,
  getStudentExamAttemptMap,
  computeExamAttemptMetrics
} = require('../utils/examAttemptHelper');
const { parsePaginationParams, buildPaginationResponse } = require('../utils/pagination');
const { sanitizeQuestionForStudent } = require('../src/student/normalExamRules');
const {
  normalizeExamCourseIds,
  getExamAssignedCourseIds,
  expandLegacyCourseFiltersForExamArrays,
} = require('../utils/examCourseAssignment');
try { require('../models/Course'); } catch (e) { }

/**
 * Helper to resolve courseName and moduleName for an exam object (populated or plain).
 * Used for single-exam endpoints where batch resolution is not practical.
 */
async function resolveCourseAndModuleNames(exam) {
  if (!exam) return { courseName: null, moduleName: null };
  let courseName = exam.courseName || null;
  let moduleName = exam.moduleName || null;

  if (exam.courseId) {
    if (typeof exam.courseId === 'object' && !(exam.courseId instanceof mongoose.Types.ObjectId) && (exam.courseId.courseTitle || exam.courseId.title || exam.courseId.name)) {
      if (!courseName) {
        courseName = exam.courseId.courseTitle || exam.courseId.title || exam.courseId.name || null;
      }
      if (!moduleName && exam.moduleId && Array.isArray(exam.courseId.modules)) {
        const modObj = exam.courseId.modules.find(
          (m) => m && ((m._id && m._id.toString() === exam.moduleId.toString()) || m.moduleName === exam.moduleId)
        );
        if (modObj) {
          moduleName = modObj.moduleName || null;
        }
      }
    } else {
      const rawCourseId = exam.courseId ? exam.courseId.toString().trim() : '';
      const courseIdStr = (rawCourseId && rawCourseId !== 'null' && rawCourseId !== 'undefined') ? rawCourseId : null;
      if (courseIdStr && (!courseName || !moduleName)) {
        try {
          const isObjId = mongoose.Types.ObjectId.isValid(courseIdStr);
          const CourseModel = mongoose.models.Course || require('../models/Course');
          const foundCourse = await CourseModel.findOne({
            $or: [
              ...(isObjId ? [{ _id: new mongoose.Types.ObjectId(courseIdStr) }] : []),
              { courseId: courseIdStr },
              { _id: courseIdStr }
            ]
          }).lean();

          if (foundCourse) {
            if (!courseName) courseName = foundCourse.courseTitle || foundCourse.title || foundCourse.name || null;
            if (!moduleName && exam.moduleId && Array.isArray(foundCourse.modules)) {
              const modObj = foundCourse.modules.find(
                (m) => m && ((m._id && m._id.toString() === exam.moduleId.toString()) || m.moduleName === exam.moduleId)
              );
              if (modObj) {
                moduleName = modObj.moduleName || null;
              }
            }
          }
        } catch (err) {
          // Optional lookup error handled gracefully
        }
      }
    }
  }

  return { courseName, moduleName };
}

/**
 * Batch-resolve courseName and moduleName for a list of exams in ONE query.
 * Eliminates the N+1 per-exam resolveCourseAndModuleNames pattern for listing endpoints.
 * @param {Array} exams - lean exam documents
 * @returns {Map<string, { courseName: string|null, moduleName: string|null }>} courseMap keyed by courseId string
 */
async function batchResolveCourseNames(exams) {
  const courseIdsToFetch = new Set();
  for (const exam of exams) {
    if (exam.courseId && !exam.courseName) {
      const raw = (typeof exam.courseId === 'object' && exam.courseId._id) ? exam.courseId._id.toString() : exam.courseId.toString();
      if (raw && raw !== 'null' && raw !== 'undefined') courseIdsToFetch.add(raw.trim());
    }
  }

  const courseMap = new Map();
  if (courseIdsToFetch.size === 0) return courseMap;

  try {
    const CourseModel = mongoose.models.Course || require('../models/Course');
    const ids = [...courseIdsToFetch];
    const objIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
    const foundCourses = await CourseModel.find({
      $or: [
        ...(objIds.length > 0 ? [{ _id: { $in: objIds } }] : []),
        { courseId: { $in: ids } }
      ]
    }).select('courseId courseTitle title name modules').lean();

    for (const fc of foundCourses) {
      if (fc._id) courseMap.set(fc._id.toString(), fc);
      if (fc.courseId) courseMap.set(fc.courseId, fc);
    }
  } catch (err) {
    // Batch course lookup failed gracefully
  }

  return courseMap;
}

/**
 * Local regex-based fallback parser.
 * Used when GEMINI_API_KEY is not available. Handles common MCQ formats from OCR text.
 * Includes safe fallback: if OCR text is corrupted/gibberish, returns a clean placeholder
 * instead of broken characters or crashing the UI.
 */
function parseRawTextLocal(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const mcqs = [];

  // Clean up OCR artifacts
  const cleanedText = rawText
    .replace(/[\u2014\u2013\u2012_]{2,}/g, ' ')  // Remove dashed/underscored lines
    .replace(/\r\n/g, '\n')
    .replace(/[^\x20-\x7E\n]/g, '')              // Keep printable ASCII + newlines
    .replace(/[ \t]+/g, ' ')                      // Collapse multiple spaces/tabs
    .trim();

  // Safety check: if cleaned text is too short or looks like gibberish, return a single
  // placeholder MCQ so the frontend gets something reviewable instead of garbage.
  const meaningfulWords = cleanedText.split(/\s+/).filter(w => w.length > 2);
  if (!cleanedText || meaningfulWords.length < 5) {
    console.warn('[OCR Fallback] OCR text too short or corrupted. Returning placeholder.');
    return [{
      questionText: 'Extracted from Image (Please review - OCR could not read this clearly)',
      options: { A: '', B: '', C: '', D: '' },
      correctOption: 'A'
    }];
  }

  // Split by question start (e.g. "1.", "Q1:", "1)")
  const blocks = cleanedText.split(/\n(?=(?:Q|q)?\d+[\.\):])/);

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;

    let questionText = '';
    const options = { A: '', B: '', C: '', D: '' };
    let correctOption = 'A';
    let isFirstLine = true;

    for (const line of lines) {
      if (isFirstLine) {
        const qMatch = line.match(/^(?:Q|q)?\d+[\.\):]?\s*(.*)/);
        questionText = (qMatch ? qMatch[1].trim() : line.trim()) || '';
        isFirstLine = false;
        continue;
      }

      // Options: A), A., (A), a)
      const optMatch = line.match(/^\(?([A-Da-d])[\.\)]\s+(.*)/);
      if (optMatch) {
        options[optMatch[1].toUpperCase()] = optMatch[2].trim();
        continue;
      }

      // Answers: "Answer:", "Ans:", "Correct:"
      const ansMatch = line.match(/(?:Ans(?:wer)?|Correct)\s*[:=\-]?\s*([A-D])/i);
      if (ansMatch) {
        correctOption = ansMatch[1].toUpperCase();
      }
    }

    if (questionText) {
      mcqs.push({ questionText, options, correctOption });
    }
  }

  // If regex parsing found nothing usable, return a safe placeholder
  if (mcqs.length === 0) {
    console.warn('[OCR Fallback] Regex could not parse any MCQs. Returning raw text as placeholder.');
    return [{
      questionText: 'Extracted from Image (Please review - OCR could not read this clearly)',
      options: { A: '', B: '', C: '', D: '' },
      correctOption: 'A'
    }];
  }

  return mcqs;
}

/**
 * Primary MCQ parser. Uses Gemini LLM if GEMINI_API_KEY is available,
 * otherwise falls back to local regex-based parsing.
 */
async function parseRawTextToMCQs(rawText) {
  if (!rawText || typeof rawText !== 'string' || !rawText.trim()) return [];

  // Fallback to local regex parser if no API key is configured
  if (!process.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY === 'your_gemini_api_key_here') {
    console.log("[OCR] GEMINI_API_KEY not set. Using local regex parser.");
    return parseRawTextLocal(rawText);
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const prompt = `You are an expert data extraction assistant. Extract multiple choice questions from the following OCR text.
The text might be garbled, have typos, or lack formatting. Reconstruct the text into clear questions and options.

Output exactly a JSON array of objects. Each object must follow this exact schema:
[
  {
    "questionText": "Exact question string from image",
    "options": {
      "A": "Option A text",
      "B": "Option B text",
      "C": "Option C text",
      "D": "Option D text"
    },
    "correctOption": "A" // The single capital letter of the correct answer (A, B, C, or D). Default to 'A' if unknown.
  }
]

Do not include any other text or markdown block backticks outside the JSON array.

OCR TEXT:
${rawText}`;

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      }
    });

    const parsedData = JSON.parse(response.text);
    return Array.isArray(parsedData) ? parsedData : [];
  } catch (error) {
    console.error("[LLM Parsing Error] Falling back to local parser.", error.message);
    return parseRawTextLocal(rawText);
  }
}

/**
 * Helper to validate an array of question objects.
 */
function validateAndSanitizeQuestions(questions) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return { valid: false, error: 'questions field must be a non-empty array.' };
  }

  const sanitizedQuestions = [];
  for (let i = 0; i < questions.length; i++) {
    const res = validateAndSanitizeQuestion(questions[i], i);
    if (!res.valid) {
      return { valid: false, error: res.error };
    }
    sanitizedQuestions.push(res.question);
  }

  return { valid: true, questions: sanitizedQuestions };
}

// Concurrency control for expensive extractMCQs operations (token-owned lock with stale recovery)
const MAX_EXTRACTION_LOCK_MS = Number(process.env.MAX_EXTRACTION_LOCK_MS) || 3 * 60 * 1000;
let activeExtractionLock = null; // { holderId, ownerId, startedAt }
const recentExtractions = new Map(); // key -> timestamp

function acquireExtractionLock(ownerId, maxLockMs = MAX_EXTRACTION_LOCK_MS) {
  const now = Date.now();
  if (activeExtractionLock) {
    const ageMs = now - activeExtractionLock.startedAt;
    if (ageMs < maxLockMs) {
      const remainingSec = Math.max(5, Math.ceil((maxLockMs - ageMs) / 1000));
      return { acquired: false, retryAfterSeconds: Math.min(30, remainingSec), holderId: null };
    }
    console.warn(`[extractMCQs] Recovering stale extraction lock held by ${activeExtractionLock.holderId} (age=${ageMs}ms)`);
  }
  const holderId = crypto.randomUUID();
  activeExtractionLock = { holderId, ownerId: String(ownerId || ''), startedAt: now };
  return { acquired: true, holderId, retryAfterSeconds: 0 };
}

function releaseExtractionLock(holderId) {
  if (!holderId || !activeExtractionLock) return false;
  if (activeExtractionLock.holderId !== holderId) return false;
  const durationMs = Date.now() - activeExtractionLock.startedAt;
  console.log(`[extractMCQs] Releasing extraction lock ${holderId} (duration=${durationMs}ms)`);
  activeExtractionLock = null;
  return true;
}

function getExtractionLockState() {
  return activeExtractionLock ? { ...activeExtractionLock } : null;
}

/**
 * POST /api/exams/extract-mcqs
 * Extracts MCQs from uploaded PDF file buffer.
 */
async function extractMCQs(req, res) {
  const file = req.file || (req.files && req.files[0]);
  if (!file) {
    return res.status(400).json({ success: false, message: "No file uploaded." });
  }

  const requesterId = String(req.user?._id || req.user?.id || req.ip || '');

  // 1. Acquire cluster-wide MongoDB atomic lease
  const lockRes = await acquireClusterExtractionLock({
    ownerId: requesterId,
    ExtractionLock,
  });
  if (!lockRes.acquired) {
    if (typeof res.set === 'function') {
      res.set('Retry-After', String(lockRes.retryAfterSeconds || 10));
    }
    return res.status(lockRes.statusCode || 429).json({
      success: false,
      message: lockRes.error || "An MCQ extraction is already processing. Please wait a few seconds and try again.",
      retryAfterSeconds: lockRes.retryAfterSeconds || 10,
    });
  }
  const lockHolderId = lockRes.holderId;
  const heartbeat = startLockHeartbeat({ holderId: lockHolderId, ExtractionLock });

  // 2. Guard against rapid duplicate submissions (within 10s window)
  const extractionKey = `${requesterId}_${file.size}_${file.originalname}`;
  const now = Date.now();
  const lastRun = recentExtractions.get(extractionKey);
  if (lastRun && (now - lastRun) < 10000) {
    heartbeat.stop();
    await releaseClusterExtractionLock({ holderId: lockHolderId, ExtractionLock });
    if (typeof res.set === 'function') {
      res.set('Retry-After', '10');
    }
    return res.status(429).json({
      success: false,
      message: "Duplicate extraction detected. Please wait a moment before re-uploading the same file.",
      retryAfterSeconds: 10,
    });
  }
  recentExtractions.set(extractionKey, now);
  // Clean up old extraction keys
  if (recentExtractions.size > 50) {
    for (const [k, v] of recentExtractions) {
      if (now - v > 60000) recentExtractions.delete(k);
    }
  }

  let handedOffToAsync = false;
  const startTime = Date.now();
  console.log(`[extractMCQs] Started lock=${lockHolderId} file=${file.originalname} size=${file.size} user=${requesterId}`);
  try {
    const { extractQuestionsFromPaper } = require('../utils/questionPaperExtractor');
    const fileName = (file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase().split(';')[0].trim();
    const isPlainTextMime = mime === 'text/plain';
    if (!fileName.match(/\.(pdf|docx|png|jpg|jpeg|webp|csv|xlsx|xls|txt)$/i) && !isPlainTextMime) {
      return res.status(400).json({ success: false, message: "Unsupported file extension." });
    }

    const effectiveFile = (!fileName.match(/\.[a-z0-9]+$/i) && isPlainTextMime)
      ? { ...file, originalname: `${file.originalname || 'upload'}.txt` }
      : file;

    const useAi = req.body?.useAi !== 'false' && req.query?.useAi !== 'false';
    const forceAsync = req.query?.async === 'true' || req.body?.async === 'true';
    const ASYNC_EXTRACTION_THRESHOLD_BYTES = 2 * 1024 * 1024;
    const shouldRunAsync = forceAsync || (Number(file.size || file.buffer?.length || 0) > ASYNC_EXTRACTION_THRESHOLD_BYTES);

    const runExtractionAndProvenance = async (onProgress = null) => {
      const result = await extractQuestionsFromPaper(effectiveFile, { useAi, onProgress });
      const validExtracted = (result.questions || []).filter((q) => {
        if (!q || typeof q !== 'object') return false;
        const text = (q.questionText || '').trim();
        const opts = q.options && typeof q.options === 'object' ? Object.values(q.options) : [];
        const nonEmptyOpts = opts.filter((v) => typeof v === 'string' && v.trim().length > 0);
        return text.length > 0 || q.questionData != null || nonEmptyOpts.length > 0;
      });
      const hasAnyUsableQuestion = validExtracted.some((q) => {
        const text = (q?.questionText || '').trim();
        const opts = q?.options && typeof q.options === 'object' ? Object.values(q.options) : [];
        const nonEmptyOpts = opts.filter((v) => typeof v === 'string' && v.trim().length > 0);
        return text.length > 0 && nonEmptyOpts.length >= 2;
      });
      if (validExtracted.length === 0 || !hasAnyUsableQuestion) {
        const err = new Error('No valid MCQs could be extracted from the uploaded file. Please ensure the file contains readable questions and options.');
        err.statusCode = 422;
        err.extractionSummary = result.extractionSummary;
        err.warnings = result.warnings;
        throw err;
      }
      if (heartbeat.isLeaseLost()) {
        const err = new Error('Extraction aborted because the cluster lock lease was lost.');
        err.statusCode = 409;
        throw err;
      }
      if (typeof onProgress === 'function') {
        onProgress({ stage: 'validating', percent: 92, message: 'Validating questions and creating session...' });
      }
      const provenance = await createExtractionProvenanceSession({
        questions: validExtracted,
        user: req.user,
        fileName: effectiveFile.originalname,
        ExtractionSession,
      });
      const syncedSummary = {
        ...(result.extractionSummary || {}),
        totalExtracted: provenance.questions.length,
        needsReviewCount: provenance.questions.filter((q) => q?.needsReview === true).length,
      };
      return { provenance, result: { ...result, extractionSummary: syncedSummary } };
    };

    if (shouldRunAsync && ExtractionJob && typeof ExtractionJob.create === 'function') {
      const jobId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      await ExtractionJob.create({
        jobId,
        createdBy: String(req.user?._id || req.user?.id || ''),
        fileName: effectiveFile.originalname || '',
        fileSize: Number(file.size || file.buffer?.length || 0),
        mimeType: mime || '',
        status: 'queued',
        progress: { stage: 'queued', percent: 5, message: 'Queued for background extraction' },
        expiresAt,
      });

      handedOffToAsync = true;
      setImmediate(async () => {
        let lastPercent = 5;
        let lastStage = 'queued';
        let lastWriteAt = 0;
        const reportJobProgress = ({ stage, percent, message }) => {
          const safePct = Math.max(lastPercent, Math.min(99, Number(percent) || lastPercent));
          const nowTs = Date.now();
          if (stage === lastStage && (safePct - lastPercent) < 5 && (nowTs - lastWriteAt) < 800) {
            return;
          }
          lastPercent = safePct;
          lastStage = stage;
          lastWriteAt = nowTs;
          void ExtractionJob.updateOne(
            { jobId },
            { $set: { status: 'processing', progress: { stage, percent: safePct, message } } }
          ).catch(() => { });
        };

        try {
          await ExtractionJob.updateOne(
            { jobId },
            { $set: { status: 'processing', progress: { stage: 'pdf_parsing', percent: 10, message: 'Reading document...' } } }
          ).catch(() => { });
          lastPercent = 10;
          lastStage = 'pdf_parsing';
          lastWriteAt = Date.now();
          const { provenance, result } = await runExtractionAndProvenance(reportJobProgress);
          await ExtractionJob.updateOne(
            { jobId },
            {
              $set: {
                status: 'completed',
                progress: { stage: 'completed', percent: 100, message: `Successfully extracted ${provenance.questions.length} MCQs.` },
                extractionSessionId: provenance.extractionSessionId,
                questions: provenance.questions,
                extractionSummary: result.extractionSummary,
                warnings: result.warnings || [],
                error: null,
              },
            }
          );
        } catch (err) {
          console.error(`Async Extraction Job Error (${jobId}):`, err);
          await ExtractionJob.updateOne(
            { jobId },
            {
              $set: {
                status: 'failed',
                progress: { stage: 'failed', percent: 100, message: err.message || 'Extraction failed.' },
                error: err.message || 'Failed to extract questions from file.',
                extractionSummary: err.extractionSummary || null,
                warnings: err.warnings || [],
              },
            }
          ).catch(() => { });
        } finally {
          heartbeat.stop();
          await releaseClusterExtractionLock({ holderId: lockHolderId, ExtractionLock });
        }
      });

      if (handedOffToAsync) {
        return res.status(202).json({
          success: true,
          async: true,
          jobId,
          status: 'queued',
          message: 'Document queued for background extraction.',
        });
      }
    }

    const { provenance, result } = await runExtractionAndProvenance();

    return res.status(200).json({
      success: true,
      message: `Successfully extracted ${provenance.questions.length} MCQs.`,
      extractionSessionId: provenance.extractionSessionId,
      questions: provenance.questions,
      extractionSummary: result.extractionSummary,
      warnings: result.warnings,
    });
  } catch (error) {
    if (error.statusCode === 422) {
      return res.status(422).json({
        success: false,
        message: error.message,
        extractionSummary: error.extractionSummary,
        warnings: error.warnings,
      });
    }
    console.error("Extraction Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to extract questions from file.",
      error: error.message
    });
  } finally {
    if (!handedOffToAsync) {
      heartbeat.stop();
      await releaseClusterExtractionLock({ holderId: lockHolderId, ExtractionLock });
    }
  }
}

async function getExtractionJobStatus(req, res) {
  try {
    const jobId = String(req.params?.jobId || '').trim();
    if (!jobId) {
      return res.status(400).json({ success: false, message: 'jobId is required.' });
    }
    const job = await ExtractionJob.findOne({ jobId }).lean();
    if (!job || (job.expiresAt && new Date(job.expiresAt) <= new Date())) {
      return res.status(404).json({ success: false, message: 'Extraction job not found or expired.' });
    }
    const requesterId = String(req.user?._id || req.user?.id || '');
    if (!requesterId || String(job.createdBy) !== requesterId) {
      return res.status(403).json({ success: false, message: 'Access denied to this extraction job.' });
    }
    return res.status(200).json({
      success: true,
      jobId: job.jobId,
      status: job.status,
      progress: job.progress,
      extractionSessionId: job.extractionSessionId || null,
      questions: job.questions || [],
      extractionSummary: job.extractionSummary || null,
      warnings: job.warnings || [],
      error: job.error || null,
    });
  } catch (error) {
    console.error('Error fetching extraction job status:', error);
    return res.status(500).json({ success: false, message: 'Failed to retrieve extraction job status.' });
  }
}

/**
 * Helper to normalize testType strings into canonical enum values ('grand_mock' | 'course_test').
 * Automatically handles variations gracefully (e.g. "Course Test", "course-test", "course_test" -> "course_test").
 * Defaults to "grand_mock" if missing or unrecognized.
 */
function normalizeTestType(input) {
  if (!input || typeof input !== 'string') return 'grand_mock';
  const clean = input.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (clean === 'course_test' || clean === 'course' || clean.includes('course')) {
    return 'course_test';
  }
  if (clean === 'grand_mock' || clean === 'mock' || clean.includes('grand') || clean.includes('mock')) {
    return 'grand_mock';
  }
  return 'grand_mock';
}

function normalizeExamStatus(input, defaultStatus = 'Published') {
  if (input === undefined || input === null || String(input).trim() === '') return defaultStatus;
  const normalized = String(input).trim().toLowerCase();
  if (normalized === 'draft') return 'Draft';
  if (normalized === 'published') return 'Published';
  return null;
}

/** Resolve and validate a Course Test module against its selected course(s). */
async function resolveCourseTestModule(courseId, courseIds, moduleId) {
  if (!moduleId) return { valid: true, course: null, module: null };

  const selectedIds = Array.isArray(courseIds) && courseIds.length
    ? courseIds
    : (courseId ? [courseId] : []);
  const uniqueIds = [...new Set(selectedIds.map((value) => String(value || '').trim()).filter(Boolean))];
  if (!uniqueIds.length) return { valid: false, message: 'A course must be selected when a module is selected.' };

  const CourseModel = mongoose.models.Course || require('../models/Course');
  const selectedCourses = await Promise.all(uniqueIds.map((id) => {
    const isObjectId = mongoose.Types.ObjectId.isValid(id);
    return CourseModel.findOne({
      $or: [
        ...(isObjectId ? [{ _id: id }] : []),
        { courseId: id },
      ],
    });
  }));
  const missing = uniqueIds.filter((_, index) => !selectedCourses[index]);
  if (missing.length) {
    return { valid: false, message: `Course not found for selected course ID(s): ${missing.join(', ')}.` };
  }

  const normalizedModuleId = String(moduleId).trim();
  for (const course of selectedCourses) {
    const module = (course.modules || []).find((item) =>
      String(item._id) === normalizedModuleId || item.moduleName === normalizedModuleId
    );
    if (module) return { valid: true, course, module };
  }
  return { valid: false, message: 'The selected module does not belong to any of the selected courses.' };
}

/** Validate every selected module against the complete selected course set. */
async function resolveCourseTestModules(courseId, courseIds, moduleIds) {
  const ids = [...new Set((Array.isArray(moduleIds) ? moduleIds : [])
    .map((value) => String(value || '').trim()).filter(Boolean))];
  if (!ids.length) return { valid: true, modules: [] };
  const selectedIds = Array.isArray(courseIds) && courseIds.length
    ? courseIds
    : (courseId ? [courseId] : []);
  const uniqueCourseIds = [...new Set(selectedIds.map((value) => String(value || '').trim()).filter(Boolean))];
  if (!uniqueCourseIds.length) return { valid: false, message: 'A course must be selected when a module is selected.' };
  const CourseModel = mongoose.models.Course || require('../models/Course');
  const courses = await Promise.all(uniqueCourseIds.map((id) => {
    const isObjectId = mongoose.Types.ObjectId.isValid(id);
    return CourseModel.findOne({ $or: [...(isObjectId ? [{ _id: id }] : []), { courseId: id }] });
  }));
  if (courses.some((course) => !course)) {
    return { valid: false, message: 'One or more selected courses could not be found.' };
  }
  const modules = [];
  for (const id of ids) {
    let found = null;
    for (const course of courses) {
      found = (course.modules || []).find((item) => String(item._id) === id || item.moduleName === id);
      if (found) break;
    }
    if (!found) return { valid: false, message: `Selected module ${id} does not belong to any selected course.` };
    modules.push(found);
  }
  return { valid: true, modules, courses };
}

function isPublishedForStudents(exam) {
  // Exams created before the status field was introduced retain the historical
  // published behavior instead of disappearing from student access.
  return normalizeExamStatus(exam?.status) === 'Published';
}

function applyStudentPublishedFilter(filter) {
  const publishedFilter = {
    $or: [
      { status: 'Published' },
      { status: 'published' },
      { status: { $exists: false } },
      { status: null },
      { status: '' },
    ],
  };
  filter.$and = [...(filter.$and || []), publishedFilter];
}

/**
 * POST /api/exams/grand-mock
 * Saves the final, verified exam to database.
 */
async function createGrandMockExam(req, res) {
  try {
    const {
      title,
      testType,
      courseId,
      courseIds,
      moduleId,
      moduleIds,
      courseName,
      moduleName,
      marksPerQuestion,
      negativeMark,
      negativeMarks,
      negativeMarkPenalty,
      durationMinutes,
      totalQuestions,
      questions,
      status,
    } = req.body;

    const sanitizedCourseId = (courseId !== undefined && courseId !== null && String(courseId).trim() !== '')
      ? String(courseId).trim()
      : null;
    if (courseIds !== undefined && !Array.isArray(courseIds)) {
      return res.status(400).json({ success: false, message: 'courseIds must be an array of course identifiers.' });
    }
    const sanitizedCourseIds = Array.isArray(courseIds) && courseIds.length > 0
      ? normalizeExamCourseIds(courseIds)
      : normalizeExamCourseIds([], sanitizedCourseId);
    const primaryCourseId = sanitizedCourseId && sanitizedCourseIds.some(
      (id) => id.toLowerCase() === sanitizedCourseId.toLowerCase()
    )
      ? sanitizedCourseId
      : (sanitizedCourseIds[0] || null);

    let finalTestType;
    if (testType && typeof testType === 'string' && testType.trim()) {
      finalTestType = normalizeTestType(testType);
    } else if (sanitizedCourseIds.length > 0) {
      finalTestType = 'course_test';
    } else {
      finalTestType = 'grand_mock';
    }

    const finalStatus = normalizeExamStatus(status);
    if (!finalStatus) {
      return res.status(400).json({
        success: false,
        message: 'status must be either Draft or Published.',
      });
    }

    // Validate required fields
    if (!title || marksPerQuestion === undefined || durationMinutes === undefined || totalQuestions === undefined || !questions) {
      return res.status(400).json({
        success: false,
        message: 'All fields (title, marksPerQuestion, durationMinutes, totalQuestions, questions) are required.'
      });
    }

    if (finalTestType === 'course_test' && sanitizedCourseIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'At least one course must be selected for Course Tests.',
      });
    }

    const parsedMarksPerQuestion = Number(marksPerQuestion);
    if (isNaN(parsedMarksPerQuestion) || parsedMarksPerQuestion <= 0) {
      return res.status(400).json({
        success: false,
        message: 'marksPerQuestion must be a positive number.'
      });
    }

    const parsedDuration = Number(durationMinutes);
    if (isNaN(parsedDuration) || parsedDuration <= 0) {
      return res.status(400).json({
        success: false,
        message: 'durationMinutes must be a positive number.'
      });
    }

    const parsedTotalQuestions = Number(totalQuestions);
    if (isNaN(parsedTotalQuestions) || parsedTotalQuestions <= 0) {
      return res.status(400).json({
        success: false,
        message: 'totalQuestions must be a positive number.'
      });
    }

    // Validate negative mark parameter (supports negativeMark, negativeMarks, and negativeMarkPenalty)
    const rawNegMark = negativeMark !== undefined ? negativeMark : (negativeMarks !== undefined ? negativeMarks : negativeMarkPenalty);
    let parsedNegMark = 0;

    if (rawNegMark !== undefined && rawNegMark !== null && rawNegMark !== '') {
      parsedNegMark = Number(rawNegMark);
      if (isNaN(parsedNegMark) || parsedNegMark < 0) {
        return res.status(400).json({
          success: false,
          message: 'negativeMark must be a valid non-negative number.'
        });
      }
    }

    const provenanceRes = await verifyAndBindExtractionProvenance(questions, {
      extractionSessionId: req.body?.extractionSessionId,
      ExtractionSession,
    });
    if (!provenanceRes.valid) {
      return res.status(400).json({
        success: false,
        message: provenanceRes.error
      });
    }

    const questionValidation = validateAndSanitizeQuestions(provenanceRes.questions);
    if (!questionValidation.valid) {
      return res.status(400).json({
        success: false,
        message: questionValidation.error
      });
    }

    const sanitizedQuestions = enforceCreateExtractionApproval(questionValidation.questions, req.user?._id);
    const publishCheck = validateExamPublishReadiness(sanitizedQuestions, finalStatus);
    if (!publishCheck.valid) {
      return res.status(400).json({
        success: false,
        message: publishCheck.error
      });
    }

    const sanitizedModuleIds = Array.isArray(moduleIds)
      ? [...new Set(moduleIds.map((id) => String(id || '').trim()).filter(Boolean))]
      : (moduleId !== undefined && moduleId !== null && String(moduleId).trim() !== ''
        ? [String(moduleId).trim()] : []);
    const sanitizedModuleId = sanitizedModuleIds[0] || null;

    let resolvedCourseId = primaryCourseId;
    let resolvedCourseName = courseName ? String(courseName).trim() : null;
    if (finalTestType === 'course_test' && sanitizedModuleIds.length && String(primaryCourseId || '').toLowerCase() !== 'unani') {
      const validation = await resolveCourseTestModules(primaryCourseId, sanitizedCourseIds, sanitizedModuleIds);
      if (!validation.valid) return res.status(400).json({ success: false, message: validation.message });
      const firstCourse = (validation.courses || []).find((course) =>
        (course.modules || []).some((item) => String(item._id) === sanitizedModuleId || item.moduleName === sanitizedModuleId));
      if (firstCourse) {
        resolvedCourseId = firstCourse.courseId || firstCourse._id.toString();
        if (!resolvedCourseName) resolvedCourseName = firstCourse.courseTitle || null;
      }
    } else if (finalTestType === 'course_test' && sanitizedModuleId && String(primaryCourseId || '').toLowerCase() !== 'unani') {
      const validation = await resolveCourseTestModule(primaryCourseId, sanitizedCourseIds, sanitizedModuleId);
      if (!validation.valid) return res.status(400).json({ success: false, message: validation.message });
      if (validation.course) {
        resolvedCourseId = validation.course.courseId || validation.course._id.toString();
        if (!resolvedCourseName) resolvedCourseName = validation.course.courseTitle || null;
      }
    }

    let sanitizedCourseName = resolvedCourseName;
    let sanitizedModuleName = moduleName ? String(moduleName).trim() : null;

    if (resolvedCourseId && (!sanitizedCourseName || !sanitizedModuleName)) {
      try {
        const isObjId = mongoose.Types.ObjectId.isValid(resolvedCourseId);
        const CourseModel = mongoose.models.Course || require('../models/Course');
        const foundCourse = await CourseModel.findOne({
          $or: [
            ...(isObjId ? [{ _id: resolvedCourseId }] : []),
            { courseId: resolvedCourseId }
          ]
        }).lean();

        if (foundCourse) {
          if (!sanitizedCourseName) sanitizedCourseName = foundCourse.courseTitle || foundCourse.title || null;
          if (sanitizedModuleId && !sanitizedModuleName && Array.isArray(foundCourse.modules)) {
            const modObj = foundCourse.modules.find(
              (m) => m && ((m._id && m._id.toString() === sanitizedModuleId) || m.moduleName === sanitizedModuleId)
            );
            if (modObj) {
              sanitizedModuleName = modObj.moduleName || null;
            }
          }
        }
      } catch (err) {
        // Optional lookup failure handled gracefully
      }
    }

    // Create final exam in database
    const newExam = await Exam.create({
      title: title.trim(),
      testType: finalTestType,
      status: finalStatus,
      courseId: resolvedCourseId,
      courseIds: sanitizedCourseIds,
      moduleId: sanitizedModuleId,
      moduleIds: sanitizedModuleIds,
      courseName: sanitizedCourseName,
      moduleName: sanitizedModuleName,
      marksPerQuestion: parsedMarksPerQuestion,
      negativeMark: parsedNegMark,
      negativeMarkPenalty: parsedNegMark,
      durationMinutes: parsedDuration,
      totalQuestions: parsedTotalQuestions,
      questions: sanitizedQuestions
    });

    const bindRes = await bindExtractionSessionsToExam(sanitizedQuestions, {
      ExtractionSession,
      examId: newExam._id,
    });
    if (!bindRes.valid) {
      await Exam.deleteOne({ _id: newExam._id }).catch(() => { });
      return res.status(409).json({
        success: false,
        message: bindRes.error,
      });
    }

    const isPublishedExam = String(finalStatus).toLowerCase() === 'published';
    void logAdminEvent(req, {
      actionType: isPublishedExam ? 'exam_published' : 'exam_created',
      category: 'exam',
      title: isPublishedExam ? 'Exam published' : 'Exam created',
      description: `${isPublishedExam ? 'Published' : 'Created'} ${finalTestType === 'course_test' ? 'Course Test' : 'Grand Mock Exam'} "${newExam.title}" (${parsedTotalQuestions} questions)`,
      metadata: {
        examId: String(newExam._id),
        examTitle: newExam.title,
        testType: finalTestType,
        status: finalStatus,
        courseName: sanitizedCourseName || '',
      },
    });

    return res.status(201).json({
      success: true,
      message: 'Exam created successfully.',
      exam: await signExamQuestions(newExam, req.user)
    });
  } catch (error) {
    console.error('Error creating Exam:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save the Exam to database.',
      error: error.message
    });
  }
}

/**
 * GET /api/exams/grand-mock or /api/exams
 * Fetches exams excluding the questions array for summary list.
 * Supports /api/exams (returns all exams including course tests for admin test history),
 * and /api/exams/grand-mock (returns grand mocks only).
 */
async function getAllGrandMocks(req, res) {
  try {
    const filter = {};
    const reqQuery = req ? (req.query || {}) : {};
    const queryType = reqQuery.testType || reqQuery.type;
    const reqUrl = (req?.originalUrl || req?.baseUrl || req?.path || '').toLowerCase();
    const isGrandMockEndpoint = reqUrl.includes('grand-mock');

    const cleanQueryType = queryType ? String(queryType).trim().toLowerCase().replace(/[\s-]+/g, '_') : null;
    const isExplicitCourseTest = cleanQueryType === 'course_test' || cleanQueryType === 'course';
    const isExplicitGrandMock = cleanQueryType === 'grand_mock' || cleanQueryType === 'mock';

    // Verify student account status if caller is an authenticated student
    if (req.user && req.user.role === 'student') {
      const Student = require('../models/Student');
      const studentId = req.user.studentId || req.user.id || req.user._id;
      let student = null;
      if (studentId && mongoose.Types.ObjectId.isValid(studentId)) {
        student = await Student.findOne({
          $or: [
            { _id: new mongoose.Types.ObjectId(studentId) },
            { userId: new mongoose.Types.ObjectId(studentId) }
          ]
        });
      }
      if (!student && req.user.email) {
        student = await Student.findOne({ email: req.user.email.toLowerCase() });
      }

      if (!student) {
        return res.status(403).json({ success: false, message: 'Student profile not found.' });
      }
      if (student.accountStatus && !['Approved', 'Active', 'approved', 'active'].includes(student.accountStatus) &&
        student.status && !['Approved', 'Active', 'approved', 'active'].includes(student.status)) {
        return res.status(403).json({ success: false, message: 'Account is not active or approved.' });
      }
    }

    if (isGrandMockEndpoint || isExplicitGrandMock) {
      // Specifically Grand Mock query
      filter.testType = { $ne: 'course_test' };
      filter.courseId = { $nin: ['unani', 'UNANI', 'Unani'] };
      filter.$or = [
        { testType: 'grand_mock' },
        { testType: { $regex: /^(grand[-_ ]?mock|mock)$/i } },
        { testType: { $exists: false } },
        { testType: null },
        { testType: '' }
      ];
    } else if (isExplicitCourseTest) {
      filter.testType = 'course_test';
      if (reqQuery.courseId && String(reqQuery.courseId).trim()) {
        filter.courseId = String(reqQuery.courseId).trim();
      }
      // For explicit course tests, apply student course filtering if student
      if (req.user && req.user.role === 'student') {
        const Student = require('../models/Student');
        const { getStudentEnrolledCourseIds } = require('../utils/courseAccessHelper');
        const studentId = req.user.studentId || req.user.id || req.user._id;
        let student = null;
        if (studentId && mongoose.Types.ObjectId.isValid(studentId)) {
          student = await Student.findOne({
            $or: [
              { _id: new mongoose.Types.ObjectId(studentId) },
              { userId: new mongoose.Types.ObjectId(studentId) }
            ]
          });
        }
        if (!student && req.user.email) {
          student = await Student.findOne({ email: req.user.email.toLowerCase() });
        }

        if (student) {
          // ── Multi-course: collect ALL enrolled course IDs ────────────────────
          const { rawIds, objectIds } = getStudentEnrolledCourseIds(student);
          // Also include from JWT claims (in case DB doc is stale)
          if (Array.isArray(req.user.courseIds)) {
            req.user.courseIds.forEach(id => { const s = String(id || '').trim(); if (s && !rawIds.includes(s)) rawIds.push(s); });
          }

          const courseOrFilter = [];
          if (objectIds.length > 0) courseOrFilter.push({ courseId: { $in: objectIds } });
          if (rawIds.length > 0) {
            courseOrFilter.push({ courseId: { $in: rawIds } });
            const moreObjIds = rawIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
            if (moreObjIds.length > 0) courseOrFilter.push({ courseId: { $in: moreObjIds } });
          }

          if (courseOrFilter.length > 0) {
            if (!filter.courseId) {
              filter.$or = courseOrFilter;
            }
          } else {
            return res.status(200).json({ success: true, count: 0, data: [] });
          }
        }
      }
    } else {
      // General endpoint (e.g. GET /api/exams - Admin test history listing):
      // Returns ALL tests including course tests and grand mocks!
      if (reqQuery.courseId && String(reqQuery.courseId).trim()) {
        filter.courseId = String(reqQuery.courseId).trim();
      } else {
        // Defensive exclusion: Normal test history must never return Unani exams
        filter.courseId = { $nin: ['unani', 'UNANI', 'Unani'] };
      }
      if (req.user && req.user.role === 'student') {
        const Student = require('../models/Student');
        const { getStudentEnrolledCourseIds } = require('../utils/courseAccessHelper');
        const studentId = req.user.studentId || req.user.id || req.user._id;
        let student = null;
        if (studentId && mongoose.Types.ObjectId.isValid(studentId)) {
          student = await Student.findOne({
            $or: [
              { _id: new mongoose.Types.ObjectId(studentId) },
              { userId: new mongoose.Types.ObjectId(studentId) }
            ]
          });
        }
        if (!student && req.user.email) {
          student = await Student.findOne({ email: req.user.email.toLowerCase() });
        }

        // ── Multi-course: collect ALL enrolled course IDs ──────────────────────
        const enrolledSource = student || {};
        const { rawIds, objectIds } = getStudentEnrolledCourseIds(enrolledSource);
        // Also include from JWT claims (in case DB doc is stale)
        if (Array.isArray(req.user.courseIds)) {
          req.user.courseIds.forEach(id => { const s = String(id || '').trim(); if (s && !rawIds.includes(s)) rawIds.push(s); });
        }

        const courseOrFilter = [];
        if (objectIds.length > 0) courseOrFilter.push({ courseId: { $in: objectIds } });
        if (rawIds.length > 0) {
          courseOrFilter.push({ courseId: { $in: rawIds } });
          const moreObjIds = rawIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
          if (moreObjIds.length > 0) courseOrFilter.push({ courseId: { $in: moreObjIds } });
        }

        filter.$or = [
          ...courseOrFilter.map(c => ({ ...c, testType: 'course_test' })),
          { testType: 'grand_mock' },
          { testType: { $regex: /^(grand[-_ ]?mock|mock)$/i } },
          { testType: { $exists: false } },
          { testType: null },
          { testType: '' }
        ];
      }
      // For Admins / Staff: no testType restriction, so all tests are returned!
    }

    // Support search query on exam title, courseName & moduleName
    if (reqQuery.search && typeof reqQuery.search === 'string' && reqQuery.search.trim()) {
      const searchStr = reqQuery.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(searchStr, 'i');
      const searchCondition = [
        { title: searchRegex },
        { courseName: searchRegex },
        { moduleName: searchRegex }
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchCondition }];
        delete filter.$or;
      } else {
        filter.$or = searchCondition;
      }
    }

    if (req.user && req.user.role === 'student') {
      applyStudentPublishedFilter(filter);
    }

    // ── Pagination ──
    let page, limit, skip;
    try {
      ({ page, limit, skip } = parsePaginationParams(reqQuery, { defaultLimit: 20 }));
    } catch (pErr) {
      return res.status(pErr.statusCode || 400).json({ success: false, message: pErr.message });
    }

    // Run count + paginated find concurrently
    const [total, exams] = await Promise.all([
      Exam.countDocuments(filter),
      Exam.find(filter)
        .select('-questions')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const examIds = exams.map(e => e._id);

    // Run attendance aggregation, attempt map, and batch course resolution concurrently
    const TestResult = mongoose.models.TestResult || require('../src/common/models/testResult.model');
    const candidateIds = req.user ? await getStudentCandidateIds(req.user) : [];

    const [attendanceCounts, attemptMap, courseMap] = await Promise.all([
      TestResult.aggregate([
        { $match: { examId: { $in: examIds } } },
        { $group: { _id: { examId: '$examId', studentId: '$studentId' } } },
        { $group: { _id: '$_id.examId', studentsAttended: { $sum: 1 } } }
      ]),
      candidateIds.length > 0
        ? getStudentExamAttemptMap(candidateIds, examIds)
        : Promise.resolve(new Map()),
      batchResolveCourseNames(exams)
    ]);

    const countMap = {};
    attendanceCounts.forEach(item => {
      countMap[item._id.toString()] = item.studentsAttended;
    });

    const formattedExams = exams.map((exam) => {
      let courseName = exam.courseName || null;
      let moduleName = exam.moduleName || null;
      const rawCourseId = exam.courseId ? (typeof exam.courseId === 'object' && exam.courseId._id ? exam.courseId._id.toString() : exam.courseId.toString()).trim() : '';
      const courseIdStr = (rawCourseId && rawCourseId !== 'null' && rawCourseId !== 'undefined') ? rawCourseId : null;
      const rawModuleId = exam.moduleId ? (typeof exam.moduleId === 'object' && exam.moduleId._id ? exam.moduleId._id.toString() : exam.moduleId.toString()).trim() : '';
      const moduleIdStr = (rawModuleId && rawModuleId !== 'null' && rawModuleId !== 'undefined') ? rawModuleId : null;

      // Resolve from batch map instead of N+1 query
      if (courseIdStr && (!courseName || !moduleName)) {
        const foundCourse = courseMap.get(courseIdStr);
        if (foundCourse) {
          if (!courseName) courseName = foundCourse.courseTitle || foundCourse.title || foundCourse.name || null;
          if (moduleIdStr && !moduleName && Array.isArray(foundCourse.modules)) {
            const modObj = foundCourse.modules.find(
              (m) => m && ((m._id && m._id.toString() === moduleIdStr) || m.moduleName === moduleIdStr)
            );
            if (modObj) moduleName = modObj.moduleName || null;
          }
        }
      }

      let normalizedType = exam.testType ? normalizeTestType(exam.testType) : null;
      if (!normalizedType || normalizedType === 'grand_mock') {
        if (courseIdStr && (exam.testType === 'course_test' || !exam.testType)) {
          normalizedType = 'course_test';
        }
      }
      if (!normalizedType) {
        normalizedType = courseIdStr ? 'course_test' : 'grand_mock';
      }

      const finalCourseName = courseName || exam.courseName || null;
      const finalModuleName = moduleName || exam.moduleName || null;
      const resolvedTotalQuestions = exam.totalQuestions !== undefined && exam.totalQuestions !== null
        ? exam.totalQuestions
        : (Array.isArray(exam.questions) ? exam.questions.length : 0);

      const resultsForExam = attemptMap.get(exam._id.toString()) || [];
      const metrics = computeExamAttemptMetrics(exam, resultsForExam);

      return {
        ...exam,
        courseId: courseIdStr,
        courseName: finalCourseName,
        moduleId: moduleIdStr,
        moduleName: finalModuleName,
        testType: normalizedType,
        totalQuestions: resolvedTotalQuestions,
        questionsCount: resolvedTotalQuestions,
        durationMinutes: exam.durationMinutes ?? 0,
        marksPerQuestion: exam.marksPerQuestion ?? 1,
        negativeMark: exam.negativeMark !== undefined && exam.negativeMark !== null
          ? exam.negativeMark
          : (exam.negativeMarkPenalty ?? 0),
        negativeMarkPenalty: exam.negativeMarkPenalty !== undefined && exam.negativeMarkPenalty !== null
          ? exam.negativeMarkPenalty
          : (exam.negativeMark ?? 0),
        status: normalizeExamStatus(exam.status),
        attemptStatus: metrics.attemptStatus,
        hasAttempted: metrics.hasAttempted,
        isCompleted: metrics.isCompleted,
        previousScore: metrics.previousScore,
        score: metrics.score,
        lastAttemptedAt: metrics.lastAttemptedAt,
        submittedAt: metrics.submittedAt,
        resultId: metrics.resultId,
        course: courseIdStr ? {
          _id: courseIdStr,
          id: courseIdStr,
          courseTitle: finalCourseName || '',
          title: finalCourseName || '',
          name: finalCourseName || ''
        } : null,
        studentsAttended: countMap[exam._id.toString()] || 0
      };
    });

    const pagination = buildPaginationResponse(total, page, limit);

    return res.status(200).json({
      success: true,
      count: formattedExams.length,
      data: formattedExams,
      pagination
    });
  } catch (error) {
    console.error('Error fetching Grand Mock exams:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Grand Mock exams.',
      error: error.message
    });
  }
}

/**
 * GET /api/exams/grand-mock/:id
 * Fetches a single grand mock exam by ID including all questions.
 */
async function getGrandMockById(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Exam ID format.'
      });
    }

    const exam = await Exam.findById(id).lean();

    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Grand Mock Exam not found.'
      });
    }

    if (req.user && req.user.role === 'student' && !isPublishedForStudents(exam)) {
      return res.status(404).json({ success: false, message: 'Grand Mock Exam not found.' });
    }

    const { courseName, moduleName } = await resolveCourseAndModuleNames(exam);

    // Add student authorization filter
    if (req.user && req.user.role === 'student') {
      const Student = require('../models/Student');
      const studentId = req.user.studentId || req.user.id || req.user._id;
      let student = null;
      if (studentId && mongoose.Types.ObjectId.isValid(studentId)) {
        student = await Student.findOne({
          $or: [
            { _id: new mongoose.Types.ObjectId(studentId) },
            { userId: new mongoose.Types.ObjectId(studentId) }
          ]
        });
      }
      if (!student && req.user.email) {
        student = await Student.findOne({ email: req.user.email.toLowerCase() });
      }

      if (!student) {
        return res.status(403).json({ success: false, message: 'Student profile not found.' });
      }
      if (student.accountStatus && !['Approved', 'Active', 'approved', 'active'].includes(student.accountStatus) &&
        student.status && !['Approved', 'Active', 'approved', 'active'].includes(student.status)) {
        return res.status(403).json({ success: false, message: 'Account is not active or approved.' });
      }

      // Only verify course access if this exam is explicitly a course test
      if (normalizeTestType(exam.testType) === 'course_test') {
        const hasAccess = await verifyStudentCourseAccessAny(req.user, getExamAssignedCourseIds(exam));
        if (!hasAccess) {
          return res.status(403).json({ success: false, message: 'You are not authorized to access this exam.' });
        }
      }
    }

    const rawCourseId = exam.courseId ? (typeof exam.courseId === 'object' && exam.courseId._id ? exam.courseId._id.toString() : exam.courseId.toString()).trim() : '';
    const courseIdStr = (rawCourseId && rawCourseId !== 'null' && rawCourseId !== 'undefined') ? rawCourseId : null;
    const rawModuleId = exam.moduleId ? (typeof exam.moduleId === 'object' && exam.moduleId._id ? exam.moduleId._id.toString() : exam.moduleId.toString()).trim() : '';
    const moduleIdStr = (rawModuleId && rawModuleId !== 'null' && rawModuleId !== 'undefined') ? rawModuleId : null;

    let normalizedType = exam.testType ? normalizeTestType(exam.testType) : null;
    if (!normalizedType || normalizedType === 'grand_mock') {
      if (courseIdStr && (exam.testType === 'course_test' || !exam.testType)) {
        normalizedType = 'course_test';
      }
    }
    if (!normalizedType) {
      normalizedType = courseIdStr ? 'course_test' : 'grand_mock';
    }

    if ((req.user?.role || '').toLowerCase().trim() === 'student') {
      const examStatus = exam.status === undefined || exam.status === null || String(exam.status).trim() === ''
        ? 'published'
        : String(exam.status).trim().toLowerCase();
      if (examStatus !== 'published') {
        return res.status(404).json({ success: false, message: 'Exam not found.' });
      }
      if (normalizedType === 'course_test') {
        const assignedCourseIds = getExamAssignedCourseIds(exam);
        if (assignedCourseIds.length === 0) {
          return res.status(404).json({ success: false, message: 'Course Test not found.' });
        }
        const hasCourseAccess = await verifyStudentCourseAccessAny(req.user, assignedCourseIds);
        if (!hasCourseAccess) {
          return res.status(403).json({ success: false, message: 'You are not authorized to access this exam.' });
        }
      }
    }

    const finalCourseName = courseName || exam.courseName || null;
    const finalModuleName = moduleName || exam.moduleName || null;
    const resolvedTotalQuestions = exam.totalQuestions !== undefined && exam.totalQuestions !== null
      ? exam.totalQuestions
      : (Array.isArray(exam.questions) ? exam.questions.length : 0);

    const formattedQuestions = await Promise.all(
      (exam.questions || []).map(async q => {
        const cOpt = q.correctOption
          ? q.correctOption.toString().toUpperCase()
          : null;
        let formattedQuestion = {
          ...q,
          questionType: q.questionType || 'standard_mcq',
          questionData: q.questionData || null,
          imageCaption: q.imageCaption || null,
          optionImages: q.optionImages || null,
          correctAnswer: cOpt,
          correctOptionText: q.options && cOpt ? q.options[cOpt] : null,
          correctAnswerText: q.options && cOpt ? q.options[cOpt] : null
        };
        formattedQuestion = await signQuestionMediaLinks(formattedQuestion, (url) => signImageForViewer(url, req.user));
        const isStudent = (req.user?.role || '').toLowerCase().trim() === 'student';
        return isStudent
          ? sanitizeQuestionForStudent(formattedQuestion)
          : formattedQuestion;
      })
    );

    const candidateIds = req.user ? await getStudentCandidateIds(req.user) : [];
    const attemptMap = candidateIds.length > 0
      ? await getStudentExamAttemptMap(candidateIds, [exam._id])
      : new Map();
    const resultsForExam = attemptMap.get(exam._id.toString()) || [];
    const metrics = computeExamAttemptMetrics(exam, resultsForExam);

    const formattedExam = {
      ...exam,
      questions: formattedQuestions,
      courseId: courseIdStr,
      courseName: finalCourseName,
      moduleId: moduleIdStr,
      moduleName: finalModuleName,
      testType: normalizedType,
      totalQuestions: resolvedTotalQuestions,
      questionsCount: resolvedTotalQuestions,
      durationMinutes: exam.durationMinutes ?? 0,
      marksPerQuestion: exam.marksPerQuestion ?? 1,
      negativeMark: exam.negativeMark !== undefined && exam.negativeMark !== null
        ? exam.negativeMark
        : (exam.negativeMarkPenalty ?? 0),
      negativeMarkPenalty: exam.negativeMarkPenalty !== undefined && exam.negativeMarkPenalty !== null
        ? exam.negativeMarkPenalty
        : (exam.negativeMark ?? 0),
      status: normalizeExamStatus(exam.status),
      attemptStatus: metrics.attemptStatus,
      hasAttempted: metrics.hasAttempted,
      isCompleted: metrics.isCompleted,
      previousScore: metrics.previousScore,
      score: metrics.score,
      lastAttemptedAt: metrics.lastAttemptedAt,
      submittedAt: metrics.submittedAt,
      resultId: metrics.resultId,
      course: courseIdStr ? {
        _id: courseIdStr,
        id: courseIdStr,
        courseTitle: finalCourseName || '',
        title: finalCourseName || '',
        name: finalCourseName || ''
      } : null
    };

    return res.status(200).json({
      success: true,
      data: formattedExam
    });
  } catch (error) {
    console.error('Error fetching Grand Mock Exam by ID:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Grand Mock Exam details.',
      error: error.message
    });
  }
}

/**
 * PUT /api/exams/grand-mock/:id
 * Admin: Update an existing Grand Mock Exam's metadata and/or questions.
 * All fields are optional — only the fields sent in the body will be updated.
 */
async function updateGrandMockExam(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Exam ID format.'
      });
    }

    const exam = await Exam.findById(id);
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Grand Mock Exam not found.'
      });
    }

    const updates = {};
    const hasCourseIdsUpdate = Object.prototype.hasOwnProperty.call(req.body, 'courseIds');
    const isCourseTestUpdate = normalizeTestType(req.body.testType || exam.testType) === 'course_test';
    if (hasCourseIdsUpdate && isCourseTestUpdate && !Array.isArray(req.body.courseIds)) {
      return res.status(400).json({ success: false, message: 'courseIds must be an array of course identifiers.' });
    }

    if (req.body.title !== undefined) updates.title = req.body.title.trim();
    if (req.body.testType !== undefined && req.body.testType !== null && req.body.testType !== '') {
      updates.testType = normalizeTestType(req.body.testType);
    }
    if (req.body.status !== undefined) {
      const normalizedStatus = normalizeExamStatus(req.body.status, null);
      if (!normalizedStatus) {
        return res.status(400).json({ success: false, message: 'status must be either Draft or Published.' });
      }
      updates.status = normalizedStatus;
    }
    if (hasCourseIdsUpdate && isCourseTestUpdate) {
      updates.courseIds = normalizeExamCourseIds(req.body.courseIds);
      const requestedPrimaryCourseId = req.body.courseId !== undefined && req.body.courseId !== null
        ? String(req.body.courseId).trim()
        : '';
      updates.courseId = updates.courseIds.find((id) => id.toLowerCase() === requestedPrimaryCourseId.toLowerCase())
        || updates.courseIds[0]
        || null;
    } else if (req.body.courseId !== undefined) {
      updates.courseId = (req.body.courseId !== null && String(req.body.courseId).trim() !== '')
        ? String(req.body.courseId).trim()
        : null;
      if (isCourseTestUpdate) updates.courseIds = updates.courseId ? [updates.courseId] : [];
    }
    if (req.body.moduleId !== undefined) {
      updates.moduleId = (req.body.moduleId !== null && String(req.body.moduleId).trim() !== '')
        ? String(req.body.moduleId).trim()
        : null;
    }
    if (req.body.courseIds !== undefined) {
      if (!Array.isArray(req.body.courseIds)) {
        return res.status(400).json({ success: false, message: 'courseIds must be an array.' });
      }
      updates.courseIds = [...new Set(req.body.courseIds
        .map((value) => String(value || '').trim()).filter(Boolean))];
    }
    if (req.body.moduleIds !== undefined) {
      if (!Array.isArray(req.body.moduleIds)) {
        return res.status(400).json({ success: false, message: 'moduleIds must be an array.' });
      }
      updates.moduleIds = [...new Set(req.body.moduleIds
        .map((value) => String(value || '').trim()).filter(Boolean))];
      updates.moduleId = updates.moduleIds[0] || null;
    } else if (req.body.moduleId !== undefined) {
      updates.moduleIds = updates.moduleId ? [updates.moduleId] : [];
    }
    if (req.body.courseName !== undefined) {
      updates.courseName = req.body.courseName ? String(req.body.courseName).trim() : null;
    }
    if (req.body.moduleName !== undefined) {
      updates.moduleName = req.body.moduleName ? String(req.body.moduleName).trim() : null;
    }
    if (req.body.marksPerQuestion !== undefined) {
      const parsedMarks = Number(req.body.marksPerQuestion);
      if (isNaN(parsedMarks) || parsedMarks <= 0) {
        return res.status(400).json({ success: false, message: 'marksPerQuestion must be a positive number.' });
      }
      updates.marksPerQuestion = parsedMarks;
    }
    if (req.body.durationMinutes !== undefined) {
      const parsedDuration = Number(req.body.durationMinutes);
      if (isNaN(parsedDuration) || parsedDuration <= 0) {
        return res.status(400).json({ success: false, message: 'durationMinutes must be a positive number.' });
      }
      updates.durationMinutes = parsedDuration;
    }
    if (req.body.totalQuestions !== undefined) {
      const parsedTotal = Number(req.body.totalQuestions);
      if (isNaN(parsedTotal) || parsedTotal <= 0) {
        return res.status(400).json({ success: false, message: 'totalQuestions must be a positive number.' });
      }
      updates.totalQuestions = parsedTotal;
    }

    const rawNegMark = req.body.negativeMark !== undefined
      ? req.body.negativeMark
      : (req.body.negativeMarks !== undefined ? req.body.negativeMarks : req.body.negativeMarkPenalty);

    if (rawNegMark !== undefined && rawNegMark !== null && rawNegMark !== '') {
      const parsedNegMark = Number(rawNegMark);
      if (isNaN(parsedNegMark) || parsedNegMark < 0) {
        return res.status(400).json({
          success: false,
          message: 'negativeMark must be a valid non-negative number.'
        });
      }
      updates.negativeMark = parsedNegMark;
      updates.negativeMarkPenalty = parsedNegMark;
    }

    if (req.body.questions !== undefined) {
      const mergedRes = mergeExamQuestionsWithExisting(exam.questions, req.body.questions);
      if (!mergedRes.valid) {
        return res.status(400).json({
          success: false,
          message: mergedRes.error
        });
      }
      const questionValidation = validateAndSanitizeQuestions(mergedRes.questions);
      if (!questionValidation.valid) {
        return res.status(400).json({
          success: false,
          message: questionValidation.error
        });
      }
      updates.questions = questionValidation.questions;
      if (!updates.totalQuestions && !req.body.totalQuestions) {
        updates.totalQuestions = questionValidation.questions.length;
      }
    }

    const effectiveStatus = updates.status || normalizeExamStatus(exam.status);
    const questionsForPublishCheck = updates.questions || exam.questions;
    const publishCheck = validateExamPublishReadiness(questionsForPublishCheck, effectiveStatus);
    if (!publishCheck.valid) {
      return res.status(400).json({
        success: false,
        message: publishCheck.error
      });
    }

    const effectiveTestType = updates.testType || exam.testType;
    const effectiveCourseId = Object.prototype.hasOwnProperty.call(updates, 'courseId') ? updates.courseId : exam.courseId;
    const effectiveModuleIds = Object.prototype.hasOwnProperty.call(updates, 'moduleIds')
      ? updates.moduleIds
      : (Array.isArray(exam.moduleIds) && exam.moduleIds.length ? exam.moduleIds : (exam.moduleId ? [exam.moduleId] : []));
    const effectiveCourseIds = Object.prototype.hasOwnProperty.call(updates, 'courseIds')
      ? updates.courseIds
      : getExamAssignedCourseIds({ courseIds: exam.courseIds, courseId: effectiveCourseId });

    if (normalizeTestType(effectiveTestType) === 'course_test' && effectiveCourseIds.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one course must be selected for Course Tests.' });
    }

    if (normalizeTestType(effectiveTestType) === 'course_test' && effectiveModuleIds.length && String(effectiveCourseId || '').toLowerCase() !== 'unani') {
      const validation = await resolveCourseTestModules(effectiveCourseId, effectiveCourseIds, effectiveModuleIds);
      if (!validation.valid) return res.status(400).json({ success: false, message: validation.message });
      const firstModule = (validation.modules || [])[0];
      if (firstModule) {
        const moduleCourse = (validation.courses || []).find((course) =>
          (course.modules || []).some((item) => String(item._id) === String(firstModule._id) || item.moduleName === firstModule.moduleName));
        if (moduleCourse) {
          updates.courseId = moduleCourse.courseId || moduleCourse._id.toString();
          if (!updates.courseName && moduleCourse.courseTitle) updates.courseName = moduleCourse.courseTitle;
        }
        if (!updates.moduleName) updates.moduleName = firstModule.moduleName || null;
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No valid fields provided for update.'
      });
    }

    const updatedExam = await Exam.findByIdAndUpdate(
      id,
      { $set: updates },
      { new: true, runValidators: true }
    );

    const statusUpdatedToPublished =
      updates.status && String(updates.status).toLowerCase() === 'published';
    void logAdminEvent(req, {
      actionType: statusUpdatedToPublished ? 'exam_published' : 'exam_updated',
      category: 'exam',
      title: statusUpdatedToPublished ? 'Exam published' : 'Exam updated',
      description: `${statusUpdatedToPublished ? 'Published' : 'Updated'} exam "${updatedExam?.title || id}"`,
      metadata: {
        examId: String(id),
        examTitle: updatedExam?.title || '',
        status: updatedExam?.status || '',
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Grand Mock Exam updated successfully.',
      exam: await signExamQuestions(updatedExam, req.user)
    });
  } catch (error) {
    console.error('Error updating Grand Mock Exam:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update Grand Mock Exam.',
      error: error.message
    });
  }
}

/**
 * DELETE /api/exams/:id or /api/exams/grand-mock/:id
 * Admin: Permanently delete a Grand Mock Exam from the database.
 */
async function deleteGrandMockExam(req, res) {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Exam ID format.'
      });
    }

    const exam = await Exam.findByIdAndDelete(id);

    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found.'
      });
    }

    // Clean up any associated test results asynchronously
    try {
      const TestResult = mongoose.models.TestResult || require('../src/common/models/testResult.model');
      if (TestResult) {
        await TestResult.deleteMany({ examId: id });
      }
    } catch (cleanupError) {
      console.warn('[deleteExam] Could not clean up associated test results:', cleanupError.message);
    }

    void logAdminEvent(req, {
      actionType: 'exam_deleted',
      category: 'exam',
      title: 'Exam deleted',
      description: `Deleted exam "${exam.title || id}"`,
      metadata: {
        examId: String(id),
        examTitle: exam.title || '',
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Exam deleted successfully.',
      deletedExamId: id,
      data: exam
    });
  } catch (error) {
    console.error('Error deleting Exam:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete Exam.',
      error: error.message
    });
  }
}

/**
 * POST /api/exams/:id/questions
 * Add a single multi-format question to an existing exam.
 */
async function addQuestionToExam(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid Exam ID format.' });
    }

    const exam = await Exam.findById(id);
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Grand Mock Exam not found.' });
    }

    const validation = validateAndSanitizeQuestion(req.body, exam.questions.length);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.error });
    }

    if (normalizeExamStatus(exam.status) === 'Published' && !isQuestionPublishReady(validation.question)) {
      return res.status(400).json({
        success: false,
        message: 'Cannot add an unapproved or flagged extracted question to a Published exam.',
      });
    }

    exam.questions.push(validation.question);
    exam.totalQuestions = exam.questions.length;
    await exam.save();

    const addedQuestion = exam.questions[exam.questions.length - 1];

    return res.status(201).json({
      success: true,
      message: 'Question added successfully.',
      question: await signQuestion(addedQuestion, req.user),
      totalQuestions: exam.totalQuestions
    });
  } catch (error) {
    console.error('Error adding question to exam:', error);
    return res.status(500).json({ success: false, message: 'Failed to add question to exam.', error: error.message });
  }
}

/**
 * PUT /api/exams/:id/questions/:questionId
 * Edit a specific question within an exam.
 */
async function updateQuestionInExam(req, res) {
  try {
    const { id, questionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(questionId)) {
      return res.status(400).json({ success: false, message: 'Invalid Exam ID or Question ID format.' });
    }

    const exam = await Exam.findById(id);
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Grand Mock Exam not found.' });
    }

    const qSubDoc = exam.questions.id(questionId);
    if (!qSubDoc) {
      return res.status(404).json({ success: false, message: 'Question not found in exam.' });
    }

    const mergedInput = mergeQuestionUpdate(qSubDoc.toObject(), req.body);

    const validation = validateAndSanitizeQuestion(mergedInput);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.error });
    }

    if (normalizeExamStatus(exam.status) === 'Published' && !isQuestionPublishReady(validation.question)) {
      return res.status(400).json({
        success: false,
        message: 'Edited extracted question must be re-approved before saving to a Published exam.',
      });
    }

    applyValidatedQuestionToSubDoc(qSubDoc, validation.question);

    await exam.save();

    return res.status(200).json({
      success: true,
      message: 'Question updated successfully.',
      question: await signQuestion(qSubDoc, req.user)
    });
  } catch (error) {
    console.error('Error updating question in exam:', error);
    return res.status(500).json({ success: false, message: 'Failed to update question in exam.', error: error.message });
  }
}

/**
 * POST/PATCH /api/exams/:id/questions/:questionId/review
 * Dedicated authorized review workflow to approve or reject an extracted question.
 */
async function reviewExamQuestion(req, res) {
  try {
    const { id, questionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(questionId)) {
      return res.status(400).json({ success: false, message: 'Invalid Exam ID or Question ID format.' });
    }

    const role = (req.user?.role || '').toLowerCase().trim();
    if (!['admin', 'superadmin'].includes(role)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Admin role required to review questions.' });
    }

    const exam = await Exam.findById(id);
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Grand Mock Exam not found.' });
    }

    const qSubDoc = exam.questions.id(questionId);
    if (!qSubDoc) {
      return res.status(404).json({ success: false, message: 'Question not found in exam.' });
    }

    const approved = req.body?.approved !== false;
    const reviewerId = String(req.user?.id || req.user?._id || req.user?.email || role).trim();
    const existingObj = qSubDoc.toObject();
    if (existingObj.extractionSessionId && (mongoose.connection?.readyState === 1 || ExtractionSession.findOne !== mongoose.Model.findOne)) {
      const session = await ExtractionSession.findOne({ extractionSessionId: existingObj.extractionSessionId });
      if (!session || (session.expiresAt && new Date(session.expiresAt) <= new Date())) {
        return res.status(400).json({ success: false, message: 'Extraction session is missing or expired for this question.' });
      }
      const matchedItem = Array.isArray(session.items)
        ? session.items.find((item) => item.extractedQuestionId === existingObj.extractedQuestionId)
        : null;
      if (!matchedItem || matchedItem.invalidated) {
        return res.status(400).json({ success: false, message: 'Extraction record is mismatched or invalidated.' });
      }
    }
    const mergedInput = mergeQuestionUpdate(existingObj, {
      ...req.body,
      isExtracted: isExtractionTrackedQuestion(existingObj) ? true : req.body?.isExtracted,
      approved,
      needsReview: approved ? false : true,
      reviewReasons: approved ? [] : (req.body?.reviewReasons ?? existingObj.reviewReasons ?? ['flagged_in_review']),
      uncertainFields: approved ? [] : (req.body?.uncertainFields ?? existingObj.uncertainFields ?? []),
    });

    const validation = validateAndSanitizeQuestion(mergedInput);
    if (!validation.valid) {
      return res.status(400).json({ success: false, message: validation.error });
    }

    validation.question.reviewedBy = reviewerId;
    validation.question.reviewedAt = new Date();
    applyValidatedQuestionToSubDoc(qSubDoc, validation.question);

    await exam.save();

    return res.status(200).json({
      success: true,
      message: approved ? 'Question reviewed and approved.' : 'Question flagged for review.',
      question: await signQuestion(qSubDoc, req.user)
    });
  } catch (error) {
    console.error('Error reviewing question in exam:', error);
    return res.status(500).json({ success: false, message: 'Failed to review question in exam.', error: error.message });
  }
}

/**
 * DELETE /api/exams/:id/questions/:questionId
 * Delete a specific question from an exam.
 */
async function deleteQuestionFromExam(req, res) {
  try {
    const { id, questionId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(questionId)) {
      return res.status(400).json({ success: false, message: 'Invalid Exam ID or Question ID format.' });
    }

    const exam = await Exam.findById(id);
    if (!exam) {
      return res.status(404).json({ success: false, message: 'Grand Mock Exam not found.' });
    }

    const qSubDoc = exam.questions.id(questionId);
    if (!qSubDoc) {
      return res.status(404).json({ success: false, message: 'Question not found in exam.' });
    }

    qSubDoc.deleteOne();
    exam.totalQuestions = exam.questions.length;
    await exam.save();

    return res.status(200).json({
      success: true,
      message: 'Question deleted successfully.',
      totalQuestions: exam.totalQuestions
    });
  } catch (error) {
    console.error('Error deleting question from exam:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete question from exam.', error: error.message });
  }
}

/**
 * GET /api/v1/admin/exams/:examId/results
 * Fetches student results/submissions for a specific exam with pagination and search.
 * Enforces admin authorization.
 */
async function getAdminExamResults(req, res) {
  try {
    const rawExamId = req.params.examId || req.params.id;
    const cleanExamId = (rawExamId || '').trim();

    if (!cleanExamId || !mongoose.Types.ObjectId.isValid(cleanExamId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid Exam ID format'
      });
    }

    const exam = await Exam.findById(cleanExamId)
      .select('_id title testType courseId moduleId marksPerQuestion totalQuestions durationMinutes')
      .lean();

    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Exam not found'
      });
    }

    // Parse pagination parameters (safe defaults: page=1, limit=20, maxLimit=100)
    let page, limit, skip;
    try {
      ({ page, limit, skip } = parsePaginationParams(req.query, { defaultLimit: 20, maxLimit: 100 }));
    } catch (pErr) {
      return res.status(pErr.statusCode || 400).json({
        success: false,
        message: pErr.message
      });
    }

    const TestResult = mongoose.models.TestResult || require('../src/common/models/testResult.model');
    const StudentModel = mongoose.models.Student || require('../models/Student');
    const UserModel = mongoose.models.User || require('../models/User');

    const filter = { examId: exam._id };

    // Search filter (by student name or email)
    const searchQuery = req.query.search;
    if (searchQuery && typeof searchQuery === 'string' && searchQuery.trim()) {
      const cleanSearch = searchQuery.trim();
      const escaped = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escaped, 'i');

      const [matchingStudents, matchingUsers] = await Promise.all([
        StudentModel.find({
          $or: [{ name: searchRegex }, { email: searchRegex }]
        }).select('_id userId').lean(),
        UserModel.find({
          $or: [{ name: searchRegex }, { email: searchRegex }]
        }).select('_id').lean()
      ]);

      const matchingCandidateIds = new Set();
      matchingStudents.forEach((s) => {
        if (s._id) matchingCandidateIds.add(s._id.toString());
        if (s.userId) matchingCandidateIds.add(s.userId.toString());
      });
      matchingUsers.forEach((u) => {
        if (u._id) matchingCandidateIds.add(u._id.toString());
      });

      const candidateObjectIds = Array.from(matchingCandidateIds)
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id));

      if (candidateObjectIds.length === 0) {
        const pagination = buildPaginationResponse(0, page, limit);
        return res.status(200).json({
          success: true,
          message: 'Exam results retrieved successfully',
          data: [],
          results: [],
          pagination,
          total: 0
        });
      }

      filter.studentId = { $in: candidateObjectIds };
    }

    const defaultTotalMarks = (exam.totalQuestions && exam.marksPerQuestion)
      ? exam.totalQuestions * exam.marksPerQuestion
      : 0;

    const findQuery = TestResult.find(filter)
      .select('_id studentId examId attemptNumber score totalMarks totalAttempted totalCorrect totalWrong unansweredQuestions positiveMarks negativeMarks maximumScore percentage status createdAt updatedAt')
      .sort({ createdAt: 1 });
    const rawResults = (findQuery && typeof findQuery.lean === 'function')
      ? await findQuery.lean()
      : ((await findQuery) || []);

    const totalAttempts = Array.isArray(rawResults) ? rawResults.length : 0;

    if (!rawResults || rawResults.length === 0) {
      const pagination = buildPaginationResponse(0, page, limit);
      return res.status(200).json({
        success: true,
        message: 'Exam results retrieved successfully',
        data: [],
        results: [],
        pagination,
        total: 0,
        studentsAttended: 0,
        totalAttempts: 0,
        totalQuestions: exam.totalQuestions || (Array.isArray(exam.questions) ? exam.questions.length : 0),
        durationMinutes: exam.durationMinutes || 0
      });
    }

    // Resolve unique student candidate IDs from results
    const rawStudentIds = Array.from(new Set(rawResults.map((r) => r.studentId?.toString()).filter(Boolean)));
    const validStudentObjectIds = rawStudentIds
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    let students = [];
    let users = [];
    try {
      const studentFind = StudentModel.find({
        $or: [
          { _id: { $in: validStudentObjectIds } },
          { userId: { $in: validStudentObjectIds } }
        ]
      }).select('_id userId name email phone');
      students = (studentFind && typeof studentFind.lean === 'function')
        ? await studentFind.lean()
        : ((await studentFind) || []);
    } catch (e) { }

    try {
      const userFind = UserModel.find({ _id: { $in: validStudentObjectIds } }).select('_id name email phone');
      users = (userFind && typeof userFind.lean === 'function')
        ? await userFind.lean()
        : ((await userFind) || []);
    } catch (e) { }

    // Build canonical student mapping and metadata
    const canonicalMap = new Map();
    const studentInfoMap = new Map();

    (students || []).forEach((s) => {
      const cId = s._id ? s._id.toString() : (s.userId ? s.userId.toString() : '');
      if (!cId) return;
      canonicalMap.set(cId, cId);
      if (s.userId) canonicalMap.set(s.userId.toString(), cId);
      studentInfoMap.set(cId, {
        studentId: cId,
        name: s.name || 'Student',
        email: s.email || '',
        phone: s.phone || '',
        studentDoc: s
      });
    });

    (users || []).forEach((u) => {
      const uId = u._id ? u._id.toString() : '';
      if (!uId) return;
      if (!canonicalMap.has(uId)) {
        canonicalMap.set(uId, uId);
        studentInfoMap.set(uId, {
          studentId: uId,
          name: u.name || 'Student',
          email: u.email || '',
          phone: u.phone || '',
          userDoc: u
        });
      }
    });

    // Group attempts by stable canonical student ID
    const groupedByStudent = new Map();
    for (const result of rawResults) {
      const sIdStr = result.studentId ? result.studentId.toString() : '';
      const canonicalId = canonicalMap.get(sIdStr) || sIdStr;

      if (!groupedByStudent.has(canonicalId)) {
        groupedByStudent.set(canonicalId, []);
      }
      groupedByStudent.get(canonicalId).push(result);
    }

    const studentsAttended = groupedByStudent.size;
    const total = studentsAttended;

    // Build student summary rows with nested attempts history
    const sortByParam = (req.query.sortBy || req.query.sort || '').toLowerCase().trim();
    const isDateSort = sortByParam === 'date' || sortByParam === 'createdat' || sortByParam === 'recent' || sortByParam === 'latest';

    const studentSummaries = [];

    for (const [canonicalId, studentRawAttempts] of groupedByStudent.entries()) {
      const info = studentInfoMap.get(canonicalId) || {
        studentId: canonicalId,
        name: 'Student',
        email: '',
        phone: ''
      };

      // Sort student attempts chronologically ascending
      studentRawAttempts.sort((a, b) => {
        const aNum = typeof a.attemptNumber === 'number' ? a.attemptNumber : 0;
        const bNum = typeof b.attemptNumber === 'number' ? b.attemptNumber : 0;
        if (aNum !== bNum && aNum > 0 && bNum > 0) return aNum - bNum;
        const aTime = new Date(a.createdAt || a.updatedAt || 0).getTime();
        const bTime = new Date(b.createdAt || b.updatedAt || 0).getTime();
        return aTime - bTime;
      });

      const formattedAttempts = studentRawAttempts.map((att, idx) => {
        const attNum = (typeof att.attemptNumber === 'number' && att.attemptNumber > 0)
          ? att.attemptNumber
          : (idx + 1);
        const score = typeof att.score === 'number' ? att.score : 0;
        const totalMarks = (typeof att.totalMarks === 'number' && att.totalMarks > 0)
          ? att.totalMarks
          : defaultTotalMarks;
        const percentage = typeof att.percentage === 'number'
          ? att.percentage
          : (totalMarks > 0 ? Math.round((score / totalMarks) * 10000) / 100 : 0);
        const correct = typeof att.totalCorrect === 'number' ? att.totalCorrect : 0;
        const wrong = typeof att.totalWrong === 'number' ? att.totalWrong : 0;
        const unanswered = typeof att.unansweredQuestions === 'number' ? att.unansweredQuestions : 0;
        const totalAttempted = typeof att.totalAttempted === 'number' ? att.totalAttempted : (correct + wrong);
        const submittedAt = att.createdAt ? new Date(att.createdAt).toISOString() : null;

        return {
          _id: att._id ? att._id.toString() : '',
          id: att._id ? att._id.toString() : '',
          resultId: att._id ? att._id.toString() : '',
          examId: exam._id.toString(),
          studentId: canonicalId,
          attemptNumber: attNum,
          attempt: attNum,
          score,
          marksObtained: score,
          totalScore: score,
          totalMarks,
          maxMarks: totalMarks,
          percentage,
          totalAttempted,
          attempted: totalAttempted,
          questionsAttempted: totalAttempted,
          correct,
          totalCorrect: correct,
          correctAnswers: correct,
          wrong,
          totalWrong: wrong,
          wrongAnswers: wrong,
          unanswered,
          totalUnanswered: unanswered,
          unansweredQuestions: unanswered,
          positiveMarks: typeof att.positiveMarks === 'number' ? att.positiveMarks : 0,
          negativeMarks: typeof att.negativeMarks === 'number' ? att.negativeMarks : 0,
          status: att.status || 'Completed',
          attemptStatus: att.status || 'Completed',
          submittedAt,
          submitted_at: submittedAt,
          submittedDate: submittedAt,
          createdAt: submittedAt
        };
      });

      const totalAttemptsForStudent = formattedAttempts.length;
      const bestScoreForStudent = Math.max(...formattedAttempts.map((a) => a.score));

      // Identify best attempt (highest score, tie-break to latest)
      let bestAttempt = formattedAttempts[0];
      for (const a of formattedAttempts) {
        if (a.score >= bestAttempt.score) {
          bestAttempt = a;
        }
      }

      // Identify latest attempt
      const latestAttempt = formattedAttempts[formattedAttempts.length - 1];
      const latestScoreForStudent = latestAttempt ? latestAttempt.score : 0;

      // Select primary attempt for summary entry
      const primaryAttempt = isDateSort ? latestAttempt : bestAttempt;

      studentSummaries.push({
        _id: primaryAttempt._id,
        id: primaryAttempt.id,
        resultId: primaryAttempt.resultId,
        examId: exam._id.toString(),
        studentId: canonicalId,
        studentName: info.name,
        studentEmail: info.email,
        name: info.name,
        email: info.email,
        student: {
          _id: canonicalId,
          id: canonicalId,
          name: info.name,
          email: info.email,
          phone: info.phone
        },
        attemptNumber: totalAttemptsForStudent,
        attempts: formattedAttempts,
        attemptHistory: formattedAttempts,
        history: formattedAttempts,
        totalAttempts: totalAttemptsForStudent,
        attemptsCount: totalAttemptsForStudent,
        bestScore: bestScoreForStudent,
        latestScore: latestScoreForStudent,
        bestAttempt,
        latestAttempt,
        score: primaryAttempt.score,
        marksObtained: primaryAttempt.marksObtained,
        totalScore: primaryAttempt.totalScore,
        totalMarks: primaryAttempt.totalMarks,
        maxMarks: primaryAttempt.maxMarks,
        percentage: primaryAttempt.percentage,
        totalAttempted: primaryAttempt.totalAttempted,
        attempted: primaryAttempt.attempted,
        questionsAttempted: primaryAttempt.questionsAttempted,
        correct: primaryAttempt.correct,
        totalCorrect: primaryAttempt.totalCorrect,
        correctAnswers: primaryAttempt.correctAnswers,
        wrong: primaryAttempt.wrong,
        totalWrong: primaryAttempt.totalWrong,
        wrongAnswers: primaryAttempt.wrongAnswers,
        unanswered: primaryAttempt.unanswered,
        totalUnanswered: primaryAttempt.totalUnanswered,
        unansweredQuestions: primaryAttempt.unansweredQuestions,
        positiveMarks: primaryAttempt.positiveMarks,
        negativeMarks: primaryAttempt.negativeMarks,
        attemptStatus: primaryAttempt.status,
        status: primaryAttempt.status,
        submittedAt: primaryAttempt.submittedAt,
        submitted_at: primaryAttempt.submitted_at,
        submittedDate: primaryAttempt.submittedDate,
        createdAt: primaryAttempt.createdAt
      });
    }

    // Sort student summaries
    const sortOrderParam = (req.query.order || req.query.sortOrder || 'desc').toLowerCase().trim();
    const isAsc = sortOrderParam === 'asc' || sortOrderParam === '1';

    studentSummaries.sort((a, b) => {
      if (sortByParam === 'name' || sortByParam === 'studentname') {
        const cmp = (a.studentName || '').localeCompare(b.studentName || '');
        return isAsc ? cmp : -cmp;
      }
      if (sortByParam === 'attempts' || sortByParam === 'totalattempts') {
        const cmp = a.totalAttempts - b.totalAttempts;
        return isAsc ? cmp : -cmp;
      }
      if (isDateSort) {
        const aTime = new Date(a.submittedAt || 0).getTime();
        const bTime = new Date(b.submittedAt || 0).getTime();
        return isAsc ? aTime - bTime : bTime - aTime;
      }
      // Default: sort by score descending, tie-break by submission time descending
      if (b.score !== a.score) {
        return isAsc ? a.score - b.score : b.score - a.score;
      }
      const aTime = new Date(a.submittedAt || 0).getTime();
      const bTime = new Date(b.submittedAt || 0).getTime();
      return bTime - aTime;
    });

    // Handle direct CSV export request if requested
    if (req.query?.format === 'csv' || req.query?.export === 'csv' || (req.headers && typeof req.headers.accept === 'string' && req.headers.accept.includes('text/csv'))) {
      const isDetailed = req.query.detailed === 'true' || req.query.export === 'detailed';
      const headers = isDetailed
        ? ['Exam Name', 'Exam Type', 'Student Name', 'Email', 'Attempt Number', 'Score', 'Percentage', 'Correct', 'Wrong', 'Unanswered', 'Status', 'Submitted Date']
        : ['Exam Name', 'Exam Type', 'Student Name', 'Email', 'Score', 'Percentage', 'Correct', 'Wrong', 'Unanswered', 'Total Attempts', 'Status', 'Submitted Date'];

      const csvRows = [headers.join(',')];
      const examTitle = (exam.title || 'Exam').replace(/"/g, '""');
      const examType = exam.testType === 'course_test' ? 'Course Test' : 'Grand Mock Test';

      if (isDetailed) {
        for (const student of studentSummaries) {
          for (const att of student.attempts) {
            csvRows.push([
              `"${examTitle}"`,
              `"${examType}"`,
              `"${(student.studentName || '').replace(/"/g, '""')}"`,
              `"${(student.studentEmail || '').replace(/"/g, '""')}"`,
              att.attemptNumber,
              `"${att.score} / ${att.totalMarks}"`,
              `"${att.percentage}%"`,
              att.correct,
              att.wrong,
              att.unanswered,
              `"${att.status}"`,
              `"${att.submittedAt || ''}"`
            ].join(','));
          }
        }
      } else {
        for (const student of studentSummaries) {
          csvRows.push([
            `"${examTitle}"`,
            `"${examType}"`,
            `"${(student.studentName || '').replace(/"/g, '""')}"`,
            `"${(student.studentEmail || '').replace(/"/g, '""')}"`,
            `"${student.score} / ${student.totalMarks}"`,
            `"${student.percentage}%"`,
            student.correct,
            student.wrong,
            student.unanswered,
            student.totalAttempts,
            `"${student.status}"`,
            `"${student.submittedAt || ''}"`
          ].join(','));
        }
      }

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="Exam_Results_${(exam.title || 'Exam').replace(/[^a-zA-Z0-9_-]/g, '_')}.csv"`);
      return res.status(200).send(csvRows.join('\r\n'));
    }

    // Paginate grouped student summaries
    const paginatedStudents = studentSummaries.slice(skip, skip + limit);
    const pagination = buildPaginationResponse(total, page, limit);

    return res.status(200).json({
      success: true,
      message: 'Exam results retrieved successfully',
      data: paginatedStudents,
      results: paginatedStudents,
      pagination,
      total,
      studentsAttended,
      totalAttempts,
      totalQuestions: exam.totalQuestions || (Array.isArray(exam.questions) ? exam.questions.length : 0),
      durationMinutes: exam.durationMinutes || 0
    });
  } catch (error) {
    console.error('Error fetching admin exam results:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve exam results.',
      error: error.message
    });
  }
}

const deleteExam = deleteGrandMockExam;
const createExam = createGrandMockExam;
const saveGrandMock = createGrandMockExam;
const getExamById = getGrandMockById;

module.exports = {
  extractMCQs,
  getExtractionJobStatus,
  acquireExtractionLock,
  releaseExtractionLock,
  getExtractionLockState,
  createGrandMockExam,
  createExam,
  saveGrandMock,
  getAllGrandMocks,
  getGrandMockById,
  getExamById,
  updateGrandMockExam,
  deleteGrandMockExam,
  deleteExam,
  addQuestionToExam,
  updateQuestionInExam,
  reviewExamQuestion,
  deleteQuestionFromExam,
  getAdminExamResults,
  validateAndSanitizeQuestion,
  validateAndSanitizeQuestions,
  normalizeTestType,
  parseRawTextToMCQs,
  parseMCQText: parseRawTextToMCQs // Exported for test verification
};

