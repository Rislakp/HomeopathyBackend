const AdminNotification = require('../models/AdminNotification');
const StudentNotification = require('../models/StudentNotification');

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

async function createRecordIdempotent(Model, payload, dedupeKey) {
  if (dedupeKey) {
    const existing = await Model.findOne({ dedupeKey }).lean();
    if (existing) {
      return { created: false, doc: existing };
    }
  }
  try {
    const doc = await Model.create({
      ...payload,
      dedupeKey: dedupeKey || undefined,
    });
    return { created: true, doc };
  } catch (err) {
    if (err && err.code === 11000 && dedupeKey) {
      const existing = await Model.findOne({ dedupeKey }).lean();
      return { created: false, doc: existing };
    }
    throw err;
  }
}

async function createSubscriptionNotification({
  type,
  studentId,
  subscriptionId = null,
  expiryDate = null,
  title,
  message,
  studentTitle = null,
  studentMessage = null,
  dedupeKey = null,
  fcmToken = '',
  metadata = {},
}) {
  const fcmStatus = await sendFcmPushIfConfigured(fcmToken, {
    title: studentTitle || title,
    body: studentMessage || message,
    data: { type, studentId: String(studentId), ...metadata },
  });

  const adminRes = await createRecordIdempotent(
    AdminNotification,
    {
      type,
      studentId,
      subscriptionId,
      title,
      message,
      isRead: false,
      fcmStatus,
      metadata,
    },
    dedupeKey
  );

  const studentRes = await createRecordIdempotent(
    StudentNotification,
    {
      type,
      studentId,
      subscriptionId,
      expiryDate: expiryDate || null,
      title: studentTitle || title,
      message: studentMessage || message,
      isRead: false,
      fcmStatus,
      metadata,
    },
    dedupeKey
  );

  return {
    created: adminRes.created,
    notification: adminRes.doc,
    studentCreated: studentRes.created,
    studentNotification: studentRes.doc,
  };
}

module.exports = {
  sendFcmPushIfConfigured,
  createSubscriptionNotification,
};
