const jwt = require('jsonwebtoken');
const User = require('../models/User');

// Lazy-load optional models to avoid circular dependency issues
let Admin;
let Student;
try { Admin = require('../models/admin.model'); } catch (e) { /* optional */ }
try { Student = require('../models/Student'); } catch (e) { /* optional */ }

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET || (process.env.NODE_ENV !== 'production' ? 'white_coat_academy_secret_jwt_key_2026_super_secure' : undefined);
  if (!secret) throw new Error('JWT_SECRET is not configured');
  return secret;
};

/**
 * Authentication Middleware
 * Verifies JWT token and attaches authenticated user to req.user.
 *
 * Lookup order (all checked so that admins stored only in the Admin
 * collection, and students stored only in the Student collection, are
 * not falsely rejected):
 *   1. User collection  (primary – stores role field)
 *   2. Admin collection (admins created directly, not via User)
 *   3. Student collection (students created directly, not via User)
 */
const requireAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Bearer token missing.',
      });
    }

    const token = authHeader.split(' ')[1];
    if (!token || !token.trim()) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. Token is empty.',
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, getJwtSecret(), { clockTolerance: 60 });
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return res.status(401).json({
          success: false,
          message: 'Session expired. Please log in or refresh your token.',
          code: 'TOKEN_EXPIRED',
          error: err.message,
        });
      }
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired authentication token.',
        code: 'TOKEN_INVALID',
        error: err.message,
      });
    }

    const userId =
      decoded.userId ||
      decoded.id ||
      decoded._id ||
      decoded.adminId ||
      decoded.studentId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token: User ID missing.',
      });
    }

    const memoryCache = require('../utils/cache');
    const cacheKey = `user_auth_${userId}`;
    const cachedUser = memoryCache.get(cacheKey);
    if (cachedUser) {
      req.user = cachedUser;
      return next();
    }

    // ------------------------------------------------------------------
    // 1. Primary User collection lookup (.lean() for speed)
    // ------------------------------------------------------------------
    let foundUser = await User.findById(userId).select('_id email name role courseId courseRef course preferredCourse courseIds tokenVersion isActive isDeleted accountStatus status').lean();
    let normalizedRole = null;
    let modelName = 'User';

    if (foundUser) {
      normalizedRole = (foundUser.role || decoded.role || 'student')
        .toString()
        .toLowerCase()
        .trim();
    }

    // ------------------------------------------------------------------
    // 2. Fallback: Admin collection
    // ------------------------------------------------------------------
    if (!foundUser && Admin) {
      const adminDoc = await Admin.findById(userId).select('_id email name role').lean();
      if (adminDoc) {
        foundUser = adminDoc;
        modelName = 'Admin';
        normalizedRole = (adminDoc.role || decoded.role || 'admin').toString().toLowerCase().trim();
      }
    }

    // ------------------------------------------------------------------
    // 3. Fallback: Student collection
    // ------------------------------------------------------------------
    if (!foundUser && Student) {
      const studentDoc = await Student.findById(userId).select('_id email name role courseId courseRef course courseIds accountStatus status isActive isDeleted').lean();
      if (studentDoc) {
        foundUser = studentDoc;
        modelName = 'Student';
        normalizedRole = (decoded.role || 'student').toString().toLowerCase().trim();
      }
    }

    if (!foundUser || foundUser.isDeleted === true) {
      return res.status(401).json({
        success: false,
        code: 'ACCOUNT_REMOVED',
        message: 'User associated with this token no longer exists or has been removed.',
      });
    }

    let studentDoc = null;
    if (Student && normalizedRole === 'student') {
      if (modelName === 'Student') {
        studentDoc = foundUser;
      } else {
        studentDoc = await Student.findOne({
          $or: [
            { userId: foundUser._id },
            { email: foundUser.email ? foundUser.email.toLowerCase() : '' },
          ],
        }).select('_id userId email name courseId courseRef course courseIds accountStatus status isActive isDeleted').lean();
      }

      if (!studentDoc || studentDoc.isDeleted === true) {
        return res.status(401).json({
          success: false,
          code: 'ACCOUNT_REMOVED',
          message: 'Your student account has been removed. Please contact support.',
        });
      }

      const accStatus = studentDoc.accountStatus || foundUser.accountStatus;
      const statusVal = studentDoc.status || foundUser.status;
      if (
        studentDoc.isActive === false ||
        foundUser.isActive === false ||
        statusVal === 'Inactive' ||
        accStatus === 'Rejected' ||
        accStatus === 'Suspended'
      ) {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_REMOVED',
          message: 'Your student account is inactive or has been removed.',
        });
      }
    }

    const courseRef = studentDoc?.courseRef || foundUser.courseRef || null;
    const courseId = studentDoc?.courseId || foundUser.courseId || (courseRef ? courseRef.toString() : '');
    const courseTitle = studentDoc?.course || foundUser.course || foundUser.preferredCourse || '';

    // Collect enrolled course IDs from all sources for robust multi-course authorization
    const seenCourseIds = new Set();
    const courseIdsArray = [];
    const addCourseId = (id) => {
      const s = String(id || '').trim();
      if (!s || seenCourseIds.has(s.toLowerCase())) return;
      seenCourseIds.add(s.toLowerCase());
      courseIdsArray.push(s);
    };

    if (studentDoc && Array.isArray(studentDoc.courseIds)) studentDoc.courseIds.forEach(addCourseId);
    if (foundUser && Array.isArray(foundUser.courseIds)) foundUser.courseIds.forEach(addCourseId);
    if (decoded && Array.isArray(decoded.courseIds)) decoded.courseIds.forEach(addCourseId);
    if (courseId) addCourseId(courseId);
    if (courseRef) addCourseId(courseRef.toString());

    req.user = {
      id: foundUser._id.toString(),
      userId: foundUser._id.toString(),
      studentId: studentDoc ? studentDoc._id.toString() : (decoded.studentId || null),
      email: foundUser.email,
      name: foundUser.name,
      role: normalizedRole,
      courseId: courseId,
      courseRef: courseRef ? courseRef.toString() : null,
      course: courseTitle,
      courseIds: courseIdsArray,
    };

    memoryCache.set(cacheKey, req.user, 30);
    next();

  } catch (error) {
    console.error('RBAC requireAuth Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error during authentication.',
      error: error.message,
    });
  }
};

const invalidateUserAuthCache = (ids = []) => {
  try {
    const memoryCache = require('../utils/cache');
    for (const rawId of ids) {
      if (!rawId) continue;
      const key = `user_auth_${String(rawId).trim()}`;
      if (typeof memoryCache.del === 'function') {
        memoryCache.del(key);
      } else if (typeof memoryCache.delete === 'function') {
        memoryCache.delete(key);
      }
    }
  } catch (_) {}
};

const optionalAuth = (req, res, next) => {
  if (!req.headers.authorization) return next();
  let capturedStatus = 200;
  return requireAuth(req, {
    status(code) {
      capturedStatus = code;
      return this;
    },
    json(payload) {
      if (payload && payload.code === 'ACCOUNT_REMOVED') {
        return res.status(capturedStatus).json(payload);
      }
      return next();
    },
  }, next);
};

/**
 * Role Authorization Middleware Factory
 * Allows passing one or more allowed roles (e.g. requireRole('admin', 'superadmin'))
 */
const requireRole = (...allowedRoles) => {
  const normalizedAllowedRoles = allowedRoles
    .flat()
    .map((r) => r.toString().toLowerCase().trim());

  return async (req, res, next) => {
    // If requireAuth hasn't already run, run it first
    if (!req.user) {
      return requireAuth(req, res, (err) => {
        // Forward any error from requireAuth to Express error handler
        if (err) return next(err);

        try {
          const userRole = (req.user?.role || '').toLowerCase().trim();
          if (
            normalizedAllowedRoles.includes(userRole) ||
            (userRole === 'superadmin' && normalizedAllowedRoles.includes('admin'))
          ) {
            return next();
          }

          return res.status(403).json({
            success: false,
            message: `Forbidden: Access denied. Required role: [${normalizedAllowedRoles.join(', ')}], current role: '${userRole}'`,
            currentRole: userRole,
            allowedRoles: normalizedAllowedRoles,
          });
        } catch (innerErr) {
          return next(innerErr);
        }
      });
    }

    const userRole = (req.user.role || '').toLowerCase().trim();
    if (
      normalizedAllowedRoles.includes(userRole) ||
      (userRole === 'superadmin' && normalizedAllowedRoles.includes('admin'))
    ) {
      return next();
    }

    return res.status(403).json({
      success: false,
      message: `Forbidden: Access denied. Required role: [${normalizedAllowedRoles.join(', ')}], current role: '${userRole}'`,
      currentRole: userRole,
      allowedRoles: normalizedAllowedRoles,
    });
  };
};

// Shorthand helpers
const requireAdmin = requireRole('admin', 'superadmin');
const requireStudent = requireRole('student');

/**
 * Middleware factory to enforce that the authenticated student has access to a specific course (e.g. 'unani').
 * Admins and Superadmins bypass this check.
 */
const requireCourseAccess = (requiredCourseId) => {
  return async (req, res, next) => {
    const runAccessCheck = async () => {
      try {
        const userRole = (req.user?.role || '').toLowerCase().trim();
        // Admin / Superadmin bypass course enrollment check
        if (['admin', 'superadmin'].includes(userRole)) {
          return next();
        }

        const targetCourseStr = String(requiredCourseId || '').toLowerCase().trim();
        if (!targetCourseStr) return next();

        // Retrieve actual Student document from DB
        let student = null;
        if (Student) {
          const userId = req.user.studentId || req.user.userId || req.user.id;
          if (req.user.studentId && require('mongoose').Types.ObjectId.isValid(req.user.studentId)) {
            student = await Student.findById(req.user.studentId);
          }
          if (!student && userId && require('mongoose').Types.ObjectId.isValid(userId)) {
            student = await Student.findOne({ userId });
            if (!student) {
              student = await Student.findById(userId);
            }
          }
          if (!student && req.user.email) {
            student = await Student.findOne({ email: req.user.email.toLowerCase() });
          }
        }

        const enrolledIds = new Set();

        // Extract course identifiers from student document
        if (student) {
          if (Array.isArray(student.courseIds)) {
            student.courseIds.forEach(id => {
              if (id) enrolledIds.add(String(id).toLowerCase().trim());
            });
          }
          if (student.courseId) enrolledIds.add(String(student.courseId).toLowerCase().trim());
          if (student.course) enrolledIds.add(String(student.course).toLowerCase().trim());
          if (student.courseRef) enrolledIds.add(String(student.courseRef).toLowerCase().trim());
          if (Array.isArray(student.enrolledCourses)) {
            student.enrolledCourses.forEach(id => {
              if (id) enrolledIds.add(String(id).toLowerCase().trim());
            });
          }

          // Check if courseRef points to a Course document with matching courseId
          if (student.courseRef && require('mongoose').Types.ObjectId.isValid(student.courseRef)) {
            try {
              const Course = require('../models/Course');
              const courseDoc = await Course.findById(student.courseRef);
              if (courseDoc) {
                if (courseDoc.courseId) enrolledIds.add(String(courseDoc.courseId).toLowerCase().trim());
                if (courseDoc.courseTitle) enrolledIds.add(String(courseDoc.courseTitle).toLowerCase().trim());
              }
            } catch (e) {
              // Ignore lookup errors
            }
          }
        }

        // Extract course identifiers from req.user
        if (req.user) {
          if (Array.isArray(req.user.courseIds)) {
            req.user.courseIds.forEach(id => {
              if (id) enrolledIds.add(String(id).toLowerCase().trim());
            });
          }
          if (req.user.courseId) enrolledIds.add(String(req.user.courseId).toLowerCase().trim());
          if (req.user.course) enrolledIds.add(String(req.user.course).toLowerCase().trim());
          if (req.user.courseRef) enrolledIds.add(String(req.user.courseRef).toLowerCase().trim());
        }

        if (enrolledIds.has(targetCourseStr)) {
          return next();
        }

        return res.status(403).json({
          success: false,
          message: `Forbidden: Access denied. Student is not enrolled in course '${requiredCourseId}'.`,
        });
      } catch (err) {
        return res.status(500).json({
          success: false,
          message: 'Error verifying course authorization.',
          error: err.message,
        });
      }
    };

    if (!req.user) {
      return requireAuth(req, res, (err) => {
        if (err) return next(err);
        return runAccessCheck();
      });
    }

    return runAccessCheck();
  };
};

module.exports = {
  requireAuth,
  optionalAuth,
  requireRole,
  requireAdmin,
  requireStudent,
  requireCourseAccess,
  getJwtSecret,
  invalidateUserAuthCache,
};

