const { validateAndSanitizeUnaniQuestion } = require('./unaniQuestionFormats');

/**
 * Validation rules for Unani Exam Module
 */

function validateUnaniExamCreateOrUpdate(data, isUpdate = false) {
  const errors = [];

  // Strictly enforce courseId = "unani"
  if (data.courseId !== undefined && data.courseId !== null) {
    const cid = String(data.courseId).trim().toLowerCase();
    if (cid !== 'unani') {
      errors.push(`Invalid courseId '${data.courseId}'. Unani exam module only permits courseId = 'unani'.`);
    }
  }

  // Strictly enforce examType = "grand_mock_test"
  if (data.examType !== undefined && data.examType !== null) {
    const et = String(data.examType).trim().toLowerCase();
    if (et !== 'grand_mock_test') {
      errors.push(`Invalid examType '${data.examType}'. Unani exam module only permits examType = 'grand_mock_test'.`);
    }
  }

  if (!isUpdate) {
    if (!data.title || !String(data.title).trim()) {
      errors.push('Exam title is required.');
    }
    if (
      data.marksPerQuestion === undefined ||
      data.marksPerQuestion === null ||
      isNaN(Number(data.marksPerQuestion)) ||
      Number(data.marksPerQuestion) < 0
    ) {
      errors.push('marksPerQuestion is required and must be a non-negative number.');
    }
    if (
      data.durationMinutes === undefined ||
      data.durationMinutes === null ||
      isNaN(Number(data.durationMinutes)) ||
      Number(data.durationMinutes) <= 0
    ) {
      errors.push('durationMinutes is required and must be a positive number.');
    }
  }

  let sanitizedQuestions;
  if (data.questions !== undefined) {
    if (!Array.isArray(data.questions)) {
      errors.push('questions must be an array.');
    } else {
      const qCheck = validateUnaniQuestionsList(data.questions);
      if (!qCheck.isValid) {
        errors.push(...qCheck.errors);
      } else {
        sanitizedQuestions = qCheck.questions;
      }
    }
  }

  return {
    isValid: errors.length === 0,
    errors,
    ...(sanitizedQuestions !== undefined ? { questions: sanitizedQuestions } : {}),
  };
}

function validateUnaniQuestion(data, index = 0) {
  const res = validateAndSanitizeUnaniQuestion(data, index);
  return {
    isValid: res.valid,
    errors: res.valid ? [] : [res.error],
    ...(res.valid ? { question: res.question } : {}),
  };
}

function validateUnaniQuestionsList(questionsList) {
  if (!Array.isArray(questionsList)) {
    return { isValid: false, errors: ['Questions array is required.'], questions: [] };
  }
  const errors = [];
  const sanitized = [];
  for (let i = 0; i < questionsList.length; i++) {
    const res = validateAndSanitizeUnaniQuestion(questionsList[i], i);
    if (!res.valid) {
      errors.push(res.error);
    } else {
      sanitized.push(res.question);
    }
  }
  return {
    isValid: errors.length === 0,
    errors,
    questions: sanitized,
  };
}

module.exports = {
  validateUnaniExamCreateOrUpdate,
  validateUnaniQuestion,
  validateUnaniQuestionsList,
};
