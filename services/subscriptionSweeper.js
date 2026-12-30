const crypto = require('crypto');
const SubscriptionJobLock = require('../models/SubscriptionJobLock');
const { syncAllSubscriptionStatuses } = require('./subscriptionService');

const LOCK_ID = 'subscription-status-sweeper';
const LEASE_MS = 5 * 60 * 1000; // 5 minutes
const SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

let intervalHandle = null;

async function acquireSweeperLock(ownerId, now = new Date()) {
  const expiresAt = new Date(now.getTime() + LEASE_MS);
  try {
    const doc = await SubscriptionJobLock.findOneAndUpdate(
      {
        _id: LOCK_ID,
        $or: [
          { expiresAt: { $lte: now } },
          { ownerId },
        ],
      },
      { $set: { ownerId, expiresAt } },
      { upsert: true, new: true }
    );
    return doc && doc.ownerId === ownerId;
  } catch (err) {
    // E11000 duplicate key means another worker won the race
    if (err && err.code === 11000) return false;
    return false;
  }
}

async function releaseSweeperLock(ownerId) {
  try {
    await SubscriptionJobLock.deleteOne({ _id: LOCK_ID, ownerId });
  } catch (_) {}
}

async function runSubscriptionSweep({ now = new Date() } = {}) {
  const ownerId = crypto.randomUUID();
  const acquired = await acquireSweeperLock(ownerId, now);
  if (!acquired) {
    return { skipped: true, reason: 'lock_held' };
  }
  try {
    const result = await syncAllSubscriptionStatuses({ now });
    return { skipped: false, ...result };
  } finally {
    await releaseSweeperLock(ownerId);
  }
}

function startSubscriptionSweeper({ runOnStartup = true } = {}) {
  if (runOnStartup) {
    void runSubscriptionSweep().catch((err) => {
      console.error('[SubscriptionSweeper] Startup sweep failed:', err.message);
    });
  }
  if (intervalHandle) return intervalHandle;
  intervalHandle = setInterval(() => {
    void runSubscriptionSweep().catch((err) => {
      console.error('[SubscriptionSweeper] Sweep failed:', err.message);
    });
  }, SWEEP_INTERVAL_MS);
  if (typeof intervalHandle.unref === 'function') {
    intervalHandle.unref();
  }
  return intervalHandle;
}

async function triggerSubscriptionSweepOnDemand({ now = new Date() } = {}) {
  return runSubscriptionSweep({ now });
}

module.exports = {
  acquireSweeperLock,
  releaseSweeperLock,
  runSubscriptionSweep,
  startSubscriptionSweeper,
  triggerSubscriptionSweepOnDemand,
};
