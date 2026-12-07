process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const ExtractionSession = require('../models/ExtractionSession');
const ExtractionJob = require('../models/ExtractionJob');
const ExtractionLock = require('../models/ExtractionLock');
const examRoutes = require('../routes/exam.routes');
const {
  acquireExtractionLock,
  releaseExtractionLock,
  getExtractionLockState,
} = require('../controllers/examController');

test('Extraction lock: token ownership, mismatch rejection, stale recovery, and re-acquire', async () => {
  // Ensure clean state
  const existing = getExtractionLockState();
  if (existing) releaseExtractionLock(existing.holderId);

  const l1 = acquireExtractionLock('admin-1', 50);
  assert.equal(l1.acquired, true);
  assert.ok(l1.holderId);

  // Concurrent request while fresh is rejected
  const l2 = acquireExtractionLock('admin-2', 50);
  assert.equal(l2.acquired, false);
  assert.ok(l2.retryAfterSeconds >= 5);

  // Wrong holderId cannot release l1's lock
  assert.equal(releaseExtractionLock('wrong-holder-id'), false);
  assert.ok(getExtractionLockState());

  // Wait for stale window (60ms > 50ms) -> stale lock recovers cleanly
  await new Promise((r) => setTimeout(r, 65));
  const l3 = acquireExtractionLock('admin-2', 50);
  assert.equal(l3.acquired, true);
  assert.notEqual(l3.holderId, l1.holderId);

  // Clean release
  assert.equal(releaseExtractionLock(l3.holderId), true);
  assert.equal(getExtractionLockState(), null);
});

test('Async extraction job flow: 202 Accepted, polling completion, provenance, and owner-only 403', async () => {
  const origFindById = User.findById;
  const origSessionCreate = ExtractionSession.create;
  const origJobCreate = ExtractionJob.create;
  const origJobUpdateOne = ExtractionJob.updateOne;
  const origJobFindOne = ExtractionJob.findOne;
  const origLockFindOneAndUpdate = ExtractionLock.findOneAndUpdate;
  const origLockUpdateOne = ExtractionLock.updateOne;

  let lockDoc = null;
  ExtractionLock.findOneAndUpdate = async (filter, update) => {
    const now = new Date();
    if (lockDoc && lockDoc.holderId && lockDoc.leaseExpiresAt > now) {
      const err = new Error('E11000');
      err.code = 11000;
      throw err;
    }
    lockDoc = { ...update.$set };
    return { ...lockDoc };
  };
  ExtractionLock.updateOne = async (filter, update) => {
    if (!lockDoc || lockDoc.holderId !== filter.holderId) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(lockDoc, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  const jobs = new Map();
  const progressHistory = [];
  let currentRole = 'admin';
  let currentId = 'admin-owner';

  User.findById = (id) => ({
    select: () => ({
      lean: async () => ({
        _id: id,
        role: currentRole,
        email: `${id}@test.com`,
        name: 'Admin',
        isActive: true,
      }),
    }),
  });
  ExtractionSession.create = async (doc) => doc;
  ExtractionJob.create = async (doc) => {
    const stored = { ...doc };
    jobs.set(doc.jobId, stored);
    if (doc.progress) progressHistory.push({ ...doc.progress });
    return stored;
  };
  ExtractionJob.updateOne = async (filter, update) => {
    const job = jobs.get(filter.jobId);
    if (!job) return { matchedCount: 0 };
    Object.assign(job, update.$set);
    if (update.$set?.progress) progressHistory.push({ ...update.$set.progress });
    return { matchedCount: 1 };
  };
  ExtractionJob.findOne = (filter) => ({
    lean: async () => jobs.get(filter.jobId) || null,
  });

  const app = express();
  app.use(express.json());
  app.use(examRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const ownerToken = jwt.sign({ userId: 'admin-owner', id: 'admin-owner', _id: 'admin-owner', role: 'admin' }, process.env.JWT_SECRET);
    const otherToken = jwt.sign({ userId: 'admin-other', id: 'admin-other', _id: 'admin-other', role: 'admin' }, process.env.JWT_SECRET);

    const txt = '1. Capital of India?\nA) Mumbai\nB) New Delhi\nC) Kolkata\nD) Chennai\nAnswer: B\n';
    const form = new FormData();
    form.append('file', new Blob([txt], { type: 'text/plain' }), 'async-test.txt');

    const startRes = await fetch(`http://127.0.0.1:${port}/api/exams/extract-mcqs?async=true&useAi=false`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
      body: form,
    });
    assert.equal(startRes.status, 202);
    const startBody = await startRes.json();
    assert.equal(startBody.async, true);
    assert.ok(startBody.jobId);

    // Poll until completed
    let jobBody = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const pollRes = await fetch(`http://127.0.0.1:${port}/api/exams/extract-jobs/${startBody.jobId}`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(pollRes.status, 200);
      jobBody = await pollRes.json();
      if (jobBody.status === 'completed' || jobBody.status === 'failed') break;
    }
    assert.equal(jobBody.status, 'completed');
    assert.equal(jobBody.progress.percent, 100);
    for (let i = 1; i < progressHistory.length; i++) {
      assert.ok(progressHistory[i].percent >= progressHistory[i - 1].percent);
    }
    assert.equal(jobBody.questions.length, 1);
    assert.ok(jobBody.extractionSessionId);
    assert.equal(jobBody.questions[0].extractionSessionId, jobBody.extractionSessionId);
    assert.ok(jobBody.questions[0].extractedQuestionId);

    // Different admin cannot access another admin's job
    const forbiddenRes = await fetch(`http://127.0.0.1:${port}/api/exams/extract-jobs/${startBody.jobId}`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.equal(forbiddenRes.status, 403);

    // Nonexistent job returns 404
    const missingRes = await fetch(`http://127.0.0.1:${port}/api/exams/extract-jobs/nonexistent-id`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(missingRes.status, 404);

    // Issue 2 regression: needsReview question with incomplete options is preserved and summary counts match
    const partialTxt = [
      '1. Complete question?\nA) Opt 1\nB) Opt 2\nC) Opt 3\nD) Opt 4\nAnswer: A',
      '2. Incomplete option question?\nA) Only one option',
    ].join('\n\n');
    const partialForm = new FormData();
    partialForm.append('file', new Blob([partialTxt], { type: 'text/plain' }), 'partial-review.txt');
    const partialRes = await fetch(`http://127.0.0.1:${port}/api/exams/extract-mcqs?useAi=false`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
      body: partialForm,
    });
    assert.equal(partialRes.status, 200);
    const partialBody = await partialRes.json();
    assert.equal(partialBody.questions.length, 2);
    assert.equal(partialBody.extractionSummary.totalExtracted, 2);
    assert.equal(partialBody.extractionSummary.needsReviewCount, 1);
    assert.equal(partialBody.questions[1].needsReview, true);
    assert.equal(partialBody.questions[1].approved, false);
  } finally {
    User.findById = origFindById;
    ExtractionSession.create = origSessionCreate;
    ExtractionJob.create = origJobCreate;
    ExtractionJob.updateOne = origJobUpdateOne;
    ExtractionJob.findOne = origJobFindOne;
    ExtractionLock.findOneAndUpdate = origLockFindOneAndUpdate;
    ExtractionLock.updateOne = origLockUpdateOne;
    server.close();
  }
});
