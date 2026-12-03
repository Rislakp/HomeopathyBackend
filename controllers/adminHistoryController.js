const mongoose = require('mongoose');
const ActivityLog = require('../models/ActivityLog');
const Activity = require('../models/Activity');
const Exam = require('../models/Exam');
const Student = require('../models/Student');
const User = require('../models/User');
const Course = require('../models/Course');
const TestResult =
  mongoose.models.TestResult || require('../src/common/models/testResult.model');
const memoryCache = require('../utils/cache');
const {
  serializeHistoryEntry,
  formatISTDateTime,
  formatTimeAgo,
} = require('../services/activityLogService');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses `from` / `to` query parameters.
 * Date-only values (`YYYY-MM-DD`) are interpreted in IST (+05:30) day boundaries.
 */
function parseDateBoundary(rawValue, isEndOfDay = false) {
  if (rawValue === undefined || rawValue === null) return null;
  const trimmed = String(rawValue).trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const suffix = isEndOfDay ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
    const parsed = new Date(`${trimmed}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? 'INVALID' : parsed;
  }

  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? 'INVALID' : parsed;
}

const COURSE_TEST_TEXT_REGEX =
  /(course[-_ ]?test|module[-_ ]?test|unit[-_ ]?test|chapter[-_ ]?test)/i;
const GRAND_MOCK_TEXT_REGEX = /(grand[-_ ]?mock|mock[-_ ]?exam)/i;
const MOCK_ONLY_TEXT_REGEX = /mock/i;
const UNANI_REGEX = /\bunani\b/i;

function normalizeExamSubTypeFilter(rawType) {
  const cleanType = String(rawType || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (cleanType === 'course_test' || cleanType === 'grand_mock' || cleanType === 'exam') {
    return cleanType;
  }
  return '';
}

function isUnaniExam(exam) {
  if (!exam || typeof exam !== 'object') return false;
  if (String(exam.courseId || '').trim().toLowerCase() === 'unani') return true;
  if (String(exam.testType || '').trim().toLowerCase() === 'unani') return true;
  if (UNANI_REGEX.test(String(exam.title || ''))) return true;
  const courseIds = Array.isArray(exam.courseIds)
    ? exam.courseIds.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
    : [];
  return courseIds.length > 0 && courseIds.every((c) => c === 'unani');
}

function classifyExamRecord(exam) {
  if (!exam || typeof exam !== 'object' || isUnaniExam(exam)) return null;
  const rawType = String(exam.testType || '').trim().toLowerCase();
  if (/course/i.test(rawType)) return 'course_test';
  if (/grand|mock/i.test(rawType)) return 'grand_mock';

  const nonUnaniCourseIds = Array.isArray(exam.courseIds)
    ? exam.courseIds.filter((c) => {
        const s = String(c || '').trim();
        return s.length > 0 && s.toLowerCase() !== 'unani';
      })
    : [];
  const hasAcademicCourseId =
    Boolean(exam.courseId && String(exam.courseId).trim() && String(exam.courseId).trim().toLowerCase() !== 'unani') ||
    nonUnaniCourseIds.length > 0;
  const hasCourseContext =
    hasAcademicCourseId ||
    Boolean(exam.courseName && String(exam.courseName).trim()) ||
    Boolean(exam.moduleId && String(exam.moduleId).trim()) ||
    Boolean(exam.moduleName && String(exam.moduleName).trim()) ||
    (COURSE_TEST_TEXT_REGEX.test(String(exam.title || '')) &&
      !GRAND_MOCK_TEXT_REGEX.test(String(exam.title || '')));

  return hasCourseContext ? 'course_test' : 'grand_mock';
}

function buildExamSubtypeCondition(subType) {
  const isExamDoc = {
    $or: [
      { category: 'exam' },
      { type: 'exam' },
      { actionType: { $regex: /(exam|course[-_ ]?test|grand[-_ ]?mock|mock[-_ ]?test)/i } },
      { action: { $regex: /(exam|course[-_ ]?test|grand[-_ ]?mock|mock[-_ ]?test)/i } },
    ],
  };

  if (subType === 'course_test') {
    return {
      $and: [
        isExamDoc,
        {
          $or: [
            { 'metadata.testType': { $regex: /course/i } },
            { 'metadata.examType': { $regex: /course/i } },
            { 'metadata.source': { $regex: /course/i } },
            { 'metadata.examSource': { $regex: /course/i } },
            { actionType: { $regex: /course[-_ ]?test/i } },
            { action: { $regex: /course[-_ ]?test/i } },
            {
              $and: [
                { 'metadata.testType': { $not: /grand|mock|unani/i } },
                { 'metadata.examType': { $not: /grand|mock|unani/i } },
                { 'metadata.source': { $not: /grand|mock|unani/i } },
                { 'metadata.examSource': { $not: /grand|mock|unani/i } },
                { actionType: { $not: /grand[-_ ]?mock/i } },
                { action: { $not: /grand[-_ ]?mock/i } },
                { 'metadata.courseId': { $not: /^unani$/i } },
                { 'metadata.courseIds': { $not: /^unani$/i } },
                {
                  $or: [
                    { 'metadata.courseId': { $exists: true, $nin: [null, '', 'unani', 'Unani', 'UNANI'] } },
                    { 'metadata.courseIds.0': { $exists: true, $nin: [null, '', 'unani', 'Unani', 'UNANI'] } },
                    { courseId: { $exists: true, $nin: [null, '', 'unani', 'Unani', 'UNANI'] } },
                    { 'metadata.courseName': { $exists: true, $nin: [null, ''] } },
                    { 'metadata.courseTitle': { $exists: true, $nin: [null, ''] } },
                    { 'metadata.moduleId': { $exists: true, $nin: [null, ''] } },
                    { 'metadata.moduleName': { $exists: true, $nin: [null, ''] } },
                    { 'metadata.moduleTitle': { $exists: true, $nin: [null, ''] } },
                    {
                      $and: [
                        { title: { $regex: COURSE_TEST_TEXT_REGEX } },
                        { title: { $not: GRAND_MOCK_TEXT_REGEX } },
                      ],
                    },
                    {
                      $and: [
                        { description: { $regex: COURSE_TEST_TEXT_REGEX } },
                        { description: { $not: GRAND_MOCK_TEXT_REGEX } },
                      ],
                    },
                    {
                      $and: [
                        { 'metadata.examTitle': { $regex: COURSE_TEST_TEXT_REGEX } },
                        { 'metadata.examTitle': { $not: GRAND_MOCK_TEXT_REGEX } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
  }

  return {
    $and: [
      isExamDoc,
      { title: { $not: UNANI_REGEX } },
      { 'metadata.examTitle': { $not: UNANI_REGEX } },
      { 'metadata.testType': { $not: /^unani$/i } },
      { 'metadata.courseId': { $not: /^unani$/i } },
      {
        $or: [
          { 'metadata.testType': { $regex: /^(grand[-_ ]?mock|mock([-_ ]?test)?)$/i } },
          { 'metadata.examType': { $regex: /^(grand[-_ ]?mock|mock([-_ ]?test)?)$/i } },
          { 'metadata.source': { $regex: /^(grand[-_ ]?mock|mock([-_ ]?test)?)$/i } },
          { 'metadata.examSource': { $regex: /^(grand[-_ ]?mock|mock([-_ ]?test)?)$/i } },
          { actionType: { $regex: /grand[-_ ]?mock/i } },
          { action: { $regex: /grand[-_ ]?mock/i } },
          {
            $and: [
              { 'metadata.testType': { $not: /course/i } },
              { 'metadata.examType': { $not: /course/i } },
              { 'metadata.source': { $not: /course/i } },
              { actionType: { $not: /course[-_ ]?test/i } },
              { action: { $not: /course[-_ ]?test/i } },
              {
                $or: [
                  { 'metadata.courseId': { $exists: false } },
                  { 'metadata.courseId': null },
                  { 'metadata.courseId': '' },
                ],
              },
              {
                $or: [
                  { 'metadata.courseIds': { $exists: false } },
                  { 'metadata.courseIds': null },
                  { 'metadata.courseIds': { $size: 0 } },
                ],
              },
              {
                $or: [
                  { 'metadata.courseName': { $exists: false } },
                  { 'metadata.courseName': null },
                  { 'metadata.courseName': '' },
                ],
              },
              {
                $or: [
                  { title: { $regex: GRAND_MOCK_TEXT_REGEX } },
                  { description: { $regex: GRAND_MOCK_TEXT_REGEX } },
                  {
                    $and: [
                      { 'metadata.examTitle': { $regex: MOCK_ONLY_TEXT_REGEX } },
                      { 'metadata.examTitle': { $not: /course/i } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function buildTypeCondition(typeFilter) {
  const cleanType = String(typeFilter || '').trim().toLowerCase();
  if (!cleanType || cleanType === 'all') return null;

  const normalizedExamSubType = cleanType.replace(/[\s-]+/g, '_');
  if (normalizedExamSubType === 'course_test' || normalizedExamSubType === 'grand_mock') {
    return buildExamSubtypeCondition(normalizedExamSubType);
  }

  const aliases = {
    login: ['login', 'logout', 'admin_login', 'auth'],
    lesson_view: [
      'lesson_view',
      'lesson_viewed',
      'lesson_completed',
      'course_viewed',
      'pdf_viewed',
      'video_watched',
      'content_item_completed',
      'content_item_progressed',
      'student_learning',
    ],
    exam: ['exam', 'exam_started', 'exam_submitted', 'exam_created', 'exam_updated', 'exam_published', 'exam_deleted', 'course_test_published', 'grand_mock_published'],
    live_class: ['live_class', 'live_class_viewed', 'live_class_created', 'live_class_updated', 'live_class_deleted', 'webinar'],
    course: ['course', 'course_created', 'course_updated', 'course_deleted', 'lesson_created', 'lesson_updated', 'lesson_deleted'],
    student: ['student', 'student_created', 'student_updated', 'student_approved', 'student_rejected', 'student_status_updated', 'student_deleted'],
    faculty: ['faculty', 'faculty_created', 'faculty_updated', 'faculty_deleted'],
    subscription: ['subscription', 'subscription_created', 'subscription_updated', 'subscription_deleted'],
  };

  const candidates = aliases[cleanType] || [cleanType];
  return {
    $or: [
      { category: { $in: candidates } },
      { actionType: { $in: candidates } },
    ],
  };
}

/**
 * Queries legacy Activity documents when ActivityLog has not yet captured older records.
 */
async function queryLegacyActivitiesFallback({ tab, fromDate, toDate, search, type, sortDir, page, limit }) {
  const andConditions = [];
  if (tab === 'student') {
    andConditions.push({
      $or: [
        { type: { $in: ['student', 'student_learning', 'login'] } },
        { action: { $regex: /(lesson|pdf|video|study_time|course_progress|login|exam_start|exam_submit)/i } },
      ],
    });
  } else if (tab === 'admin') {
    andConditions.push({
      type: { $nin: ['student_learning', 'login'] },
    });
  }

  if (fromDate || toDate) {
    const range = {};
    if (fromDate) range.$gte = fromDate;
    if (toDate) range.$lte = toDate;
    andConditions.push({ createdAt: range });
  }

  if (type && type !== 'all') {
    const cleanLegacyType = String(type).trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (cleanLegacyType === 'course_test' || cleanLegacyType === 'grand_mock') {
      const legacyExamCond = buildExamSubtypeCondition(cleanLegacyType);
      andConditions.push(legacyExamCond);
    } else {
      const regex = new RegExp(escapeRegex(type), 'i');
      andConditions.push({ $or: [{ type: regex }, { action: regex }] });
    }
  }

  if (search) {
    const regex = new RegExp(escapeRegex(search), 'i');
    andConditions.push({
      $or: [
        { title: regex },
        { description: regex },
        { action: regex },
      ],
    });
  }

  const filter = andConditions.length > 0 ? { $and: andConditions } : {};
  const skip = (page - 1) * limit;

  const [docs, total] = await Promise.all([
    Activity.find(filter)
      .sort({ createdAt: sortDir })
      .skip(skip)
      .limit(limit)
      .lean(),
    Activity.countDocuments(filter),
  ]);

  return {
    items: (docs || []).map(serializeHistoryEntry),
    total: Number(total || 0),
  };
}

function collectStudentCandidateKeys(studentId, studentMapByKey, userMapById) {
  const keys = new Set();
  const rawId = studentId ? String(studentId) : '';
  if (rawId) keys.add(rawId);

  const studentDoc = rawId ? studentMapByKey.get(rawId) : null;
  const userIdFromStudent = studentDoc?.userId ? String(studentDoc.userId) : '';
  const userDoc =
    (userIdFromStudent ? userMapById.get(userIdFromStudent) : null) ||
    (rawId ? userMapById.get(rawId) : null);

  if (studentDoc?._id) keys.add(String(studentDoc._id));
  if (studentDoc?.userId) keys.add(String(studentDoc.userId));
  if (studentDoc?.studentId) keys.add(String(studentDoc.studentId));
  if (userDoc?._id) keys.add(String(userDoc._id));

  const email = String(studentDoc?.email || userDoc?.email || '')
    .trim()
    .toLowerCase();
  if (email) keys.add(email);

  const name =
    String(
      studentDoc?.name ||
        studentDoc?.fullName ||
        userDoc?.name ||
        userDoc?.fullName ||
        email ||
        'Student'
    ).trim() || 'Student';

  return { keys, name, email, primaryActorId: rawId || (studentDoc?._id ? String(studentDoc._id) : '') };
}

/**
 * Queries TestResult + Exam (+ Student/User/Course) for historical exam attempts
 * (Course Test & Grand Mock Test) when ActivityLog does not yet hold all attempts.
 */
async function queryTestResultHistoryFallback({
  fromDate,
  toDate,
  search,
  subType,
  sortDir,
  models = {},
}) {
  const ExamModel = models.Exam || Exam;
  const TestResultModel = models.TestResult || TestResult;
  const StudentModel = models.Student || Student;
  const UserModel = models.User || User;
  const CourseModel = models.Course || Course;

  const exams = await ExamModel.find({})
    .select('_id title testType courseId courseIds courseName moduleId moduleName totalMarks durationMinutes')
    .lean();

  const matchingExamMap = new Map();
  const missingCourseObjectIds = new Set();
  const missingCourseStringIds = new Set();

  for (const exam of exams || []) {
    const kind = classifyExamRecord(exam);
    if (!kind) continue;
    if (subType === 'course_test' && kind !== 'course_test') continue;
    if (subType === 'grand_mock' && kind !== 'grand_mock') continue;

    matchingExamMap.set(String(exam._id), { exam, kind });

    if (!exam.courseName) {
      const candidateCourseIds = [
        exam.courseId,
        ...(Array.isArray(exam.courseIds) ? exam.courseIds : []),
      ]
        .map((c) => String(c || '').trim())
        .filter((c) => c && c.toLowerCase() !== 'unani');

      for (const cid of candidateCourseIds) {
        if (mongoose.Types.ObjectId.isValid(cid)) {
          missingCourseObjectIds.add(cid);
        } else {
          missingCourseStringIds.add(cid);
        }
      }
    }
  }

  if (matchingExamMap.size === 0) return [];

  const courseTitleById = new Map();
  if (missingCourseObjectIds.size > 0 || missingCourseStringIds.size > 0) {
    try {
      const courseOr = [];
      if (missingCourseObjectIds.size > 0) {
        courseOr.push({ _id: { $in: Array.from(missingCourseObjectIds) } });
      }
      if (missingCourseStringIds.size > 0) {
        courseOr.push({ courseId: { $in: Array.from(missingCourseStringIds) } });
      }
      const courses = await CourseModel.find({ $or: courseOr })
        .select('_id courseId courseTitle title')
        .lean();
      for (const c of courses || []) {
        const title = c.courseTitle || c.title || '';
        if (!title) continue;
        if (c._id) courseTitleById.set(String(c._id), title);
        if (c.courseId) courseTitleById.set(String(c.courseId), title);
      }
    } catch (_) {
      // Non-fatal fallback
    }
  }

  const trFilter = {
    examId: { $in: Array.from(matchingExamMap.keys()) },
  };
  if (fromDate || toDate) {
    const range = {};
    if (fromDate) range.$gte = fromDate;
    if (toDate) range.$lte = toDate;
    trFilter.$or = [{ updatedAt: range }, { createdAt: range }];
  }

  const results = await TestResultModel.find(trFilter)
    .sort({ createdAt: sortDir })
    .lean();

  if (!results || results.length === 0) return [];

  const rawStudentIds = Array.from(
    new Set(results.map((r) => String(r.studentId || '').trim()).filter(Boolean))
  );
  const validObjIds = rawStudentIds.filter((id) => mongoose.Types.ObjectId.isValid(id));

  const studentMapByKey = new Map();
  const userMapById = new Map();

  if (rawStudentIds.length > 0) {
    try {
      const studentOr = [{ studentId: { $in: rawStudentIds } }];
      if (validObjIds.length > 0) {
        studentOr.push({ _id: { $in: validObjIds } }, { userId: { $in: validObjIds } });
      }
      const students = await StudentModel.find({ $or: studentOr })
        .select('_id userId studentId name fullName email')
        .lean();
      for (const s of students || []) {
        if (s._id) studentMapByKey.set(String(s._id), s);
        if (s.userId) studentMapByKey.set(String(s.userId), s);
        if (s.studentId) studentMapByKey.set(String(s.studentId), s);
      }
    } catch (_) {
      // Non-fatal fallback
    }

    try {
      const extraUserIds = Array.from(
        new Set([
          ...validObjIds,
          ...Array.from(studentMapByKey.values())
            .map((s) => (s?.userId ? String(s.userId) : ''))
            .filter((id) => id && mongoose.Types.ObjectId.isValid(id)),
        ])
      );
      if (extraUserIds.length > 0) {
        const users = await UserModel.find({ _id: { $in: extraUserIds } })
          .select('_id name fullName email')
          .lean();
        for (const u of users || []) {
          if (u._id) userMapById.set(String(u._id), u);
        }
      }
    } catch (_) {
      // Non-fatal fallback
    }
  }

  const searchLower = search ? String(search).trim().toLowerCase() : '';
  const mapped = [];

  for (const tr of results) {
    const entryMeta = matchingExamMap.get(String(tr.examId));
    if (!entryMeta) continue;
    const { exam, kind } = entryMeta;
    const isCourseTest = kind === 'course_test';
    const statusStr = String(tr.status || 'Completed');
    const isDone = statusStr === 'Completed' || statusStr === 'Attempted';
    const rawTs = isDone ? (tr.updatedAt || tr.createdAt || new Date()) : (tr.createdAt || new Date());
    const tsDate = new Date(rawTs);
    if (fromDate && tsDate.getTime() < fromDate.getTime()) continue;
    if (toDate && tsDate.getTime() > toDate.getTime()) continue;

    const assignedCourseIds = [
      exam.courseId,
      ...(Array.isArray(exam.courseIds) ? exam.courseIds : []),
    ]
      .map((c) => String(c || '').trim())
      .filter((c) => c && c.toLowerCase() !== 'unani');
    const uniqueCourseIds = Array.from(new Set(assignedCourseIds));
    const canonicalCourseId = uniqueCourseIds[0] || '';
    const resolvedCourseName =
      exam.courseName ||
      uniqueCourseIds.map((cid) => courseTitleById.get(cid)).find(Boolean) ||
      '';

    const actor = collectStudentCandidateKeys(tr.studentId, studentMapByKey, userMapById);
    const attemptNumber = Number(tr.attemptNumber || 1);
    const score = Number(tr.score ?? 0);
    const totalMarks = Number(tr.totalMarks ?? exam.totalMarks ?? 0);
    const percentage = Number(tr.percentage ?? 0);
    const actionType = isDone ? 'exam_submitted' : 'exam_started';
    const title = isDone
      ? (isCourseTest ? 'Course Test submitted' : 'Grand Mock Test submitted')
      : (isCourseTest ? 'Course Test started' : 'Grand Mock Test started');
    const courseSuffix = resolvedCourseName ? ` (${resolvedCourseName})` : '';
    const description = isDone
      ? `Submitted "${exam.title || 'Exam'}"${courseSuffix} — Score: ${score}/${totalMarks} (${percentage}%)`
      : `Started "${exam.title || 'Exam'}"${courseSuffix} — Attempt #${attemptNumber} (${statusStr})`;

    if (searchLower) {
      const haystack = [
        actor.name,
        actor.email,
        actor.primaryActorId,
        title,
        description,
        actionType,
        resolvedCourseName,
        exam.title || '',
        exam.moduleName || '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(searchLower)) continue;
    }

    const serialized = serializeHistoryEntry({
      _id: `tr_${String(tr._id)}`,
      actorType: 'student',
      actorId: actor.primaryActorId || null,
      actorName: actor.name,
      actorEmail: actor.email,
      actionType,
      category: 'exam',
      title,
      description,
      metadata: {
        source: 'test_result',
        testResultId: String(tr._id),
        examId: String(exam._id),
        examTitle: exam.title || '',
        testType: kind,
        examType: isCourseTest ? 'Course Test' : 'Grand Mock Test',
        ...(canonicalCourseId ? { courseId: canonicalCourseId } : {}),
        ...(uniqueCourseIds.length > 0 ? { courseIds: uniqueCourseIds } : {}),
        ...(resolvedCourseName ? { courseName: String(resolvedCourseName) } : {}),
        ...(exam.moduleId ? { moduleId: String(exam.moduleId) } : {}),
        ...(exam.moduleName ? { moduleName: String(exam.moduleName) } : {}),
        status: statusStr,
        score,
        totalMarks,
        percentage,
        attemptNumber,
      },
      timestamp: tsDate,
      createdAt: tr.createdAt || tsDate,
    });

    serialized._dedupeKeys = Array.from(actor.keys).map(
      (k) => `${String(exam._id)}|${attemptNumber}|${actionType}|${k}`
    );
    mapped.push(serialized);
  }

  return mapped;
}

function mergeExamHistoryItems(activityItems, testResultItems, sortDir = -1) {
  const existingKeys = new Set();
  for (const item of activityItems || []) {
    const examId = String(item?.metadata?.examId || '');
    const attemptNumber = String(item?.metadata?.attemptNumber || '');
    const actionType = String(item?.actionType || '').includes('start')
      ? 'exam_started'
      : 'exam_submitted';
    if (!examId) continue;
    const actorIds = [
      item.actorId ? String(item.actorId) : '',
      item.actorEmail ? String(item.actorEmail).trim().toLowerCase() : '',
    ].filter(Boolean);
    for (const actorKey of actorIds) {
      existingKeys.add(`${examId}|${attemptNumber}|${actionType}|${actorKey}`);
      if (!attemptNumber) {
        existingKeys.add(`${examId}|1|${actionType}|${actorKey}`);
      }
    }
  }

  const combined = [...(activityItems || [])];
  for (const trItem of testResultItems || []) {
    const keys = Array.isArray(trItem._dedupeKeys) ? trItem._dedupeKeys : [];
    const { _dedupeKeys, ...cleanItem } = trItem;
    if (keys.some((k) => existingKeys.has(k))) continue;
    combined.push(cleanItem);
  }

  combined.sort((a, b) => {
    const ta = new Date(a.timestamp || a.createdAt || 0).getTime();
    const tb = new Date(b.timestamp || b.createdAt || 0).getTime();
    return sortDir === 1 ? ta - tb : tb - ta;
  });

  return combined;
}

/**
 * @route   GET /api/admin/history
 * @route   GET /api/v1/admin/history
 * @desc    Fetch paginated, filterable Student & Admin audit history logs
 * @access  Private (Admin / Superadmin)
 */
exports.getAdminHistory = async (req, res) => {
  try {
    const rawTab = String(req.query?.tab || req.query?.actorType || 'student')
      .trim()
      .toLowerCase();
    if (!['student', 'admin', 'all'].includes(rawTab)) {
      return res.status(400).json({
        success: false,
        message: 'tab must be one of: student, admin, all',
      });
    }

    const page = req.query?.page !== undefined ? Number(req.query.page) : 1;
    const limit = req.query?.limit !== undefined ? Number(req.query.limit) : 20;
    if (!Number.isInteger(page) || page < 1) {
      return res.status(400).json({
        success: false,
        message: 'page must be an integer >= 1',
      });
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({
        success: false,
        message: 'limit must be an integer between 1 and 100',
      });
    }

    const fromDate = parseDateBoundary(req.query?.from, false);
    const toDate = parseDateBoundary(req.query?.to, true);
    if (fromDate === 'INVALID' || toDate === 'INVALID') {
      return res.status(400).json({
        success: false,
        message: 'Invalid from/to date format. Use ISO-8601 or YYYY-MM-DD.',
      });
    }
    if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
      return res.status(400).json({
        success: false,
        message: 'from date must not be later than to date.',
      });
    }

    const search = String(req.query?.search || '').trim();
    const type = String(req.query?.type || req.query?.category || '').trim();
    const sortParam = String(req.query?.sort || 'newest').trim().toLowerCase();
    const sortDir = sortParam === 'oldest' || sortParam === 'asc' ? 1 : -1;

    const cacheKey = `admin_history_${rawTab}_${fromDate ? fromDate.toISOString() : ''}_${toDate ? toDate.toISOString() : ''}_${search}_${type}_${sortDir}_${page}_${limit}`;
    const cached = memoryCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
    }

    const andConditions = [];
    if (rawTab !== 'all') {
      andConditions.push({ actorType: rawTab });
    }

    if (fromDate || toDate) {
      const range = {};
      if (fromDate) range.$gte = fromDate;
      if (toDate) range.$lte = toDate;
      andConditions.push({ timestamp: range });
    }

    const typeCond = buildTypeCondition(type);
    if (typeCond) {
      andConditions.push(typeCond);
    }

    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      andConditions.push({
        $or: [
          { actorName: regex },
          { actorEmail: regex },
          { actorId: regex },
          { title: regex },
          { description: regex },
          { actionType: regex },
          { 'metadata.courseName': regex },
          { 'metadata.lessonTitle': regex },
          { 'metadata.examTitle': regex },
        ],
      });
    }

    const filter = andConditions.length > 0 ? { $and: andConditions } : {};
    const skip = (page - 1) * limit;
    const examSubType = normalizeExamSubTypeFilter(type);
    const shouldMergeTestResults =
      mongoose.connection?.readyState === 1 &&
      rawTab !== 'admin' &&
      Boolean(examSubType);

    let items = [];
    let total = 0;

    if (shouldMergeTestResults) {
      const [allExamDocs, trItems] = await Promise.all([
        ActivityLog.find(filter)
          .sort({ timestamp: sortDir, createdAt: sortDir })
          .lean(),
        queryTestResultHistoryFallback({
          fromDate,
          toDate,
          search,
          subType: examSubType,
          sortDir,
        }),
      ]);

      let baseItems = (allExamDocs || []).map(serializeHistoryEntry);
      if (baseItems.length === 0) {
        const hasAnyActivityLogs = await ActivityLog.countDocuments(
          rawTab === 'all' ? {} : { actorType: rawTab }
        );
        if (hasAnyActivityLogs === 0) {
          const legacy = await queryLegacyActivitiesFallback({
            tab: rawTab,
            fromDate,
            toDate,
            search,
            type,
            sortDir,
            page: 1,
            limit: 500,
          });
          baseItems = legacy.items || [];
        }
      }

      const merged = mergeExamHistoryItems(baseItems, trItems, sortDir);
      total = merged.length;
      items = merged.slice(skip, skip + limit);
    } else {
      const [docs, totalCount] = await Promise.all([
        ActivityLog.find(filter)
          .sort({ timestamp: sortDir, createdAt: sortDir })
          .skip(skip)
          .limit(limit)
          .lean(),
        ActivityLog.countDocuments(filter),
      ]);

      items = (docs || []).map(serializeHistoryEntry);
      total = Number(totalCount || 0);

      // Seamless fallback to legacy Activity collection if ActivityLog has no matching entries yet
      if (total === 0 && page === 1) {
        const hasAnyActivityLogs = await ActivityLog.countDocuments(
          rawTab === 'all' ? {} : { actorType: rawTab }
        );
        if (hasAnyActivityLogs === 0) {
          const legacy = await queryLegacyActivitiesFallback({
            tab: rawTab,
            fromDate,
            toDate,
            search,
            type,
            sortDir,
            page,
            limit,
          });
          items = legacy.items;
          total = legacy.total;
        }
      }
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));
    const hasMore = page * limit < total;

    const payload = {
      success: true,
      data: items,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasMore,
        hasPrevPage: page > 1,
        hasNextPage: hasMore,
      },
      filters: {
        tab: rawTab,
        from: fromDate ? fromDate.toISOString() : null,
        to: toDate ? toDate.toISOString() : null,
        search,
        type: type || 'all',
        sort: sortDir === 1 ? 'oldest' : 'newest',
      },
    };

    memoryCache.set(cacheKey, payload, 15);
    return res.status(200).json(payload);
  } catch (error) {
    console.error('[AdminHistoryController] Error fetching admin history:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch activity history',
      error: error.message,
    });
  }
};

exports._helpers = {
  buildExamSubtypeCondition,
  classifyExamRecord,
  isUnaniExam,
  queryTestResultHistoryFallback,
  mergeExamHistoryItems,
};
