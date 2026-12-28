const MODULE_ACCESS_STATES = new Set(['unlocked', 'locked', 'scheduled']);

/**
 * Parses an ISO-8601 timestamp or naive datetime string in IST (+05:30).
 */
function parseIstUnlockAt(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(str)) {
    const d = new Date(str);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const normalized = str.includes('T') ? str : str.replace(' ', 'T');
  const d = new Date(`${normalized}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatIstIso(date) {
  if (!date) return null;
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return null;
  const istMs = d.getTime() + 330 * 60 * 1000;
  return new Date(istMs).toISOString().replace('Z', '+05:30');
}

function resolveEffectiveModuleAccess(mod, now = new Date()) {
  const accessState = MODULE_ACCESS_STATES.has(mod?.accessState) ? mod.accessState : 'unlocked';
  const unlockAt = mod?.unlockAt ? new Date(mod.unlockAt) : null;
  if (accessState === 'unlocked') {
    return { configuredState: 'unlocked', effectiveState: 'unlocked', isLocked: false, unlockAt };
  }
  if (accessState === 'locked') {
    return { configuredState: 'locked', effectiveState: 'locked', isLocked: true, unlockAt };
  }
  if (unlockAt && !Number.isNaN(unlockAt.getTime()) && now.getTime() >= unlockAt.getTime()) {
    return { configuredState: 'scheduled', effectiveState: 'unlocked', isLocked: false, unlockAt };
  }
  return { configuredState: 'scheduled', effectiveState: 'scheduled', isLocked: true, unlockAt };
}

module.exports = {
  MODULE_ACCESS_STATES,
  parseIstUnlockAt,
  formatIstIso,
  resolveEffectiveModuleAccess,
};
