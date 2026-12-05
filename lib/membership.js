'use strict';
const crypto = require('node:crypto');

function summarizeMembership(profile, now = Date.now()) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)
      || typeof profile.plan !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(profile.plan)) throw Error('Invalid Mirasim membership profile');
  const tsNow = Number.isFinite(now) ? now : Date.now();
  const value = profile.plan_exp;
  let expiry = null;
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value > 0) expiry = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) {
        if (n > 0) expiry = n < 1e12 ? n * 1000 : n;
      } else if (/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(trimmed)) {
        const parsed = Date.parse(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) expiry = parsed;
      }
    }
  }
  const validExpiry = expiry !== null && Number.isFinite(new Date(expiry).getTime()) ? expiry : null;
  return { source: 'Mirasim /auth/me', available: true, stale: false, observed_at: new Date(tsNow).toISOString(),
    plan: profile.plan, expires_at: validExpiry === null ? null : new Date(validExpiry).toISOString(),
    status: validExpiry === null ? 'expiry_unknown' : validExpiry <= tsNow ? 'expired' : 'active',
    // Used only to bind persisted automation history to the actual Mira identity.
    account_ref: typeof profile.id === 'string' && profile.id.trim().length > 0
      ? crypto.createHash('sha256').update(profile.id).digest('hex') : null };
}

module.exports = { summarizeMembership };
