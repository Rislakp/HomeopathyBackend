const mongoose = require('mongoose');

const extractionLockSchema = new mongoose.Schema({
  lockKey: {
    type: String,
    required: true,
    unique: true,
    default: 'global_mcq_extraction',
  },
  holderId: {
    type: String,
    default: null,
  },
  ownerId: {
    type: String,
    default: null,
  },
  acquiredAt: {
    type: Date,
    default: null,
  },
  leaseExpiresAt: {
    type: Date,
    default: null,
  },
}, { timestamps: true });

module.exports = mongoose.models.ExtractionLock
  || mongoose.model('ExtractionLock', extractionLockSchema);
