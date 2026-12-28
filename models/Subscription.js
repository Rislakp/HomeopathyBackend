const mongoose = require('mongoose');

const SUBSCRIPTION_PLANS = ['Quarterly', 'Half Yearly', 'Yearly', 'None'];
const SUBSCRIPTION_STATUSES = ['Active', 'Expiring Soon', 'Expired', 'No Subscription'];

const subscriptionSchema = new mongoose.Schema(
  {
    studentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      required: true,
      unique: true,
      index: true,
    },
    plan: {
      type: String,
      enum: SUBSCRIPTION_PLANS,
      default: 'None',
      required: true,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'SubscriptionPlan',
      default: null,
    },
    startDate: {
      type: Date,
      default: null,
    },
    expiryDate: {
      type: Date,
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: SUBSCRIPTION_STATUSES,
      default: 'No Subscription',
      index: true,
    },
    remainingDays: {
      type: Number,
      default: 0,
      min: 0,
    },
    autoRenew: {
      type: Boolean,
      default: false,
    },
    lastReminderType: {
      type: String,
      default: null,
    },
    lastReminderSentAt: {
      type: Date,
      default: null,
    },
    lastStatusSyncedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

subscriptionSchema.index({ status: 1, expiryDate: 1 });

module.exports = mongoose.models.Subscription || mongoose.model('Subscription', subscriptionSchema);
module.exports.SUBSCRIPTION_PLANS = SUBSCRIPTION_PLANS;
module.exports.SUBSCRIPTION_STATUSES = SUBSCRIPTION_STATUSES;
