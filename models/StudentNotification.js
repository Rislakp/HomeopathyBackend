const mongoose = require('mongoose');
const { NOTIFICATION_TYPES } = require('./AdminNotification');

const studentNotificationSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: NOTIFICATION_TYPES,
      required: true,
      index: true,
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
    subscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subscription',
      default: null,
    },
    expiryDate: {
      type: Date,
      default: null,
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

studentNotificationSchema.index({ studentId: 1, isRead: 1, createdAt: -1 });

module.exports =
  mongoose.models.StudentNotification ||
  mongoose.model('StudentNotification', studentNotificationSchema);
