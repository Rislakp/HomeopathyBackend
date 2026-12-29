const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../middleware/rbac');
const ctrl = require('../controllers/subscriptionManagementController');

// ── 1. Student Subscription & Renewal APIs (/api/students/*) ────────────────
router.get('/api/students/subscriptions', requireAdmin, ctrl.listStudentSubscriptions);
router.get('/api/v1/students/subscriptions', requireAdmin, ctrl.listStudentSubscriptions);

router.get('/api/students/:studentId/subscription', requireAuth, ctrl.getStudentSubscription);
router.get('/api/v1/students/:studentId/subscription', requireAuth, ctrl.getStudentSubscription);

router.post('/api/students/:studentId/subscription', requireAdmin, ctrl.createStudentSubscription);
router.post('/api/v1/students/:studentId/subscription', requireAdmin, ctrl.createStudentSubscription);

router.put('/api/students/:studentId/subscription', requireAdmin, ctrl.updateStudentSubscription);
router.put('/api/v1/students/:studentId/subscription', requireAdmin, ctrl.updateStudentSubscription);

router.post('/api/students/:studentId/subscription/renew', requireAdmin, ctrl.renewStudentSubscription);
router.post('/api/v1/students/:studentId/subscription/renew', requireAdmin, ctrl.renewStudentSubscription);

router.get('/api/students/:studentId/subscription/history', requireAuth, ctrl.getStudentSubscriptionHistory);
router.get('/api/v1/students/:studentId/subscription/history', requireAuth, ctrl.getStudentSubscriptionHistory);

// ── 2. Admin Dashboard Subscription & Notification APIs (/api/admin/*) ───────
router.get('/api/admin/subscriptions/overview', requireAdmin, ctrl.getSubscriptionOverview);
router.get('/api/v1/admin/subscriptions/overview', requireAdmin, ctrl.getSubscriptionOverview);

router.get('/api/admin/subscriptions/plan-distribution', requireAdmin, ctrl.getPlanDistribution);
router.get('/api/v1/admin/subscriptions/plan-distribution', requireAdmin, ctrl.getPlanDistribution);

router.get('/api/admin/subscriptions/expiring-soon', requireAdmin, ctrl.getExpiringSoonSubscriptions);
router.get('/api/v1/admin/subscriptions/expiring-soon', requireAdmin, ctrl.getExpiringSoonSubscriptions);

router.post('/api/admin/subscriptions/:studentId/send-reminder', requireAdmin, ctrl.sendManualSubscriptionReminder);
router.post('/api/v1/admin/subscriptions/:studentId/send-reminder', requireAdmin, ctrl.sendManualSubscriptionReminder);

router.get('/api/admin/notifications', requireAdmin, ctrl.getAdminNotifications);
router.get('/api/v1/admin/notifications', requireAdmin, ctrl.getAdminNotifications);

router.patch('/api/admin/notifications/read-all', requireAdmin, ctrl.markAllNotificationsRead);
router.patch('/api/v1/admin/notifications/read-all', requireAdmin, ctrl.markAllNotificationsRead);

router.patch('/api/admin/notifications/:id/read', requireAdmin, ctrl.markNotificationRead);
router.patch('/api/v1/admin/notifications/:id/read', requireAdmin, ctrl.markNotificationRead);

// ── 3. Student Subscription Status, Notifications & Course Access (/api/student/*) ──
router.get('/api/student/subscription/status', requireAuth, ctrl.getMySubscriptionStatus);
router.get('/api/v1/student/subscription/status', requireAuth, ctrl.getMySubscriptionStatus);

router.get('/api/student/notifications', requireAuth, ctrl.getStudentNotifications);
router.get('/api/v1/student/notifications', requireAuth, ctrl.getStudentNotifications);

router.patch('/api/student/notifications/read-all', requireAuth, ctrl.markAllStudentNotificationsRead);
router.patch('/api/v1/student/notifications/read-all', requireAuth, ctrl.markAllStudentNotificationsRead);

router.patch('/api/student/notifications/:id/read', requireAuth, ctrl.markStudentNotificationRead);
router.patch('/api/v1/student/notifications/:id/read', requireAuth, ctrl.markStudentNotificationRead);

router.get('/api/student/courses/:courseId/access', requireAuth, ctrl.checkStudentCourseAccess);
router.get('/api/v1/student/courses/:courseId/access', requireAuth, ctrl.checkStudentCourseAccess);

module.exports = router;
