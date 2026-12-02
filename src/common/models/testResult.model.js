const mongoose = require('mongoose');

const answerSchema = new mongoose.Schema({
  questionId: {
    type: mongoose.Schema.Types.ObjectId,
    required: false
  },
  questionNumber: {
    type: Number,
    required: false,
    default: null
  },
  questionType: { type: String, default: 'standard_mcq' },
  questionData: { type: mongoose.Schema.Types.Mixed, default: null },
  passage: { type: String, default: null },
  imageUrl: { type: String, default: null },
  imageCaption: { type: String, default: null },
  optionImages: { type: mongoose.Schema.Types.Mixed, default: null },
  tableData: { type: mongoose.Schema.Types.Mixed, default: null },
  selectedOption: {
    type: String,
    enum: ['A', 'B', 'C', 'D', null, ''],
    default: null
  },
  correctOption: {
    type: String,
    enum: ['A', 'B', 'C', 'D', null, ''],
    default: null
  },
  questionText: { type: String, default: '' },
  options: { type: mongoose.Schema.Types.Mixed, default: {} },
  selectedAnswer: { type: String, default: null },
  selectedOptionText: { type: String, default: null },
  correctAnswer: { type: String, default: null },
  correctOptionText: { type: String, default: null },
  status: { type: String, enum: ['correct', 'wrong', 'unanswered'], default: 'unanswered' },
  isCorrect: {
    type: Boolean,
    required: true,
    default: false
  }
}, { _id: false });

const testResultSchema = new mongoose.Schema({
  studentId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Student',
    required: true
  },
  examId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Exam',
    required: true
  },
  score: {
    type: Number,
    required: true,
    default: 0
  },
  totalMarks: {
    type: Number,
    required: true,
    default: 0
  },
  totalAttempted: {
    type: Number,
    required: true,
    default: 0
  },
  totalCorrect: {
    type: Number,
    required: true,
    default: 0
  },
  totalWrong: {
    type: Number,
    required: true,
    default: 0
  },
  unansweredQuestions: {
    type: Number,
    required: true,
    default: 0
  },
  positiveMarks: {
    type: Number,
    required: true,
    default: 0
  },
  negativeMarks: {
    type: Number,
    required: true,
    default: 0
  },
  maximumScore: {
    type: Number,
    required: true,
    default: 0
  },
  percentage: {
    type: Number,
    required: true,
    default: 0
  },
  status: {
    type: String,
    enum: ['Completed', 'In Progress', 'Attempted'],
    default: 'Completed'
  },
  attemptNumber: {
    type: Number,
    required: false,
    default: 1
  },
  answers: [answerSchema]
}, {
  timestamps: true
});

// Indexes for aggregation and performance optimization
testResultSchema.index({ studentId: 1, createdAt: -1 });
testResultSchema.index({ examId: 1, score: -1 });
testResultSchema.index({ studentId: 1, examId: 1 });
testResultSchema.index({ studentId: 1, examId: 1, attemptNumber: 1 });
testResultSchema.index({ createdAt: -1 });

module.exports = mongoose.models.TestResult || mongoose.model('TestResult', testResultSchema);

