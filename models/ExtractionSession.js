const mongoose = require('mongoose');

const extractedItemSchema = new mongoose.Schema({
  extractedQuestionId: { type: String, required: true },
  questionNumber: { type: Number, default: null },
  sourceQuestionId: { type: String, default: null },
  contentHash: { type: String, required: true },
  needsReview: { type: Boolean, default: false },
  reviewReasons: { type: [String], default: [] },
  uncertainFields: { type: [String], default: [] },
  extractionConfidence: { type: Number, default: null },
  invalidated: { type: Boolean, default: false },
}, { _id: false });

const extractionSessionSchema = new mongoose.Schema({
  extractionSessionId: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  createdBy: { type: String, required: true },
  fileName: { type: String, default: '' },
  boundExamId: { type: String, default: null, index: true },
  items: { type: [extractedItemSchema], default: [] },
  expiresAt: {
    type: Date,
    required: true,
    index: { expires: 0 },
  },
}, { timestamps: true });

module.exports = mongoose.models.ExtractionSession
  || mongoose.model('ExtractionSession', extractionSessionSchema);
