const mongoose = require('mongoose');

const subscriptionJobLockSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
    },
    ownerId: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  { timestamps: true }
);

module.exports =
  mongoose.models.SubscriptionJobLock ||
  mongoose.model('SubscriptionJobLock', subscriptionJobLockSchema);
