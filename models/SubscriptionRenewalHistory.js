const mongoose = require('mongoose');

const subscriptionRenewalHistorySchema = new mongoose.Schema(
  {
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
      index: true,
    },
    plan: {
      type: String,
      enum: ['Quarterly', 'Half Yearly', 'Yearly', 'None'],
      required: true,
    },
    startDate: {
      type: Date,
      default: null,
    },
    expiryDate: {
      type: Date,
      default: null,
    },
    paymentStatus: {
      type: String,
      enum: ['Paid', 'Pending', 'Failed'],
      default: 'Paid',
      required: true,
      index: true,
    },
    paymentMethod: {
      type: String,
      trim: true,
      default: 'Manual',
    },
    transactionRef: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    renewalDate: {
      type: Date,
      default: Date.now,
      required: true,
      index: true,
    },
    actionType: {
      type: String,
      enum: ['created', 'updated', 'renewed', 'payment_pending', 'payment_failed'],
      default: 'renewed',
    },
    performedBy: {
      type: String,
      trim: true,
      default: 'system',
    },
  },
  { timestamps: true }
);

subscriptionRenewalHistorySchema.index({ studentId: 1, renewalDate: -1 });

module.exports =
  mongoose.models.SubscriptionRenewalHistory ||
  mongoose.model('SubscriptionRenewalHistory', subscriptionRenewalHistorySchema);
