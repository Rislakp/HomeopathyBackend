const mongoose = require('mongoose');

/**
 * ActivityLog Schema for comprehensive Student & Admin Audit History.
 * Captures authentication events, learning interactions, exam attempts,
 * live class access, and administrative CRUD actions.
 */
const activityLogSchema = new mongoose.Schema(
  {
    actorType: {
      type: String,
      enum: ['student', 'admin'],
      required: [true, 'actorType is required'],
      index: true,
    },
    actorId: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
      index: true,
    },
    actorName: {
      type: String,
      trim: true,
      default: '',
    },
    actorEmail: {
      type: String,
      trim: true,
      lowercase: true,
      default: '',
    },
    actionType: {
      type: String,
      trim: true,
      required: [true, 'actionType is required'],
      index: true,
    },
    category: {
      type: String,
      trim: true,
      required: [true, 'category is required'],
      default: 'general',
      index: true,
    },
    title: {
      type: String,
      required: [true, 'Activity title is required'],
      trim: true,
    },
    description: {
      type: String,
      required: [true, 'Activity description is required'],
      trim: true,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    timestamp: {
      type: Date,
      default: Date.now,
      index: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  {
    timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' },
  }
);

activityLogSchema.index({ actorType: 1, timestamp: -1 });
activityLogSchema.index({ actorType: 1, category: 1, timestamp: -1 });
activityLogSchema.index({ actorId: 1, timestamp: -1 });
activityLogSchema.index({ category: 1, actionType: 1, timestamp: -1 });
activityLogSchema.index({ timestamp: -1 });

module.exports =
  mongoose.models.ActivityLog || mongoose.model('ActivityLog', activityLogSchema);
