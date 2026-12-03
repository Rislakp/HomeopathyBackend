const express = require('express');
const multer = require('multer');
const router = express.Router();
const {
  extractMCQs,
  getExtractionJobStatus,
  createGrandMockExam,
  getAllGrandMocks,
  getAdminExamResults,
  getGrandMockById,
  updateGrandMockExam,
  deleteGrandMockExam,
  deleteExam,
  addQuestionToExam,
  updateQuestionInExam,
  reviewExamQuestion,
  deleteQuestionFromExam,
} = require('../controllers/examController');
const { requireAdmin, requireRole } = require('../middleware/rbac');
const { downloadAnswerKey, getAnswerKey } = require('../src/student/answerKey.controller');

const requireAuthUser = requireRole('student', 'admin', 'superadmin');

// Configure multer to store uploaded files in memory
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  fileFilter: (req, file, cb) => {
    // Accept PDF, Images, CSV, XLSX, XLS plus DOCX/TXT extraction formats
    const name = file.originalname || '';
    const mime = (file.mimetype || '').toLowerCase().split(';')[0].trim();
    if (
      /\.(pdf|png|jpg|jpeg|webp|csv|xlsx|xls)$/i.test(name) ||
      /\.(docx|txt)$/i.test(name) ||
      mime === 'text/plain'
    ) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type.'), false);
    }
  },
  limits: {
    fileSize: 15 * 1024 * 1024, // 15MB limit
  },
});

// Admin Route: Extract MCQs from uploaded file
const handleExtractUpload = (req, res, next) => {
  upload.any()(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ success: false, message: `Multer Error: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ success: false, message: err.message });
    }
    next();
  });
};

router.post('/api/exams/extract-mcqs', requireAdmin, handleExtractUpload, extractMCQs);
router.get('/api/exams/extract-jobs/:jobId', requireAdmin, getExtractionJobStatus);

// Admin Route: Save verified exam document
router.post('/api/exams/grand-mock', requireAdmin, createGrandMockExam);
router.post('/api/exams', requireAdmin, createGrandMockExam);

// Endpoint to get all Grand Mock exams (Summary list)
router.get('/api/exams/grand-mock', requireAuthUser, getAllGrandMocks);
router.get('/api/exams', requireAuthUser, getAllGrandMocks);
router.get('/api/admin/exams', requireAuthUser, getAllGrandMocks);
router.get('/api/v1/exams/grand-mock', requireAuthUser, getAllGrandMocks);
router.get('/api/v1/exams', requireAuthUser, getAllGrandMocks);
router.get('/api/v1/admin/exams', requireAuthUser, getAllGrandMocks);

// Endpoint to get single Grand Mock exam details
router.get('/api/exams/grand-mock/:id', requireAuthUser, getGrandMockById);
router.get('/api/exams/:id', requireAuthUser, getGrandMockById);
router.get('/api/v1/exams/grand-mock/:id', requireAuthUser, getGrandMockById);
router.get('/api/v1/exams/:id', requireAuthUser, getGrandMockById);

// Admin Route: Get exam student results
router.get('/api/v1/admin/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/admin/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/v1/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/v1/admin/exams/:id/results', requireAdmin, getAdminExamResults);
router.get('/api/admin/exams/:id/results', requireAdmin, getAdminExamResults);
router.get('/api/v1/exams/:id/results', requireAdmin, getAdminExamResults);
router.get('/api/exams/:id/results', requireAdmin, getAdminExamResults);

// Admin Route: Update Grand Mock Exam
router.put('/api/exams/grand-mock/:id', requireAdmin, updateGrandMockExam);
router.put('/api/exams/:id', requireAdmin, updateGrandMockExam);

// Admin Routes: Granular Question operations
router.post('/api/exams/:id/questions', requireAdmin, addQuestionToExam);
router.post('/api/exams/grand-mock/:id/questions', requireAdmin, addQuestionToExam);

router.put('/api/exams/:id/questions/:questionId', requireAdmin, updateQuestionInExam);
router.put('/api/exams/grand-mock/:id/questions/:questionId', requireAdmin, updateQuestionInExam);

router.post('/api/exams/:id/questions/:questionId/review', requireAdmin, reviewExamQuestion);
router.patch('/api/exams/:id/questions/:questionId/review', requireAdmin, reviewExamQuestion);
router.post('/api/exams/grand-mock/:id/questions/:questionId/review', requireAdmin, reviewExamQuestion);
router.patch('/api/exams/grand-mock/:id/questions/:questionId/review', requireAdmin, reviewExamQuestion);

router.delete('/api/exams/:id/questions/:questionId', requireAdmin, deleteQuestionFromExam);
router.delete('/api/exams/grand-mock/:id/questions/:questionId', requireAdmin, deleteQuestionFromExam);

// Endpoints to get answer key JSON
router.get('/api/exams/:id/answer-key', requireAuthUser, getAnswerKey);
router.get('/api/exams/grand-mock/:id/answer-key', requireAuthUser, getAnswerKey);
router.get('/api/exams/:id/results/:resultId/answer-key', requireAuthUser, getAnswerKey);

// Endpoint to download watermarked answer key PDF
router.get('/api/exams/:id/answer-key/download', requireAuthUser, downloadAnswerKey);
router.post('/api/exams/:id/answer-key/download', requireAuthUser, downloadAnswerKey);
router.get('/api/exams/grand-mock/:id/answer-key/download', requireAuthUser, downloadAnswerKey);
router.post('/api/exams/grand-mock/:id/answer-key/download', requireAuthUser, downloadAnswerKey);
router.get('/api/exams/:id/results/:resultId/answer-key/download', requireAuthUser, downloadAnswerKey);
router.post('/api/exams/:id/results/:resultId/answer-key/download', requireAuthUser, downloadAnswerKey);

// Route to delete exam by ID
router.delete('/api/exams/grand-mock/:id', requireAdmin, deleteGrandMockExam);
router.delete('/api/exams/:id', requireAdmin, deleteExam);

module.exports = router;

