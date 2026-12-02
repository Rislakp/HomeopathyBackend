const mongoose = require('mongoose');
const { QUESTION_TYPES } = require('../utils/examQuestionFormats');

const questionSchema = new mongoose.Schema({
  questionType: {
    type: String,
    enum: QUESTION_TYPES,
    default: 'standard_mcq',
    required: false
  },
  questionText: {
    type: String,
    required: true,
    trim: true
  },
  passage: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  imageUrl: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  imageCaption: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  optionImages: {
    type: mongoose.Schema.Types.Mixed,
    required: false,
    default: null
  },
  questionData: {
    type: mongoose.Schema.Types.Mixed,
    required: false,
    default: null
  },
  tableData: {
    type: mongoose.Schema.Types.Mixed,
    required: false,
    default: null
  },
  options: {
    A: {
      type: String,
      required: true,
      trim: true
    },
    B: {
      type: String,
      required: true,
      trim: true
    },
    C: {
      type: String,
      required: true,
      trim: true
    },
    D: {
      type: String,
      required: true,
      trim: true
    }
  },
  optionLabels: {
    type: {
      A: { type: String, trim: true },
      B: { type: String, trim: true },
      C: { type: String, trim: true },
      D: { type: String, trim: true }
    },
    required: false,
    default: null
  },
  optionLabelStyle: {
    type: String,
    enum: ['alpha', 'numeric', 'roman', null],
    required: false,
    default: null
  },
  correctOption: {
    type: String,
    enum: ['A', 'B', 'C', 'D'],
    required: true
  },
  explanation: {
    type: String,
    trim: true,
    required: false,
    default: ''
  },
  subject: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  chapter: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  topic: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  questionNumber: {
    type: Number,
    required: false,
    default: null
  },
  sourceQuestionId: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  approved: {
    type: Boolean,
    required: false,
    default: undefined
  },
  needsReview: {
    type: Boolean,
    required: false,
    default: undefined
  },
  reviewReasons: {
    type: [String],
    required: false,
    default: undefined
  },
  uncertainFields: {
    type: [String],
    required: false,
    default: undefined
  },
  extractionConfidence: {
    type: Number,
    required: false,
    default: undefined
  },
  isExtracted: {
    type: Boolean,
    required: false,
    default: undefined
  },
  extractionSessionId: {
    type: String,
    trim: true,
    required: false,
    default: undefined
  },
  extractedQuestionId: {
    type: String,
    trim: true,
    required: false,
    default: undefined
  },
  reviewedBy: {
    type: String,
    trim: true,
    required: false,
    default: undefined
  },
  reviewedAt: {
    type: Date,
    required: false,
    default: undefined
  }
}, { _id: true });

const examSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true
  },
  testType: {
    type: String,
    enum: ['grand_mock', 'course_test'],
    default: 'grand_mock',
    trim: true
  },
  // Single source of truth for exam availability. Existing documents that
  // predate this field are treated as Published by the read paths.
  status: {
    type: String,
    enum: ['Draft', 'Published'],
    default: 'Published',
    trim: true,
  },
  courseId: {
    type: String,
    ref: 'Course',
    trim: true,
    required: false,
    default: null
  },
  // Multi-course Course Tests store every selected public course ID here.
  // `courseId` remains populated as the primary/legacy single-course value.
  courseIds: [{
    type: String,
    trim: true,
  }],
  moduleId: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  courseIds: {
    type: [String],
    trim: true,
    default: undefined,
  },
  // Multiple modules for Academic Course Tests. moduleId remains the first
  // selected module for compatibility with existing readers and documents.
  moduleIds: {
    type: [String],
    trim: true,
    default: undefined,
  },
  courseName: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  moduleName: {
    type: String,
    trim: true,
    required: false,
    default: null
  },
  marksPerQuestion: {
    type: Number,
    required: true
  },
  negativeMark: {
    type: Number,
    default: 0,
    min: [0, 'Negative mark cannot be negative'],
    required: false
  },
  negativeMarkPenalty: {
    type: Number,
    default: 0,
    min: [0, 'Negative mark penalty cannot be negative'],
    required: false
  },
  durationMinutes: {
    type: Number,
    required: true
  },
  totalQuestions: {
    type: Number,
    required: true
  },
  questions: [questionSchema]
}, {
  timestamps: true
});

// MongoDB performance indexes
examSchema.index({ testType: 1, createdAt: -1 });
examSchema.index({ status: 1, testType: 1, createdAt: -1 });
examSchema.index({ courseId: 1, moduleId: 1 });
examSchema.index({ courseId: 1 });
examSchema.index({ courseIds: 1 });
examSchema.index({ createdAt: -1 });

module.exports = mongoose.models.Exam || mongoose.model('Exam', examSchema);

