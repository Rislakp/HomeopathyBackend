const AdminNotification = require('../models/AdminNotification');

async function sendFcmPushIfConfigured(fcmToken, { title, body, data = {} }) {
  const serverKey = (process.env.FCM_SERVER_KEY || '').trim();
  if (!serverKey) return 'not_configured';
  if (!fcmToken || !String(fcmToken).trim()) return 'no_token';

  try {
    const response = await fetch('https://fcm.googleapis.com/fcm/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `key=${serverKey}`,
      },
      body: JSON.stringify({
        to: String(fcmToken).trim(),
        notification: { title, body },
        data,
      }),
    });
    return response.ok ? 'sent' : 'failed';
  } catch (err) {
    console.warn('[FCM Push] Delivery failed:', err.message);
    return 'failed';
  }
}

async function createSubscriptionNotification({
  type,
  studentId,
  subscriptionId = null,
  title,
  message,
  dedupeKey = null,
  fcmToken = '',
  metadata = {},
}) {
  if (dedupeKey) {
    const existing = await AdminNotification.findOne({ dedupeKey }).lean();
    if (existing) {
      return { created: false, notification: existing };
    }
  }

  const fcmStatus = await sendFcmPushIfConfigured(fcmToken, {
    title,
    body: message,
    data: { type, studentId: String(studentId), ...metadata },
  });

  try {
    const doc = await AdminNotification.create({
      type,
      studentId,
      subscriptionId,
      title,
      message,
      isRead: false,
      dedupeKey: dedupeKey || undefined,
      fcmStatus,
      metadata,
    });
    return { created: true, notification: doc };
  } catch (err) {
    if (err && err.code === 11000 && dedupeKey) {
      const existing = await AdminNotification.findOne({ dedupeKey }).lean();
      return { created: false, notification: existing };
    }
    throw err;
  }
}

module.exports = {
  sendFcmPushIfConfigured,
  createSubscriptionNotification,
};
