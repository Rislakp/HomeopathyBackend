const express = require('express');
const router = express.Router();
const courseController = require('../controllers/courseController');
const batchController = require('../controllers/batchController');
const recordingController = require('../controllers/recordingController');
const { requireAdmin } = require('../middleware/rbac');
const upload = require('../middleware/upload');
const { handleUploadError, processUploadsToCloudinary } = upload;

// Helper wrapper for file uploads with Cloudinary processing and error handling

const handleUpload = (req, res, next) => {
  upload.any()(req, res, (err) => {
    if (err) {
      return handleUploadError(err, req, res, next);
    }
    return processUploadsToCloudinary(req, res, next);
  });
};

// All admin course routes require admin privileges

 router.use(requireAdmin);

// ==========================================
// COURSE MANAGEMENT CRUD
// ==========================================

router.get('/', courseController.getCourses);
router.get('/enrollment-counts', courseController.getEnrollmentCounts);
// Batch module retrieval for the Course Test builder: ?courseIds=A&courseIds=B
router.get('/modules', courseController.getModules);

router.post('/', handleUpload, courseController.createCourse);
router.get('/:sourceCourseId/batch-template', batchController.getBatchTemplate);
router.post('/:sourceCourseId/clone', batchController.cloneCourseAsBatch);
router.patch('/:courseId/publish', batchController.publishCourseBatch);
router.patch('/:courseId/modules/:moduleId/access', batchController.updateModuleAccess);
router.patch('/:courseId/modules/:moduleId/lessons/:lessonId/access', batchController.updateLessonAccess);
router.get('/:id', courseController.getCourseById);
router.put('/:id', handleUpload, courseController.updateCourse);
router.delete('/:id', courseController.deleteCourse);

// ==========================================
// MODULE MANAGEMENT CRUD
// ==========================================
router.get('/:courseId/modules', courseController.getModules);
router.post('/:courseId/modules', courseController.addModule);
router.put('/:courseId/modules/:moduleId', courseController.updateModule);
router.delete('/:courseId/modules/:moduleId', courseController.deleteModule);

// ==========================================
// LESSON MANAGEMENT CRUD
// ==========================================
router.get('/:courseId/modules/:moduleId/lessons', courseController.getLessonsByModule);
router.post('/:courseId/modules/:moduleId/lessons', handleUpload, courseController.addLesson);
router.put('/:courseId/modules/:moduleId/lessons/:lessonId', handleUpload, courseController.updateLesson);
router.delete('/:courseId/modules/:moduleId/lessons/:lessonId', courseController.deleteLesson);

// ==========================================
// RECORDING MANAGEMENT CRUD
// ==========================================
router.get('/live-records', recordingController.getLiveRecords);
router.post(
  '/:courseId/modules/:moduleId/lessons/:lessonId/recordings',
  handleUpload,
  recordingController.uploadRecording
);

module.exports = router;
