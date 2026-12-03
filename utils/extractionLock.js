const crypto = require('node:crypto');
const mongoose = require('mongoose');

const LOCK_KEY = 'global_mcq_extraction';
const DEFAULT_LEASE_DURATION_MS = 120 * 1000; // 2 minutes
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30 * 1000; // 30 seconds

function isLockModelAvailable(ExtractionLock) {
  if (!ExtractionLock) return false;
  if (mongoose.connection && mongoose.connection.readyState === 1) return true;
  if (ExtractionLock.findOneAndUpdate && ExtractionLock.findOneAndUpdate !== mongoose.Model.findOneAndUpdate) {
    return true;
  }
  return false;
}

async function acquireClusterExtractionLock({
  ownerId,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  ExtractionLock,
} = {}) {
  if (!isLockModelAvailable(ExtractionLock)) {
    return {
      acquired: false,
      statusCode: 503,
      retryAfterSeconds: 10,
      error: 'Extraction service temporarily unavailable (database disconnected).',
      holderId: null,
    };
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseDurationMs);
  const holderId = crypto.randomUUID();

  try {
    const doc = await ExtractionLock.findOneAndUpdate(
      {
        lockKey: LOCK_KEY,
        $or: [
          { holderId: null },
          { leaseExpiresAt: { $lte: now } },
          { leaseExpiresAt: null },
        ],
      },
      {
        $set: {
          lockKey: LOCK_KEY,
          holderId,
          ownerId: String(ownerId || ''),
          acquiredAt: now,
          leaseExpiresAt: expiresAt,
        },
      },
      { upsert: true, new: true }
    );

    if (!doc || doc.holderId !== holderId) {
      return {
        acquired: false,
        statusCode: 429,
        retryAfterSeconds: 15,
        error: 'An MCQ extraction is already processing. Please wait a few seconds and try again.',
        holderId: null,
      };
    }

    return { acquired: true, statusCode: 200, retryAfterSeconds: 0, holderId, leaseExpiresAt: expiresAt };
  } catch (err) {
    if (err && (err.code === 11000 || String(err.message || '').includes('E11000'))) {
      return {
        acquired: false,
        statusCode: 429,
        retryAfterSeconds: 15,
        error: 'An MCQ extraction is already processing. Please wait a few seconds and try again.',
        holderId: null,
      };
    }
    return {
      acquired: false,
      statusCode: 503,
      retryAfterSeconds: 10,
      error: 'Extraction lock acquisition failed due to database error.',
      holderId: null,
    };
  }
}

async function renewClusterExtractionLock({
  holderId,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
  ExtractionLock,
} = {}) {
  if (!holderId || !isLockModelAvailable(ExtractionLock)) {
    return { renewed: false };
  }
  const now = new Date();
  const nextExpiresAt = new Date(now.getTime() + leaseDurationMs);
  try {
    const res = await ExtractionLock.updateOne(
      { lockKey: LOCK_KEY, holderId, leaseExpiresAt: { $gt: now } },
      { $set: { leaseExpiresAt: nextExpiresAt } }
    );
    const renewed = Boolean(res && (res.modifiedCount === 1 || res.matchedCount === 1));
    return { renewed, leaseExpiresAt: renewed ? nextExpiresAt : null };
  } catch (_) {
    return { renewed: false };
  }
}

async function releaseClusterExtractionLock({ holderId, ExtractionLock } = {}) {
  if (!holderId || !isLockModelAvailable(ExtractionLock)) return false;
  try {
    const res = await ExtractionLock.updateOne(
      { lockKey: LOCK_KEY, holderId },
      { $set: { holderId: null, ownerId: null, acquiredAt: null, leaseExpiresAt: null } }
    );
    return Boolean(res && (res.modifiedCount === 1 || res.matchedCount === 1));
  } catch (_) {
    return false;
  }
}

function startLockHeartbeat({
  holderId,
  ExtractionLock,
  intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  leaseDurationMs = DEFAULT_LEASE_DURATION_MS,
} = {}) {
  let leaseLost = false;
  let renewing = false;
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped || renewing || leaseLost) return;
    renewing = true;
    try {
      const res = await renewClusterExtractionLock({ holderId, leaseDurationMs, ExtractionLock });
      if (!res.renewed) {
        leaseLost = true;
      }
    } catch (_) {
      leaseLost = true;
    } finally {
      renewing = false;
    }
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    isLeaseLost: () => leaseLost,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

module.exports = {
  LOCK_KEY,
  DEFAULT_LEASE_DURATION_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  acquireClusterExtractionLock,
  renewClusterExtractionLock,
  releaseClusterExtractionLock,
  startLockHeartbeat,
};
