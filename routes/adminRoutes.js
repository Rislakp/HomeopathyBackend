const express = require('express');
const router = express.Router();
const {
  getAdminStudents,
  getPendingStudentQueries,
  getAdminStudentById,
  getAdminStudentResults,
  updateAdminStudent,
  deleteAdminStudent,
  approveStudent,
  rejectStudent,
} = require('../controllers/adminStudentController');
const { getDashboardStats, getRecentActivities } = require('../controllers/adminDashboardController');
const { getAdminHistory } = require('../controllers/adminHistoryController');
const { getAdminExamResults } = require('../controllers/examController');
const { updateUserRole, resetPassword } = require('../controllers/authController');
const { adminLogin, registerAdmin } = require('../controllers/adminAuthController');
const adminAuthMiddleware = require('../middleware/adminAuthMiddleware');

// ── Public Admin Auth Endpoints (strictly public, no JWT verification) ───────
router.post('/login', adminLogin);
router.post('/auth/login', adminLogin);
router.post('/register', registerAdmin);
router.post('/auth/register', registerAdmin);
router.post('/reset-password', resetPassword);
router.put('/reset-password', resetPassword);
router.patch('/reset-password', resetPassword);
// Note: update-password omitted here since it requires auth; typically handled in authRoutes.

// Protect all remaining routes in this router with Admin authentication middleware
router.use(adminAuthMiddleware);

// ── Admin Dashboard Statistics & Activities ─────────────────────────────────
router.get('/dashboard-stats', getDashboardStats);
router.get('/activities', getRecentActivities);
router.get('/history', getAdminHistory);

// ── Student list & details ──────────────────────────────────────────────────
router.get('/queries/students', getPendingStudentQueries);
router.get('/student-queries', getPendingStudentQueries);
router.get('/students', getAdminStudents);
router.get('/students/:id', getAdminStudentById);
router.get('/students/:id/results', getAdminStudentResults);

// ── Exam Results ────────────────────────────────────────────────────────────
/**
 * @route   GET /api/v1/admin/exams/:examId/results
 * @route   GET /api/admin/exams/:examId/results
 * @desc    Fetch paginated student results for a specific exam
 * @access  Private / Admin
 */
router.get('/exams/:examId/results', getAdminExamResults);
router.get('/exams/:id/results', getAdminExamResults);

// ── Approval / Status update (MUST be before the general /:id PUT) ──────────
/**
 * @route   PUT   /api/v1/admin/students/:id/approve
 * @route   PATCH /api/v1/admin/students/:id/approve
 * @desc    Approve, reject, suspend, or reset a student's accountStatus.
 *          Body: { accountStatus: 'Approved'|'Rejected'|'Suspended'|'Pending' }
 *          Omit body to default to Approved.
 * @access  Private / Admin
 */
router.put('/students/:id/approve', approveStudent);
router.patch('/students/:id/approve', approveStudent);
router.put('/students/:id/reject', rejectStudent);
router.patch('/students/:id/reject', rejectStudent);
router.put('/students/:id/status', approveStudent);
router.patch('/students/:id/status', approveStudent);

// ── Student CRUD ─────────────────────────────────────────────────────────────
router.put('/students/:id', updateAdminStudent);
router.patch('/students/:id', updateAdminStudent);
router.delete('/students/:id', deleteAdminStudent);

// ── Role management ──────────────────────────────────────────────────────────
router.patch('/users/:id/role', updateUserRole);
router.patch('/students/:id/role', updateUserRole);

// ── Short-form aliases (root-level, no /students prefix) ────────────────────
router.get('/', getAdminStudents);
router.get('/:id', getAdminStudentById);
router.put('/:id', updateAdminStudent);
router.patch('/:id', updateAdminStudent);
router.delete('/:id', deleteAdminStudent);

module.exports = router;
