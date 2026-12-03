const test = require('node:test');
const assert = require('node:assert/strict');
const {
  acquireClusterExtractionLock,
  renewClusterExtractionLock,
  releaseClusterExtractionLock,
  startLockHeartbeat,
} = require('../utils/extractionLock');

function makeMockLockModel({ failDb = false } = {}) {
  let doc = null;
  return {
    async findOneAndUpdate(filter, update) {
      if (failDb) throw new Error('MongoDB connection lost');
      const now = new Date();
      const canAcquire =
        !doc ||
        doc.holderId === null ||
        !doc.leaseExpiresAt ||
        doc.leaseExpiresAt <= now;
      if (!canAcquire) {
        const err = new Error('E11000 duplicate key error');
        err.code = 11000;
        throw err;
      }
      doc = { ...update.$set };
      return { ...doc };
    },
    async updateOne(filter, update) {
      if (failDb) throw new Error('MongoDB connection lost');
      if (!doc || doc.lockKey !== filter.lockKey || doc.holderId !== filter.holderId) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      if (filter.leaseExpiresAt?.$gt && doc.leaseExpiresAt <= filter.leaseExpiresAt.$gt) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      Object.assign(doc, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    _getDoc: () => doc,
  };
}

test('Cluster lock: Worker A acquires, Worker B gets 429, renewal blocks B, wrong owner cannot release, release allows B, expired lease recovers', async () => {
  const ExtractionLock = makeMockLockModel();

  const a = await acquireClusterExtractionLock({ ownerId: 'worker-a', leaseDurationMs: 120, ExtractionLock });
  assert.equal(a.acquired, true);
  assert.ok(a.holderId);

  const b1 = await acquireClusterExtractionLock({ ownerId: 'worker-b', leaseDurationMs: 120, ExtractionLock });
  assert.equal(b1.acquired, false);
  assert.equal(b1.statusCode, 429);

  // Worker A renews; Worker B still gets 429
  const renA = await renewClusterExtractionLock({ holderId: a.holderId, leaseDurationMs: 120, ExtractionLock });
  assert.equal(renA.renewed, true);
  const b2 = await acquireClusterExtractionLock({ ownerId: 'worker-b', leaseDurationMs: 120, ExtractionLock });
  assert.equal(b2.acquired, false);
  assert.equal(b2.statusCode, 429);

  // Wrong owner cannot renew or release
  const wrongRen = await renewClusterExtractionLock({ holderId: 'wrong', leaseDurationMs: 120, ExtractionLock });
  assert.equal(wrongRen.renewed, false);
  assert.equal(await releaseClusterExtractionLock({ holderId: 'wrong', ExtractionLock }), false);

  // Correct owner releases -> Worker B acquires
  assert.equal(await releaseClusterExtractionLock({ holderId: a.holderId, ExtractionLock }), true);
  const b3 = await acquireClusterExtractionLock({ ownerId: 'worker-b', leaseDurationMs: 60, ExtractionLock });
  assert.equal(b3.acquired, true);

  // Wait for Worker B lease to expire -> Worker A recovers stale lease
  await new Promise((r) => setTimeout(r, 75));
  const a2 = await acquireClusterExtractionLock({ ownerId: 'worker-a', leaseDurationMs: 120, ExtractionLock });
  assert.equal(a2.acquired, true);
  assert.notEqual(a2.holderId, b3.holderId);
});

test('Cluster lock fails closed (503) when MongoDB is unavailable', async () => {
  const ExtractionLock = makeMockLockModel({ failDb: true });
  const res = await acquireClusterExtractionLock({ ownerId: 'worker-a', ExtractionLock });
  assert.equal(res.acquired, false);
  assert.equal(res.statusCode, 503);
});

test('Heartbeat renews lease and flags isLeaseLost when renewal fails', async () => {
  const ExtractionLock = makeMockLockModel();
  const a = await acquireClusterExtractionLock({ ownerId: 'worker-a', leaseDurationMs: 500, ExtractionLock });
  const hb = startLockHeartbeat({ holderId: a.holderId, ExtractionLock, intervalMs: 25, leaseDurationMs: 500 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hb.isLeaseLost(), false);

  // Simulate another process stealing/clearing the lock
  await releaseClusterExtractionLock({ holderId: a.holderId, ExtractionLock });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hb.isLeaseLost(), true);
  hb.stop();
});
