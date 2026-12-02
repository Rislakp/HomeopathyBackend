const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createExtractionProvenanceSession,
  verifyAndBindExtractionProvenance,
  bindExtractionSessionsToExam,
} = require('../utils/examQuestionFormats');

function makeMockExtractionSessionModel(initialDocs = []) {
  const docs = new Map(initialDocs.map((d) => [d.extractionSessionId, { ...d }]));
  return {
    db: { readyState: 1 },
    async create(doc) {
      docs.set(doc.extractionSessionId, { ...doc, boundExamId: doc.boundExamId || null });
      return docs.get(doc.extractionSessionId);
    },
    async findOne(query) {
      return docs.get(query.extractionSessionId) || null;
    },
    async find() {
      return [...docs.values()];
    },
    async updateOne(filter, update) {
      const doc = docs.get(filter.extractionSessionId);
      if (!doc) return { matchedCount: 0 };
      const allowed = doc.boundExamId === null || doc.boundExamId === update.$set.boundExamId;
      if (!allowed) return { matchedCount: 0 };
      doc.boundExamId = update.$set.boundExamId;
      return { matchedCount: 1 };
    },
  };
}

test('Phase 2.6B.5: Rejects modified extracted question with stripped provenance when extraction evidence remains', async () => {
  const ExtractionSession = makeMockExtractionSessionModel();
  const { extractionSessionId } = await createExtractionProvenanceSession({
    ExtractionSession,
    createdBy: 'admin-1',
    fileName: 'paper.pdf',
    questions: [
      {
        questionType: 'standard_mcq',
        questionText: 'Original question?',
        options: { A: '1', B: '2', C: '3', D: '4' },
        correctOption: 'A',
        needsReview: true,
        reviewReasons: ['low_confidence'],
        extractionConfidence: 0.4,
      },
    ],
  });

  // Stripped provenance + modified content + extraction evidence
  const res = await verifyAndBindExtractionProvenance(
    [
      {
        questionType: 'standard_mcq',
        questionText: 'Modified question?',
        options: { A: '1', B: '2', C: '3', D: '4' },
        correctOption: 'A',
        isExtracted: true,
      },
    ],
    { extractionSessionId: null, ExtractionSession }
  );

  assert.equal(res.valid, false);
  assert.match(res.error, /extraction provenance/i);
});

test('Phase 2.6B.5: Binds session to first exam, allows repeated updates to same exam, and blocks reuse on another exam', async () => {
  const ExtractionSession = makeMockExtractionSessionModel();
  const session = await createExtractionProvenanceSession({
    ExtractionSession,
    createdBy: 'admin-1',
    fileName: 'paper.pdf',
    questions: [
      {
        questionType: 'standard_mcq',
        questionText: 'Q1?',
        options: { A: 'A', B: 'B', C: 'C', D: 'D' },
        correctOption: 'A',
      },
    ],
  });

  const q = session.questions[0];

  // First exam binds session
  const v1 = await verifyAndBindExtractionProvenance([q], {
    extractionSessionId: session.extractionSessionId,
    ExtractionSession,
    examId: 'exam-1',
  });
  assert.equal(v1.valid, true);
  const b1 = await bindExtractionSessionsToExam(v1.questions, { ExtractionSession, examId: 'exam-1' });
  assert.equal(b1.valid, true);

  // Repeated update to same exam-1 succeeds
  const vSame = await verifyAndBindExtractionProvenance([q], {
    extractionSessionId: session.extractionSessionId,
    ExtractionSession,
    examId: 'exam-1',
  });
  assert.equal(vSame.valid, true);

  // Reuse against exam-2 is blocked
  const vOther = await verifyAndBindExtractionProvenance([q], {
    extractionSessionId: session.extractionSessionId,
    ExtractionSession,
    examId: 'exam-2',
  });
  assert.equal(vOther.valid, false);
  assert.match(vOther.error, /already bound to another exam/i);

  // Concurrent bind attempt for exam-2 is blocked
  const bOther = await bindExtractionSessionsToExam(v1.questions, { ExtractionSession, examId: 'exam-2' });
  assert.equal(bOther.valid, false);
  assert.match(bOther.error, /already bound to another exam/i);
});

test('Phase 2.6B.5: Legitimate manual questions remain compatible', async () => {
  const ExtractionSession = makeMockExtractionSessionModel();
  const res = await verifyAndBindExtractionProvenance(
    [
      {
        questionType: 'standard_mcq',
        questionText: 'Manual question?',
        options: { A: '1', B: '2', C: '3', D: '4' },
        correctOption: 'B',
      },
    ],
    { extractionSessionId: null, ExtractionSession, examId: 'exam-manual' }
  );
  assert.equal(res.valid, true);
  assert.equal(res.questions.length, 1);
});
