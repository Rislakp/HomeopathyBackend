const mongoose = require('mongoose');
const Counter = require('./Counter');
const { calculateCourseTotalDurationMinutes } = require('../utils/courseDurationHelper');

// Shared subdocument schema for any file/resource (video part, PDF note, attachment)
const resourceSchema = new mongoose.Schema({
  title:         { type: String, trim: true, default: '' },
  url:           { type: String, trim: true, default: '' },
  secure_url:    { type: String, trim: true, default: '' },
  secureUrl:     { type: String, trim: true, default: '' },
  fileUrl:       { type: String, trim: true, default: '' },
  documentUrl:   { type: String, trim: true, default: '' },
  path:          { type: String, trim: true, default: '' },
  public_id:     { type: String, trim: true, default: '' },
  resource_type: { type: String, trim: true, default: '' },
  mimetype:      { type: String, trim: true, default: '' },
  duration:      { type: Number, default: 0 },
  size:          { type: Number, default: 0 },
  width:         { type: Number, default: null },
  height:        { type: Number, default: null },
  format:        { type: String, trim: true, default: '' },
  bytes:         { type: Number, default: 0 },
  storageProvider: { type: String, trim: true, default: '' },
  s3Key:         { type: String, trim: true, default: '' },
  // Optional, explicitly attached H.264/AAC rendition for WebM playback fallback.
  mp4S3Key:      { type: String, trim: true, default: '' },
  mp4StorageProvider: { type: String, trim: true, default: '' },
  m4vS3Key:      { type: String, trim: true, default: '' },
  m4vStorageProvider: { type: String, trim: true, default: '' },
  m4vConversionStatus: { type: String, enum: ['none', 'pending', 'processing', 'completed', 'failed'], default: 'none' },
  m4vConversionError: { type: String, trim: true, default: '' },
  originalVideoUrl:    { type: String, trim: true, default: '' },
  hlsMasterUrl:        { type: String, trim: true, default: '' },
  hlsOutputPrefix:     { type: String, trim: true, default: '' },
  mediaConvertJobId:   { type: String, trim: true, default: '' },
  hlsConversionStatus: {
    type: String,
    enum: ['none', 'pending', 'processing', 'completed', 'failed', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'],
    default: 'none',
  },
  hlsConversionError:  { type: String, trim: true, default: '' },
  hlsConvertedAt:      { type: Date, default: null },
  resourceType:  { type: String, trim: true, default: '' },
  fileName:      { type: String, trim: true, default: '' },
  originalFileName: { type: String, trim: true, default: '' },
  contentType:   { type: String, trim: true, default: '' },
  fileSize:      { type: Number, default: 0 },
  uploadStatus:  { type: String, trim: true, default: '' },
});

// Subdocument Schema for Lessons
const lessonSchema = new mongoose.Schema({
  lessonTitle: {
    type: String,
    required: [true, 'Please provide a lesson title'],
    trim: true,
  },
  lessonType: {
    type: String,
    // Covers all values the Flutter admin frontend may send.
    // Short aliases (Video, PDF, Live, Assignment) are kept for
    // backward compatibility with any existing records.
    enum: [
      'Recorded Video', 'Live Class', 'PDF Notes', 'Assignment',
      'Video', 'PDF', 'Live',
      'video', 'pdf', 'link', 'document', 'audio',
    ],
    default: 'Recorded Video',
  },
  durationOrPages: {
    type: String,
    trim: true,
    default: '',
  },
  description: {
    type: String,
    trim: true,
    default: '',
  },
  meetingUrl: {
    type: String,
    trim: true,
    default: '',
  },
  videoUrl: {
    type: String,
    trim: true,
    default: '',
  },
  videoPublicId: {
    type: String,
    trim: true,
    default: '',
  },
  videoResourceType: {
    type: String,
    trim: true,
    default: 'video',
  },
  videoDuration: {
    type: Number,
    default: 0,
  },
  videoWidth: {
    type: Number,
    default: null,
  },
  videoHeight: {
    type: Number,
    default: null,
  },
  videoFormat: {
    type: String,
    trim: true,
    default: '',
  },
  videoBytes: {
    type: Number,
    default: 0,
  },
  fileUrl: {
    type: String,
    trim: true,
    default: '',
  },
  documentUrl: {
    type: String,
    trim: true,
    default: '',
  },
  pdfUrl: {
    type: String,
    trim: true,
    default: '',
  },
  path: {
    type: String,
    trim: true,
    default: '',
  },
  url: {
    type: String,
    trim: true,
    default: '',
  },
  videoParts:   { type: [resourceSchema], default: [] },
  pdfNotes:     { type: [resourceSchema], default: [] },
  assignments:  { type: [resourceSchema], default: [] },
  attachments:  { type: [resourceSchema], default: [] },
  videoS3Key:   { type: String, trim: true, default: '' },
  s3Key:        { type: String, trim: true, default: '' },
  storageProvider: { type: String, trim: true, default: '' },
  storageProvider: {
    type: String,
    trim: true,
    default: '',
  },
  s3Key: {
    type: String,
    trim: true,
    default: '',
  },
  videoS3Key: {
    type: String,
    trim: true,
    default: '',
  },
  m4vS3Key: { type: String, trim: true, default: '' },
  m4vStorageProvider: { type: String, trim: true, default: '' },
  m4vConversionStatus: { type: String, enum: ['none', 'pending', 'processing', 'completed', 'failed'], default: 'none' },
  m4vConversionError: { type: String, trim: true, default: '' },
  originalVideoUrl:    { type: String, trim: true, default: '' },
  hlsMasterUrl:        { type: String, trim: true, default: '' },
  hlsOutputPrefix:     { type: String, trim: true, default: '' },
  mediaConvertJobId:   { type: String, trim: true, default: '' },
  hlsConversionStatus: {
    type: String,
    enum: ['none', 'pending', 'processing', 'completed', 'failed', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED'],
    default: 'none',
  },
  hlsConversionError:  { type: String, trim: true, default: '' },
  hlsConvertedAt:      { type: Date, default: null },
  status: {
    type: String,
    enum: ['Published', 'Draft'],
    default: 'Published',
  },
  accessState: {
    type: String,
    enum: ['unlocked', 'locked', 'scheduled'],
    default: 'unlocked',
  },
  isLocked: {
    type: Boolean,
    default: false,
  },
  unlockAt: {
    type: Date,
    default: null,
  },
}, {
  timestamps: true,
});

// Subdocument Schema for Modules
const moduleSchema = new mongoose.Schema({
  moduleName: {
    type: String,
    required: [true, 'Please provide a module name'],
    trim: true,
  },
  accessState: {
    type: String,
    enum: ['unlocked', 'locked', 'scheduled'],
    default: 'unlocked',
  },
  unlockAt: {
    type: Date,
    default: null,
  },
  lessons: {
    type: [lessonSchema],
    default: [],
  }
}, {
  timestamps: true,
});

// Main Course Schema
const courseSchema = new mongoose.Schema({
  courseId: {
    type: String,
    unique: true,
    sparse: true,
  },
  courseTitle: {
    type: String,
    required: [true, 'Please add a course title'],
    trim: true,
  },
  shortDescription: {
    type: String,
    default: '',
    trim: true,
  },
  duration: {
    type: String,
    default: '',
    trim: true,
  },
  instructor: {
    type: String,
    required: [true, 'Please add an instructor name'],
    trim: true,
  },
  price: {
    type: Number,
    required: [true, 'Please specify a price'],
    min: [0, 'Price must be at least 0'],
  },
  status: {
    type: String,
    enum: ['Published', 'Draft', 'Archived'],
    default: 'Published',
  },
  isDraft: {
    type: Boolean,
    default: false,
    index: true,
  },
  sourceCourseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Course',
    default: null,
    index: true,
  },
  clonedFromCourseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Course',
    default: null,
  },
  batchTag: {
    type: String,
    trim: true,
    default: '',
  },
  batchStartDate: {
    type: Date,
    default: null,
  },
  batchEndDate: {
    type: Date,
    default: null,
  },
  bulkAccessMode: {
    type: String,
    enum: ['all_unlocked', 'unlock_m1_only', 'scheduled_drip'],
    default: 'all_unlocked',
  },
  mediaRefCount: {
    type: Number,
    default: 0,
    min: 0,
  },
  category: {
    type: String,
    trim: true,
    default: 'Homeopathy',
  },
  thumbnail: {
    type: String,
    trim: true,
    default: '',
  },
  thumbnailMedia: {
    type: resourceSchema,
    default: null,
  },
  bannerUrl: {
    type: String,
    trim: true,
    default: '',
  },
  courseBanner: {
    type: String,
    trim: true,
    default: '',
  },
  modules: {
    type: [moduleSchema],
    default: [],
  },
  enrolledStudents: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User' // or 'Student' depending on your architecture
  }],
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

// Getter helper for resolving primary banner without triggering path getters recursively
function getPrimaryBanner(doc) {
  if (!doc) return '';
  if (doc._doc) {
    return doc._doc.courseBanner || doc._doc.thumbnail || doc._doc.bannerUrl || '';
  }
  if (typeof doc.get === 'function') {
    return doc.get('courseBanner', null, { getters: false }) ||
           doc.get('thumbnail', null, { getters: false }) ||
           doc.get('bannerUrl', null, { getters: false }) || '';
  }
  return doc.courseBanner || doc.thumbnail || doc.bannerUrl || '';
}

// Path getters so accessing courseBanner, thumbnail, or bannerUrl always returns the available banner URL
courseSchema.path('thumbnail').get(function(v) {
  return v || getPrimaryBanner(this);
});
courseSchema.path('bannerUrl').get(function(v) {
  return v || getPrimaryBanner(this);
});
courseSchema.path('courseBanner').get(function(v) {
  return v || getPrimaryBanner(this);
});

const normalizeCourseStatusAndDraftFlag = (statusValue) => {
  const normalized = String(statusValue || '').trim().toLowerCase();
  if (normalized === 'published') return { status: 'Published', isDraft: false };
  if (normalized === 'draft') return { status: 'Draft', isDraft: true };
  if (normalized === 'archived') return { status: 'Archived', isDraft: false };
  return null;
};

const syncCourseUpdateDraftFlag = function() {
  const update = this.getUpdate();
  if (!update || Array.isArray(update)) return;

  // Normalize direct update fields into $set when the update uses operators.
  if (update.status !== undefined && Object.keys(update).some((key) => key.startsWith('$'))) {
    update.$set = update.$set || {};
    update.$set.status = update.status;
    delete update.status;
  }

  const statusTarget = update.$set?.status !== undefined
    ? update.$set
    : (update.status !== undefined
      ? update
      : (update.$setOnInsert?.status !== undefined ? update.$setOnInsert : null));
  if (!statusTarget) return;

  const normalized = normalizeCourseStatusAndDraftFlag(statusTarget.status);
  if (!normalized) return;
  statusTarget.status = normalized.status;
  statusTarget.isDraft = normalized.isDraft;
  this.setUpdate(update);
};

// Keep publication state consistent for document saves and query updates.
courseSchema.pre('save', function(next) {
  const primary = getPrimaryBanner(this);
  if (primary) {
    if (!this.thumbnail) this.thumbnail = primary;
    if (!this.bannerUrl) this.bannerUrl = primary;
    if (!this.courseBanner) this.courseBanner = primary;
  }
  const publicationState = normalizeCourseStatusAndDraftFlag(this.status);
  if (publicationState) {
    this.status = publicationState.status;
    this.isDraft = publicationState.isDraft;
  }
  if (Array.isArray(this.modules)) {
    const nowMs = Date.now();
    for (const mod of this.modules) {
      if (!mod) continue;
      if (mod.accessState !== 'scheduled') {
        mod.unlockAt = null;
      }
      if (Array.isArray(mod.lessons)) {
        for (const les of mod.lessons) {
          if (!les) continue;
          if (les.accessState === 'locked') {
            les.isLocked = true;
            les.unlockAt = null;
          } else if (les.accessState === 'scheduled') {
            const unlockMs = les.unlockAt ? new Date(les.unlockAt).getTime() : NaN;
            les.isLocked = Number.isNaN(unlockMs) ? true : nowMs < unlockMs;
          } else if (les.isLocked === true) {
            les.accessState = 'locked';
            les.unlockAt = null;
          } else {
            les.accessState = 'unlocked';
            les.isLocked = false;
            les.unlockAt = null;
          }
        }
      }
    }
  }
  next();
});

courseSchema.pre('findOneAndUpdate', syncCourseUpdateDraftFlag);
courseSchema.pre('updateOne', syncCourseUpdateDraftFlag);
courseSchema.pre('updateMany', syncCourseUpdateDraftFlag);

// Virtual alias for description -> shortDescription
courseSchema.virtual('description')
  .get(function() { return this.shortDescription; })
  .set(function(val) { this.shortDescription = val; });

// API-friendly aliases for the legacy courseTitle/shortDescription storage.
courseSchema.virtual('title')
  .get(function() { return this.courseTitle; })
  .set(function(val) { this.courseTitle = val; });

// Virtual aliases for banner/thumbnail fields
const bannerAliasFields = ['banner', 'thumbnailUrl', 'image', 'imageUrl'];
bannerAliasFields.forEach((field) => {
  courseSchema.virtual(field)
    .get(function() { return getPrimaryBanner(this); })
    .set(function(val) {
      this.thumbnail = val;
      this.bannerUrl = val;
      this.courseBanner = val;
    });
});

// Virtual for totalModules
courseSchema.virtual('totalModules').get(function() {
  return Array.isArray(this.modules) ? this.modules.length : 0;
});

// Virtual for enrolledCount
courseSchema.virtual('enrolledCount').get(function() {
  return this.enrolledStudents ? this.enrolledStudents.length : 0;
});

// Virtual for totalDurationMinutes (configured course duration in minutes derived from modules/lessons)
courseSchema.virtual('totalDurationMinutes').get(function() {
  return calculateCourseTotalDurationMinutes(this);
});

// Auto-generate unique courseId before validation
courseSchema.pre('validate', async function(next) {
  if (this.isNew && !this.courseId) {
    try {
      const counter = await Counter.findByIdAndUpdate(
        { _id: 'courseId' },
        { $inc: { seq: 1 } },
        { new: true, upsert: true }
      );
      this.courseId = `CRS-${String(counter.seq).padStart(6, '0')}`;
      next();
    } catch (error) {
      next(error);
    }
  } else {
    next();
  }
});

// MongoDB performance indexes
courseSchema.index({ status: 1, createdAt: -1 });
courseSchema.index({ category: 1, status: 1 });
courseSchema.index({ courseTitle: 1 });
courseSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Course', courseSchema);
