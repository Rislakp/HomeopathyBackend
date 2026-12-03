const mongoose = require('mongoose');

const extractionJobSchema = new mongoose.Schema({
  jobId: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  createdBy: {
    type: String,
    required: true,
    index: true,
  },
  fileName: { type: String, default: '' },
  fileSize: { type: Number, default: 0 },
  mimeType: { type: String, default: '' },
  status: {
    type: String,
    enum: ['queued', 'processing', 'completed', 'failed'],
    default: 'queued',
    index: true,
  },
  progress: {
    stage: { type: String, default: 'queued' },
    percent: { type: Number, default: 0 },
    message: { type: String, default: 'Queued for extraction' },
  },
  extractionSessionId: { type: String, default: null },
  questions: { type: [mongoose.Schema.Types.Mixed], default: [] },
  extractionSummary: { type: mongoose.Schema.Types.Mixed, default: null },
  warnings: { type: [String], default: [] },
  error: { type: String, default: null },
  expiresAt: {
    type: Date,
    required: true,
    index: { expires: 0 },
  },
}, { timestamps: true });

module.exports = mongoose.models.ExtractionJob
  || mongoose.model('ExtractionJob', extractionJobSchema);
