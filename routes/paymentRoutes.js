const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/rbac');
const paymentController = require('../controllers/paymentController');

router.post('/api/payments/create', requireAuth, paymentController.createPayment);
router.post('/api/v1/payments/create', requireAuth, paymentController.createPayment);

router.get('/api/payments/:paymentId/status', requireAuth, paymentController.getPaymentStatus);
router.get('/api/v1/payments/:paymentId/status', requireAuth, paymentController.getPaymentStatus);

// Webhook is authenticated via HMAC signature verification, not JWT
router.post('/api/payments/webhook', paymentController.handlePaymentWebhook);
router.post('/api/v1/payments/webhook', paymentController.handlePaymentWebhook);

module.exports = router;
