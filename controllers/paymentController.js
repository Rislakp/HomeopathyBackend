const crypto = require('crypto');
const mongoose = require('mongoose');
const Payment = require('../models/Payment');
const WebhookEvent = require('../models/WebhookEvent');
const Student = require('../models/Student');
const Subscription = require('../models/Subscription');
const { normalizePlan, renewStudentSubscription } = require('../services/subscriptionService');

function getWebhookSecret() {
  return (process.env.PAYMENT_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
}

function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(JSON.stringify(rawBody || {}));
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const provided = String(signatureHeader).trim();
  if (expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(provided));
}

// POST /api/payments/create
exports.createPayment = async (req, res) => {
  try {
    const {
      studentId: bodyStudentId,
      subscriptionId = null,
      plan: rawPlan,
      amount,
      paymentMethod = 'Razorpay',
      transactionId,
    } = req.body || {};

    const studentId = bodyStudentId || req.user?.studentId || req.user?.id || req.user?.userId;
    if (!studentId || !mongoose.Types.ObjectId.isValid(studentId)) {
      return res.status(400).json({ success: false, message: 'Valid studentId is required.' });
    }
    const student = await Student.findById(studentId).select('_id').lean();
    if (!student) {
      return res.status(404).json({ success: false, message: 'Student not found.' });
    }

    const plan = normalizePlan(rawPlan);
    if (!plan || plan === 'None') {
      return res.status(400).json({ success: false, message: 'Valid plan (Quarterly, Half Yearly, Yearly) is required.' });
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount < 0) {
      return res.status(400).json({ success: false, message: 'Valid non-negative amount is required.' });
    }

    const existingSub = subscriptionId
      ? { _id: subscriptionId }
      : await Subscription.findOne({ studentId }).select('_id').lean();

    const txId = transactionId && String(transactionId).trim()
      ? String(transactionId).trim()
      : `pay_${crypto.randomUUID()}`;

    const payment = await Payment.create({
      studentId,
      subscriptionId: existingSub?._id || null,
      plan,
      amount: numericAmount,
      paymentMethod: String(paymentMethod).trim() || 'Razorpay',
      transactionId: txId,
      gatewayOrderId: `order_${crypto.randomBytes(8).toString('hex')}`,
      paymentStatus: 'Pending',
      paymentDate: new Date(),
    });

    return res.status(201).json({
      success: true,
      data: payment,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Duplicate transactionId.' });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/payments/:paymentId/status
exports.getPaymentStatus = async (req, res) => {
  try {
    const { paymentId } = req.params;
    const payment = mongoose.Types.ObjectId.isValid(paymentId)
      ? await Payment.findById(paymentId).lean()
      : await Payment.findOne({ transactionId: paymentId }).lean();

    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment not found.' });
    }

    return res.status(200).json({
      success: true,
      data: {
        paymentId: String(payment._id),
        studentId: String(payment.studentId),
        subscriptionId: payment.subscriptionId ? String(payment.subscriptionId) : null,
        plan: payment.plan,
        amount: payment.amount,
        paymentMethod: payment.paymentMethod,
        transactionId: payment.transactionId,
        paymentStatus: payment.paymentStatus,
        paymentDate: payment.paymentDate,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/payments/webhook
exports.handlePaymentWebhook = async (req, res) => {
  try {
    const secret = getWebhookSecret();
    const signature = req.headers['x-razorpay-signature'] || req.headers['x-webhook-signature'] || '';
    const rawBody = req.rawBody || req.body;

    if (!verifyWebhookSignature(rawBody, signature, secret)) {
      return res.status(401).json({ success: false, message: 'Invalid webhook signature.' });
    }

    const body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : (req.body || {});
    const transactionId = String(body.transactionId || body.payload?.payment?.entity?.id || '').trim();
    const eventId = String(
      body.eventId ||
      req.headers['x-razorpay-event-id'] ||
      `${body.event || 'payment'}:${transactionId}:${body.paymentStatus || ''}`
    ).trim();

    if (!transactionId || !eventId) {
      return res.status(400).json({ success: false, message: 'Webhook missing eventId or transactionId.' });
    }

    const rawStatus = String(body.paymentStatus || body.status || '').trim();
    const paymentStatus = rawStatus === 'Paid' || rawStatus === 'captured' || body.event === 'payment.captured'
      ? 'Paid'
      : (rawStatus === 'Failed' || rawStatus === 'failed' || body.event === 'payment.failed' ? 'Failed' : 'Pending');

    // Atomic idempotency check using unique eventId index
    try {
      await WebhookEvent.create({
        eventId,
        provider: String(body.provider || 'razorpay'),
        eventType: String(body.event || paymentStatus),
        transactionId,
        paymentStatus,
        processedAt: new Date(),
      });
    } catch (dupErr) {
      if (dupErr && dupErr.code === 11000) {
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: 'Webhook event already processed.',
        });
      }
      throw dupErr;
    }

    const payment = await Payment.findOne({ transactionId });
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found for transactionId.' });
    }

    payment.paymentStatus = paymentStatus;
    payment.paymentDate = new Date();
    await payment.save();

    if (paymentStatus === 'Paid') {
      const renewal = await renewStudentSubscription(payment.studentId, {
        plan: payment.plan,
        paymentStatus: 'Paid',
        paymentMethod: payment.paymentMethod,
        transactionRef: payment.transactionId,
        performedBy: 'payment_webhook',
      });
      if (renewal.subscription?.subscriptionId && !payment.subscriptionId) {
        payment.subscriptionId = renewal.subscription.subscriptionId;
        await payment.save();
      }
      return res.status(200).json({
        success: true,
        activated: true,
        paymentStatus: 'Paid',
        subscription: renewal.subscription,
      });
    }

    // Pending or Failed -> record history without activating subscription
    const nonActivated = await renewStudentSubscription(payment.studentId, {
      plan: payment.plan,
      paymentStatus,
      paymentMethod: payment.paymentMethod,
      transactionRef: payment.transactionId,
      performedBy: 'payment_webhook',
    });

    return res.status(200).json({
      success: true,
      activated: false,
      paymentStatus,
      subscription: nonActivated.subscription,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
