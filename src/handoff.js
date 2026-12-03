import { createHash, randomBytes, randomInt } from 'node:crypto';

/** Time to sign in and authorize in the browser. */
export const HANDOFF_TTL_MS = 5 * 60 * 1000;
// No 0/O, 1/I: the code is compared by eye with the one in the app.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const tokenHash = (token) => createHash('sha256').update(token).digest('base64url');

export function generateHandoffCode() {
  let code = '';
  for (let index = 0; index < 8; index += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * Sign-in of the desktop app through the system browser, where passkeys and
 * password managers work. The app asks for a request (public id for the
 * browser link, secret poll token kept by the app, a short code shown on both
 * sides), opens the link in the browser and polls; the user, signed in there,
 * checks the code and authorizes; the next poll gives the app its own session.
 * Requests live in memory for 5 minutes and are used once.
 */
export function createHandoffs({ now = Date.now, ttlMs = HANDOFF_TTL_MS, maxEntries = 1000 } = {}) {
  const byId = new Map();
  const byToken = new Map();

  function drop(id) {
    const entry = byId.get(id);
    if (!entry) return;
    byId.delete(id);
    byToken.delete(entry.tokenHash);
  }

  function prune(time) {
    for (const [id, entry] of byId) if (entry.expiresAt <= time) drop(id);
    for (const id of byId.keys()) {
      if (byId.size < maxEntries) break;
      drop(id);
    }
  }

  /** A pending request that has not expired. */
  function pending(id) {
    const entry = typeof id === 'string' ? byId.get(id) : null;
    if (!entry || entry.expiresAt <= now()) return null;
    return entry.status === 'pending' ? entry : null;
  }

  return {
    ttlMs,

    /** New request from the app. `ip` is only shown to the person authorizing (same network or not). */
    start({ ip = null } = {}) {
      const time = now();
      prune(time);
      const id = randomBytes(16).toString('base64url');
      const pollToken = randomBytes(32).toString('base64url');
      const entry = { id, tokenHash: tokenHash(pollToken), code: generateHandoffCode(), ip, createdAt: time, expiresAt: time + ttlMs, status: 'pending', userId: null };
      byId.set(id, entry);
      byToken.set(entry.tokenHash, id);
      return { id, pollToken, code: entry.code, expiresAt: entry.expiresAt };
    },

    /** What the browser shows before the decision (null when expired, used or unknown). */
    view(id, { ip = null } = {}) {
      const entry = pending(id);
      if (!entry) return null;
      return { code: entry.code, createdAt: entry.createdAt, expiresAt: entry.expiresAt, sameNetwork: entry.ip === null || entry.ip === ip };
    },

    approve(id, userId) {
      const entry = pending(id);
      if (!entry) return false;
      entry.status = 'approved';
      entry.userId = userId;
      return true;
    },

    deny(id) {
      const entry = pending(id);
      if (!entry) return false;
      entry.status = 'denied';
      return true;
    },

    /**
     * The app asks for the result: pending, approved (once: the request is
     * then forgotten), denied or expired (also for an unknown token).
     */
    poll(pollToken) {
      if (typeof pollToken !== 'string' || pollToken.length > 128) return { status: 'expired' };
      const id = byToken.get(tokenHash(pollToken));
      const entry = id ? byId.get(id) : null;
      if (!entry || entry.expiresAt <= now()) {
        if (entry) drop(entry.id);
        return { status: 'expired' };
      }
      if (entry.status === 'pending') return { status: 'pending', expiresAt: entry.expiresAt };
      drop(entry.id);
      return entry.status === 'approved' ? { status: 'approved', userId: entry.userId } : { status: 'denied' };
    },
  };
}
