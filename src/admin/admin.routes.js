const express = require('express');
const multer = require('multer');
const router = express.Router();
const {
  extractMCQs,
  createGrandMockExam,
  getAllGrandMocks,
  getGrandMockById,
  updateGrandMockExam,
  deleteGrandMockExam,
  deleteExam,
  addQuestionToExam,
  updateQuestionInExam,
  reviewExamQuestion,
  deleteQuestionFromExam,
  getAdminExamResults,
} = require('./admin.controller');
const { requireAdmin } = require('../../middleware/rbac');

// Multer memory storage configuration for PDF upload
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  fileFilter: (req, file, cb) => {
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

// Admin Route: Create Grand Mock Exam
router.post('/api/exams/grand-mock', requireAdmin, createGrandMockExam);
router.post('/api/exams', requireAdmin, createGrandMockExam);

// Admin Route: Get Summary List of Grand Mock Exams
router.get('/api/exams/grand-mock', requireAdmin, getAllGrandMocks);
router.get('/api/exams', requireAdmin, getAllGrandMocks);
router.get('/api/admin/exams', requireAdmin, getAllGrandMocks);
router.get('/api/v1/admin/exams', requireAdmin, getAllGrandMocks);

// Admin Route: Get Single Grand Mock Exam with Questions
router.get('/api/exams/grand-mock/:id', requireAdmin, getGrandMockById);
router.get('/api/exams/:id', requireAdmin, getGrandMockById);

// Admin Route: Get exam student results
router.get('/api/v1/admin/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/admin/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/exams/:examId/results', requireAdmin, getAdminExamResults);
router.get('/api/v1/admin/exams/:id/results', requireAdmin, getAdminExamResults);
router.get('/api/admin/exams/:id/results', requireAdmin, getAdminExamResults);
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

// Admin Route: Delete Grand Mock Exam
router.delete('/api/exams/grand-mock/:id', requireAdmin, deleteGrandMockExam);
router.delete('/api/exams/:id', requireAdmin, deleteExam);

module.exports = router;

