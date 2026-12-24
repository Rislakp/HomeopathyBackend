const mongoose = require('mongoose');
const unaniExamService = require('../services/unaniExam.service');
const {
  validateUnaniExamCreateOrUpdate,
  validateUnaniQuestion,
  validateUnaniQuestionsList,
} = require('../validators/unaniExam.validator');

/**
 * POST /api/unani-exams
 * Create a new Unani exam (Admin only)
 */
async function createExam(req, res) {
  try {
    const validation = validateUnaniExamCreateOrUpdate(req.body, false);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error',
        errors: validation.errors,
      });
    }

    const payload = validation.questions !== undefined
      ? { ...req.body, questions: validation.questions }
      : req.body;
    const exam = await unaniExamService.createExam(payload);
    return res.status(201).json({
      success: true,
      message: 'Unani exam created successfully.',
      data: exam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to create Unani exam.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams
 * Get list of all Unani exams
 */
async function getAllExams(req, res) {
  try {
    const { page = 1, limit = 20, search = '', status = '' } = req.query;
    const parsedPage = Number(page);
    const parsedLimit = Number(limit);
    if (!Number.isInteger(parsedPage) || parsedPage < 1 || !Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      return res.status(400).json({ success: false, message: 'page must be >= 1 and limit must be an integer between 1 and 100' });
    }
    const result = await unaniExamService.getAllExams({ page: parsedPage, limit: parsedLimit, search, status });
    return res.status(200).json({
      success: true,
      count: result.exams.length,
      data: result.exams,
      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / result.limit),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exams.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:id
 * Get single Unani exam by ID
 */
async function getExamById(req, res) {
  try {
    const exam = await unaniExamService.getExamById(req.params.id);
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }
    return res.status(200).json({
      success: true,
      data: exam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam details.',
      error: error.message,
    });
  }
}

/**
 * PUT /api/unani-exams/:id
 * Update Unani exam by ID (Admin only)
 */
async function updateExam(req, res) {
  try {
    const validation = validateUnaniExamCreateOrUpdate(req.body, true);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error',
        errors: validation.errors,
      });
    }

    const payload = validation.questions !== undefined
      ? { ...req.body, questions: validation.questions }
      : req.body;
    const updatedExam = await unaniExamService.updateExam(req.params.id, payload);
    if (!updatedExam) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani exam updated successfully.',
      data: updatedExam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update Unani exam.',
      error: error.message,
    });
  }
}

/**
 * DELETE /api/unani-exams/:id
 * Delete Unani exam by ID (Admin only)
 */
async function deleteExam(req, res) {
  try {
    const deletedExam = await unaniExamService.deleteExam(req.params.id);
    if (!deletedExam) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani exam deleted successfully.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete Unani exam.',
      error: error.message,
    });
  }
}

/**
 * POST /api/unani-exams/:examId/questions
 * Add question to Unani exam (Admin only)
 */
async function addQuestion(req, res) {
  try {
    const validation = validateUnaniQuestion(req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error',
        errors: validation.errors,
      });
    }

    const updatedExam = await unaniExamService.addQuestion(req.params.examId, validation.question || req.body);
    if (!updatedExam) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Question added successfully.',
      data: updatedExam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to add question to Unani exam.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:examId/questions
 * Get questions for an Unani exam
 */
async function getQuestions(req, res) {
  try {
    const isStudent = req.user && (req.user.role || '').toLowerCase() === 'student';
    const questions = await unaniExamService.getQuestions(req.params.examId, isStudent);

    if (!questions) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      count: questions.length,
      data: questions,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch questions for Unani exam.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:examId/questions/:questionId
 * Get single question from Unani exam
 */
async function getQuestionById(req, res) {
  try {
    const question = await unaniExamService.getQuestionById(req.params.examId, req.params.questionId);
    if (!question) {
      return res.status(404).json({
        success: false,
        message: 'Question or Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: question,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch question.',
      error: error.message,
    });
  }
}

/**
 * PUT /api/unani-exams/:examId/questions/:questionId
 * Update question in Unani exam (Admin only)
 */
async function updateQuestion(req, res) {
  try {
    const validation = validateUnaniQuestion(req.body);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error',
        errors: validation.errors,
      });
    }

    const updatedExam = await unaniExamService.updateQuestion(
      req.params.examId,
      req.params.questionId,
      validation.question || req.body
    );
    if (!updatedExam) {
      return res.status(404).json({
        success: false,
        message: 'Question or Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Question updated successfully.',
      data: updatedExam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update question.',
      error: error.message,
    });
  }
}

/**
 * DELETE /api/unani-exams/:examId/questions/:questionId
 * Delete question from Unani exam (Admin only)
 */
async function deleteQuestion(req, res) {
  try {
    const updatedExam = await unaniExamService.deleteQuestion(req.params.examId, req.params.questionId);
    if (!updatedExam) {
      return res.status(404).json({
        success: false,
        message: 'Question or Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Question deleted successfully.',
      data: updatedExam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete question.',
      error: error.message,
    });
  }
}

/**
 * POST /api/unani-exams/:examId/questions/bulk
 * Bulk add questions to Unani exam (Admin only)
 */
async function addQuestionsBulk(req, res) {
  try {
    const questionsList = req.body.questions || req.body;
    if (!Array.isArray(questionsList) || questionsList.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Questions array is required for bulk creation.',
      });
    }

    const validation = validateUnaniQuestionsList(questionsList);
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        message: 'Validation Error',
        errors: validation.errors,
      });
    }

    const updatedExam = await unaniExamService.addQuestionsBulk(req.params.examId, validation.questions);
    if (!updatedExam) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Questions added in bulk successfully.',
      data: updatedExam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to bulk add questions to Unani exam.',
      error: error.message,
    });
  }
}

/**
 * POST /api/unani-exams/:examId/start
 * Start Unani exam (Student)
 */
async function startExam(req, res) {
  try {
    const testData = await unaniExamService.startExam(req.params.examId, req.user);
    if (!testData) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found.',
      });
    }

    if (testData.error) {
      return res.status(403).json({
        success: false,
        message: testData.error,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani exam started successfully.',
      data: testData,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to start Unani exam.',
      error: error.message,
    });
  }
}

/**
 * POST /api/unani-exams/:examId/submit
 * Submit Unani exam answers (Student)
 */
async function submitExam(req, res) {
  try {
    const result = await unaniExamService.submitExam(req.params.examId, req.user, req.body);
    if (result.error) {
      return res.status(400).json({
        success: false,
        message: result.error,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani exam submitted successfully.',
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to submit Unani exam.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:examId/results
 * Get results for Unani exam
 */
async function getResults(req, res) {
  try {
    const results = await unaniExamService.getResults(req.params.examId, req.user);
    return res.status(200).json({
      success: true,
      count: results.length,
      data: results,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam results.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:examId/results/:resultId
 * Get specific Unani exam result by ID
 */
async function getResultById(req, res) {
  try {
    const result = await unaniExamService.getResultById(req.params.examId, req.params.resultId, req.user);
    if (!result) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam result not found.',
      });
    }

    if (result.mismatchedExam) {
      return res.status(400).json({
        success: false,
        message: result.message || 'Result does not belong to the specified exam.',
      });
    }

    if (result.forbidden) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: You are not authorized to view another student's exam result.",
      });
    }

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam result.',
      error: error.message,
    });
  }
}

/**
/**
 * GET /api/unani-exams/history
 * Fetch all uploaded/created Unani Grand Mock Tests for the Admin Portal
 */
async function getUnaniTestHistory(req, res) {
  try {
    const { page, limit, search } = req.query;
    const historyData = await unaniExamService.getUnaniTestHistory({ page, limit, search });
    return res.status(200).json({
      success: true,
      data: {
        tests: historyData.tests,
        total: historyData.total,
        page: historyData.page,
        limit: historyData.limit,
        totalPages: Math.ceil(historyData.total / historyData.limit),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani test history.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/history/:examId
 * Open the "View" page for one Unani Grand Mock Test
 */
async function getUnaniTestHistoryById(req, res) {
  try {
    const exam = await unaniExamService.getUnaniTestHistoryById(req.params.examId);
    if (!exam) {
      return res.status(404).json({
        success: false,
        message: 'Unani Grand Mock Test not found.',
      });
    }
    return res.status(200).json({
      success: true,
      data: exam,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani test details.',
      error: error.message,
    });
  }
}

/**
 * DELETE /api/unani-exams/history/:examId
 * Delete an Unani Grand Mock Test from Admin Test History
 */
async function deleteUnaniTest(req, res) {
  try {
    const deleted = await unaniExamService.deleteUnaniTest(req.params.examId);
    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: 'Unani Grand Mock Test not found.',
      });
    }
    return res.status(200).json({
      success: true,
      message: 'Unani Grand Mock Test deleted successfully',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete Unani test.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:examId/rank
 * Return the rank / leaderboard for ONE Unani Grand Mock Test
 */
async function getRank(req, res) {
  try {
    const rankData = await unaniExamService.getRank(req.params.examId);
    if (!rankData) {
      return res.status(404).json({
        success: false,
        message: 'Unani Grand Mock Test not found.',
      });
    }
    return res.status(200).json({
      success: true,
      data: rankData,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam rankings.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/:examId/history
 * Get Unani exam history
 */
async function getHistory(req, res) {
  try {
    const history = await unaniExamService.getHistory(req.params.examId, req.user);
    return res.status(200).json({
      success: true,
      count: history.length,
      data: history,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam history.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/student
 * Fetch available Unani exams for student
 */
async function getStudentAvailableExams(req, res) {
  try {
    const exams = await unaniExamService.getStudentAvailableExams(req.user);
    return res.status(200).json({
      success: true,
      count: exams.length,
      data: exams,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch available Unani exams.',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/student/:examId
 * Fetch Unani exam details & questions for student (with NO answer keys)
 */
async function getStudentExamById(req, res) {
  try {
    const result = await unaniExamService.getStudentExamById(req.params.examId, req.user);
    if (result.notFound) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found',
      });
    }

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam details.',
      error: error.message,
    });
  }
}

/**
 * POST /api/unani-exams/student/:examId/submit
 * Submit student Unani exam answers
 */
async function submitStudentExam(req, res) {
  try {
    const result = await unaniExamService.submitStudentExam(req.params.examId, req.user, req.body);
    if (result.notFound) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam not found',
      });
    }

    if (result.unauthenticated) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required',
      });
    }

    if (result.conflict) {
      return res.status(409).json({
        success: false,
        message: 'You have already submitted this exam',
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Unani exam submitted successfully',
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to submit Unani exam',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/student/:examId/result
 * Fetch student's own exam result after submission
 */
async function getStudentResultByExam(req, res) {
  try {
    const resultId = req.query?.resultId || req.params?.resultId;
    const result = await unaniExamService.getStudentResultByExam(req.params.examId, req.user, resultId);
    if (result.notFound) {
      return res.status(404).json({
        success: false,
        message: 'Unani exam result not found',
      });
    }

    if (result.unauthenticated) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required',
      });
    }

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani exam result.',
      error: error.message,
    });
  }
}

/**
 * PUT/POST /api/unani-exams/:examId/rank-image
 * Update Unani Rank Student Profile Image
 */
async function updateRankImage(req, res) {
  try {
    const { examId } = req.params;
    const studentId = (req.body && req.body.studentId) || (req.query && req.query.studentId);
    const finalUrl = (req.body && (req.body.imageUrl || req.body.profileImage || req.body.avatar)) || '';

    const result = await unaniExamService.updateRankImage(examId, studentId, finalUrl);
    if (result.error) {
      return res.status(result.status || 400).json({
        success: false,
        message: result.error,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani rank student profile image updated successfully',
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update Unani rank student profile image',
      error: error.message,
    });
  }
}

/**
 * DELETE /api/unani-exams/:examId/rank-image
 * Delete Unani Rank Student Profile Image
 */
async function deleteRankImage(req, res) {
  try {
    const { examId } = req.params;
    const studentId = (req.body && req.body.studentId) || (req.query && req.query.studentId);

    const result = await unaniExamService.deleteRankImage(examId, studentId);
    if (result.error) {
      return res.status(result.status || 400).json({
        success: false,
        message: result.error,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani rank student profile image removed successfully',
      data: result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to delete Unani rank student profile image',
      error: error.message,
    });
  }
}

/**
 * GET /api/unani-exams/student/:examId/answer-key
 * GET /api/unani-exams/:examId/answer-key
 * GET /api/unani-exams/:examId/results/:resultId/answer-key
 * Retrieve Answer Key (Student completed attempt or Admin master/evaluation)
 */
async function getAnswerKey(req, res) {
  try {
    const examId = req.params.examId || req.params.id;
    const resultId = req.params.resultId || req.query?.resultId || req.body?.resultId;
    const userRole = String(req.user?.role || '').toLowerCase().trim();
    const isAdmin = ['admin', 'superadmin'].includes(userRole);

    let result;
    if (isAdmin) {
      result = await unaniExamService.getAdminExamAnswerKey(examId, req.user, {
        resultId,
        studentId: req.query.studentId,
      });
    } else {
      result = await unaniExamService.getStudentExamAnswerKey(examId, req.user, resultId);
    }

    if (result.notFound) {
      return res.status(404).json({
        success: false,
        message: result.message || 'Unani exam or result not found.',
      });
    }

    if (result.forbidden) {
      return res.status(403).json({
        success: false,
        message: result.message || 'Forbidden: Access to this answer key is restricted.',
      });
    }

    if (result.unauthenticated) {
      return res.status(401).json({
        success: false,
        message: result.message || 'Unauthorized: Student identity could not be resolved.',
      });
    }

    return res.status(200).json({
      success: true,
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve Unani answer key.',
      error: error.message,
    });
  }
}

/**
 * GET/POST /api/unani-exams/student/:examId/answer-key/download
 * GET/POST /api/unani-exams/:examId/answer-key/download
 * GET/POST /api/unani-exams/:examId/results/:resultId/answer-key/download
 * Generate and download watermarked PDF answer key for Unani exam
 */
async function downloadAnswerKeyPDF(req, res) {
  try {
    const examId = req.params.examId || req.params.id;
    const resultId = req.params.resultId || req.query?.resultId || req.body?.resultId;
    const userRole = String(req.user?.role || '').toLowerCase().trim();
    const isAdmin = ['admin', 'superadmin'].includes(userRole);

    let authResult;
    if (isAdmin) {
      authResult = await unaniExamService.getAdminExamAnswerKey(examId, req.user, {
        resultId,
        studentId: req.query.studentId || req.body?.studentId,
      });
    } else {
      authResult = await unaniExamService.getStudentExamAnswerKey(examId, req.user, resultId);
    }

    if (authResult.notFound) {
      return res.status(404).json({
        success: false,
        message: authResult.message || 'Unani exam or result not found.',
      });
    }

    if (authResult.forbidden) {
      return res.status(403).json({
        success: false,
        message: authResult.message || 'Forbidden: A completed attempt is required to download this answer key.',
      });
    }

    if (authResult.unauthenticated) {
      return res.status(401).json({
        success: false,
        message: authResult.message || 'Unauthorized: Student identity could not be resolved.',
      });
    }

    const { exam, result } = authResult;

    // Resolve user details for watermark/header
    let userDetails = {
      id: req.user ? (req.user.id || req.user.userId || req.user.studentId) : null,
      name: req.user ? req.user.name : null,
      email: req.user ? req.user.email : null,
      role: req.user ? req.user.role : 'student',
    };

    if (!userDetails.name || !userDetails.email) {
      let StudentModel;
      let UserModel;
      try { StudentModel = require('../../../../models/Student'); } catch (e) {}
      try { UserModel = require('../../../../models/User'); } catch (e) {}

      if (userDetails.id) {
        let uDoc = null;
        if (StudentModel && mongoose.Types.ObjectId.isValid(userDetails.id)) {
          uDoc = await StudentModel.findById(userDetails.id).lean();
        }
        if (!uDoc && UserModel && mongoose.Types.ObjectId.isValid(userDetails.id)) {
          uDoc = await UserModel.findById(userDetails.id).lean();
        }
        if (uDoc) {
          userDetails.name = userDetails.name || uDoc.name;
          userDetails.email = userDetails.email || uDoc.email;
        }
      }
    }

    userDetails.name = userDetails.name || 'Student';
    userDetails.email = userDetails.email || 'N/A';
    userDetails.id = userDetails.id || 'N/A';

    const pdfBuffer = await unaniExamService.generateUnaniAnswerKeyPDF(exam, userDetails, result);

    const safeTitle = (exam.title || 'unani_exam').toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const filename = `unani-${safeTitle}-answer-key.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    return res.status(200).send(pdfBuffer);
  } catch (error) {
    console.error('Error generating Unani watermarked answer key PDF:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate watermarked answer key PDF.',
      error: error.message,
    });
  }
}

/**
 * PUT /api/unani-exams/:examId/answer-key
 * PATCH /api/unani-exams/:examId/answer-key
 * Bulk update/manage question answer keys for an Unani exam (Admin only)
 */
async function updateAnswerKey(req, res) {
  try {
    const examId = req.params.examId || req.params.id;
    const result = await unaniExamService.updateExamAnswerKey(examId, req.body);

    if (result.error) {
      return res.status(result.status || 400).json({
        success: false,
        message: result.error,
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Unani exam answer key updated successfully.',
      updatedCount: result.updatedCount,
      totalQuestions: result.totalQuestions,
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to update Unani exam answer key.',
      error: error.message,
    });
  }
}


/**
 * GET /api/unani-exams/student/:examId/eligibility
 * Check reattempt eligibility for an Unani exam
 */
async function checkReattemptEligibility(req, res) {
  try {
    const result = await unaniExamService.checkReattemptEligibility(req.params.examId, req.user);
    if (result.notFound) {
      return res.status(404).json({
        success: false,
        eligible: false,
        message: result.message || 'Unani exam not found',
        reason: result.message || 'Unani exam not found',
      });
    }
    if (result.unauthorized) {
      return res.status(401).json({
        success: false,
        eligible: false,
        message: result.message || 'Unauthorized',
        reason: result.message || 'Unauthorized',
      });
    }

    return res.status(200).json({
      success: true,
      ...result,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      eligible: false,
      message: 'Failed to check Unani exam eligibility.',
      reason: error.message,
    });
  }
}


/**
 * GET /api/unani-exams/student/results
 * GET /api/unani-exams/student/:examId/results
 * GET /api/unani-exams/student/:examId/history
 * Fetch student Unani result history (all attempts)
 */
async function getStudentResultHistory(req, res) {
  try {
    const examId = req.params.examId || req.query.examId;
    const result = await unaniExamService.getStudentResultHistory(req.user, { examId });

    if (result.unauthenticated) {
      return res.status(401).json({
        success: false,
        message: result.message || 'Authentication required.',
      });
    }

    if (result.notFound) {
      return res.status(404).json({
        success: false,
        message: result.message || 'Unani exam not found.',
      });
    }

    return res.status(200).json({
      success: true,
      count: result.count,
      data: result.data,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch Unani result history.',
      error: error.message,
    });
  }
}

module.exports = {
  createExam,
  getAllExams,
  getExamById,
  updateExam,
  deleteExam,
  addQuestion,
  getQuestions,
  getQuestionById,
  updateQuestion,
  deleteQuestion,
  addQuestionsBulk,
  startExam,
  submitExam,
  getResults,
  getResultById,
  getRank,
  getHistory,
  getUnaniTestHistory,
  getUnaniTestHistoryById,
  deleteUnaniTest,
  getStudentAvailableExams,
  getStudentExamById,
  submitStudentExam,
  getStudentResultByExam,
  getStudentResultHistory,
  updateRankImage,
  deleteRankImage,
  getAnswerKey,
  downloadAnswerKeyPDF,
  updateAnswerKey,
  checkReattemptEligibility,
};
