const mongoose = require('mongoose');
const pdfParse = require('pdf-parse');
const Tesseract = require('tesseract.js');
const xlsx = require('xlsx');
const Exam = require('../../models/Exam');
const {
  getStudentCandidateIds,
  getStudentExamAttemptMap,
  computeExamAttemptMetrics
} = require('../../utils/examAttemptHelper');
const { resolveProfileImageUrl } = require('../../utils/s3MediaSigner');
const { signQuestion, signExamQuestions } = require('../../utils/signQuestionImages');
const { signImageForViewer } = require('../../utils/mediaImageProxy');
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
} = require('../../utils/examQuestionFormats');
const ExtractionSession = require('../../models/ExtractionSession');
try { require('../../models/Course'); } catch (e) {}

/**
 * Helper to resolve courseName and moduleName for an exam object (populated or plain).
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
          const CourseModel = mongoose.models.Course || require('../../models/Course');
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

/**
 * POST /api/exams/extract-mcqs
 * Extracts MCQs from uploaded PDF file buffer.
 */
async function extractMCQs(req, res) {
  try {
    const file = req.file || (req.files && req.files[0]);
    if (!file) {
      return res.status(400).json({ success: false, message: "No file uploaded." });
    }

    const { extractQuestionsFromPaper } = require('../../utils/questionPaperExtractor');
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
    const result = await extractQuestionsFromPaper(effectiveFile, { useAi });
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
      return res.status(422).json({
        success: false,
        message: 'No valid MCQs could be extracted from the uploaded file. Please ensure the file contains readable questions and options.',
        extractionSummary: result.extractionSummary,
        warnings: result.warnings,
      });
    }

    const provenance = await createExtractionProvenanceSession({
      questions: validExtracted,
      user: req.user,
      fileName: effectiveFile.originalname,
      ExtractionSession,
    });

    return res.status(200).json({
      success: true,
      message: `Successfully extracted ${provenance.questions.length} MCQs.`,
      extractionSessionId: provenance.extractionSessionId,
      questions: provenance.questions,
      extractionSummary: result.extractionSummary,
      warnings: result.warnings,
    });
  } catch (error) {
    console.error("Extraction Error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to extract questions from file.",
      error: error.message
    });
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

/**
 * POST /api/exams/grand-mock
 * Saves verified exam document to database.
 */
async function createGrandMockExam(req, res) {
  try {
    const {
      title,
      testType,
      courseId,
      moduleId,
      courseName,
      moduleName,
      marksPerQuestion,
      negativeMark,
      negativeMarks,
      negativeMarkPenalty,
      durationMinutes,
      totalQuestions,
      questions,
      status
    } = req.body;

    const finalStatus = normalizeExamStatus(status);
    if (!finalStatus) {
      return res.status(400).json({
        success: false,
        message: 'status must be either Draft or Published.'
      });
    }

    const sanitizedCourseId = (courseId !== undefined && courseId !== null && String(courseId).trim() !== '')
      ? String(courseId).trim()
      : null;

    let finalTestType;
    if (testType && typeof testType === 'string' && testType.trim()) {
      finalTestType = normalizeTestType(testType);
    } else if (sanitizedCourseId) {
      finalTestType = 'course_test';
    } else {
      finalTestType = 'grand_mock';
    }

    if (!title || marksPerQuestion === undefined || durationMinutes === undefined || totalQuestions === undefined || !questions) {
      return res.status(400).json({
        success: false,
        message: 'All fields (title, marksPerQuestion, durationMinutes, totalQuestions, questions) are required.'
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

    const sanitizedModuleId = (moduleId !== undefined && moduleId !== null && String(moduleId).trim() !== '')
      ? String(moduleId).trim()
      : null;

    let sanitizedCourseName = courseName ? String(courseName).trim() : null;
    let sanitizedModuleName = moduleName ? String(moduleName).trim() : null;

    if (sanitizedCourseId && (!sanitizedCourseName || !sanitizedModuleName)) {
      try {
        const isObjId = mongoose.Types.ObjectId.isValid(sanitizedCourseId);
        const CourseModel = mongoose.models.Course || require('../../models/Course');
        const foundCourse = await CourseModel.findOne({
          $or: [
            ...(isObjId ? [{ _id: sanitizedCourseId }] : []),
            { courseId: sanitizedCourseId }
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

    const newExam = await Exam.create({
      title: title.trim(),
      testType: finalTestType,
      status: finalStatus,
      courseId: sanitizedCourseId,
      moduleId: sanitizedModuleId,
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
      await Exam.deleteOne({ _id: newExam._id }).catch(() => {});
      return res.status(409).json({
        success: false,
        message: bindRes.error,
      });
    }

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
 * Admin screen 1: Fetch summary list without questions.
 * Optionally filters by ?testType=grand_mock or ?testType=course_test (handles query parameter variations gracefully).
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

    if (isGrandMockEndpoint || isExplicitGrandMock) {
      // Grand mock query without requiring courseId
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
    } else {
      // General endpoint (e.g. GET /api/exams - Admin test history listing):
      // Returns all tests including course tests and grand mocks!
      if (reqQuery.courseId && String(reqQuery.courseId).trim()) {
        filter.courseId = String(reqQuery.courseId).trim();
      } else {
        // Defensive exclusion: Normal test history must never return Unani exams
        filter.courseId = { $nin: ['unani', 'UNANI', 'Unani'] };
      }
    }

    const exams = await Exam.find(filter)
      .select('-questions')
      .sort({ createdAt: -1 })
      .lean();

    let countMap = {};
    try {
      const TestResult = mongoose.models.TestResult || require('../common/models/testResult.model');
      if (TestResult) {
        const examIds = exams.map(e => e._id);
        const attendanceCounts = await TestResult.aggregate([
          { $match: { examId: { $in: examIds } } },
          { $group: { _id: { examId: '$examId', studentId: '$studentId' } } },
          { $group: { _id: '$_id.examId', studentsAttended: { $sum: 1 } } }
        ]);
        attendanceCounts.forEach(item => {
          countMap[item._id.toString()] = item.studentsAttended;
        });
      }
    } catch (aggErr) {
      console.warn('[admin.controller.js] Failed to aggregate attendance counts:', aggErr.message);
    }

    // Batch resolve missing course and module metadata for all exams in ONE query
    const courseIdsToFetch = new Set();
    for (const exam of exams) {
      if (exam.courseId && !exam.courseName) {
        const raw = (typeof exam.courseId === 'object' && exam.courseId._id) ? exam.courseId._id.toString() : exam.courseId.toString();
        if (raw && raw !== 'null' && raw !== 'undefined') courseIdsToFetch.add(raw.trim());
      }
    }

    const courseMap = new Map();
    if (courseIdsToFetch.size > 0) {
      try {
        const CourseModel = mongoose.models.Course || require('../../models/Course');
        const objIds = [...courseIdsToFetch].filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
        const strIds = [...courseIdsToFetch];
        const foundCourses = await CourseModel.find({
          $or: [
            ...(objIds.length > 0 ? [{ _id: { $in: objIds } }] : []),
            { courseId: { $in: strIds } }
          ]
        }).select('courseId courseTitle title name modules').lean();

        for (const fc of foundCourses) {
          if (fc._id) courseMap.set(fc._id.toString(), fc);
          if (fc.courseId) courseMap.set(fc.courseId, fc);
        }
      } catch (err) {
        console.warn('[admin.controller.js] Batch course lookup notice:', err.message);
      }
    }

    const formattedExams = await Promise.all(exams.map(async (exam) => {
      let courseName = exam.courseName || null;
      let moduleName = exam.moduleName || null;

      const rawCourseId = exam.courseId ? (typeof exam.courseId === 'object' && exam.courseId._id ? exam.courseId._id.toString() : exam.courseId.toString()).trim() : '';
      const courseIdStr = (rawCourseId && rawCourseId !== 'null' && rawCourseId !== 'undefined') ? rawCourseId : null;
      const rawModuleId = exam.moduleId ? (typeof exam.moduleId === 'object' && exam.moduleId._id ? exam.moduleId._id.toString() : exam.moduleId.toString()).trim() : '';
      const moduleIdStr = (rawModuleId && rawModuleId !== 'null' && rawModuleId !== 'undefined') ? rawModuleId : null;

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
        status: metrics.status,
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
    }));

    return res.status(200).json({
      success: true,
      data: formattedExams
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
 * Admin screen 2: Fetch single test with full questions.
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

    const { courseName, moduleName } = await resolveCourseAndModuleNames(exam);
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

    const finalCourseName = courseName || exam.courseName || null;
    const finalModuleName = moduleName || exam.moduleName || null;
    const resolvedTotalQuestions = exam.totalQuestions !== undefined && exam.totalQuestions !== null
      ? exam.totalQuestions
      : (Array.isArray(exam.questions) ? exam.questions.length : 0);

    const candidateIds = req.user ? await getStudentCandidateIds(req.user) : [];
    const attemptMap = candidateIds.length > 0
      ? await getStudentExamAttemptMap(candidateIds, [exam._id])
      : new Map();
    const resultsForExam = attemptMap.get(exam._id.toString()) || [];
    const metrics = computeExamAttemptMetrics(exam, resultsForExam);

    const formattedQuestions = await Promise.all(
      (exam.questions || []).map(async (q) => signQuestionMediaLinks({
        ...q,
        questionType: q.questionType || 'standard_mcq',
        questionData: q.questionData || null,
        imageCaption: q.imageCaption || null,
        optionImages: q.optionImages || null,
      }, (url) => signImageForViewer(url, req.user)))
    );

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
      status: metrics.status,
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
 * PUT /api/exams/grand-mock/:id or /api/exams/:id
 * Admin: Update an existing Grand Mock Exam's metadata and/or questions.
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

    if (req.body.title !== undefined) updates.title = req.body.title.trim();
    if (req.body.status !== undefined) {
      const normalizedStatus = normalizeExamStatus(req.body.status, null);
      if (!normalizedStatus) {
        return res.status(400).json({ success: false, message: 'status must be either Draft or Published.' });
      }
      updates.status = normalizedStatus;
    }
    if (req.body.testType !== undefined && req.body.testType !== null && req.body.testType !== '') {
      updates.testType = normalizeTestType(req.body.testType);
    }
    if (req.body.courseId !== undefined) {
      updates.courseId = req.body.courseId && mongoose.Types.ObjectId.isValid(req.body.courseId) ? req.body.courseId : null;
    }
    if (req.body.moduleId !== undefined) {
      updates.moduleId = req.body.moduleId && mongoose.Types.ObjectId.isValid(req.body.moduleId) ? req.body.moduleId : null;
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
      const TestResult = mongoose.models.TestResult || require('../common/models/testResult.model');
      if (TestResult) {
        await TestResult.deleteMany({ examId: id });
      }
    } catch (cleanupError) {
      console.warn('[deleteExam] Could not clean up associated test results:', cleanupError.message);
    }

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

const deleteExam = deleteGrandMockExam;
const createExam = createGrandMockExam;
const saveGrandMock = createGrandMockExam;
const getExamById = getGrandMockById;

const { getAdminExamResults } = require('../../controllers/examController');

module.exports = {
  extractMCQs,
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
  validateAndSanitizeQuestions
};

