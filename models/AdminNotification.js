const mongoose = require('mongoose');

const NOTIFICATION_TYPES = [
  '7 Days Remaining',
  '3 Days Remaining',
  '1 Day Remaining',
  'Subscription Expired',
  'Subscription Renewed Successfully',
];

const adminNotificationSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: NOTIFICATION_TYPES,
      required: true,
      index: true,
    },
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    subscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subscription',
      default: null,
    },
    title: {
      type: String,
      required: true,
      trim: true,
    },
    message: {
      type: String,
      required: true,
      trim: true,
    },
    isRead: {
      type: Boolean,
      default: false,
      index: true,
    },
    readAt: {
      type: Date,
      default: null,
    },
    dedupeKey: {
      type: String,
      trim: true,
      default: null,
      sparse: true,
      unique: true,
    },
    fcmStatus: {
      type: String,
      enum: ['sent', 'failed', 'not_configured', 'no_token'],
      default: 'not_configured',
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

adminNotificationSchema.index({ isRead: 1, type: 1, createdAt: -1 });

module.exports =
  mongoose.models.AdminNotification ||
  mongoose.model('AdminNotification', adminNotificationSchema);
module.exports.NOTIFICATION_TYPES = NOTIFICATION_TYPES;
