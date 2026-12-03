import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { forwardedValue } from './http.js';

export const RP_NAME = 'Finance Chat';
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MAX_PASSKEYS = 20;
const MAX_NAME_LENGTH = 60;
// ES256 and RS256 cover every platform authenticator and password manager; EdDSA for security keys.
const ALGORITHMS = [-8, -7, -257];

function passkeyError(code, message, field) {
  return Object.assign(new Error(message), { code, field });
}

/**
 * Where passkeys can be used for this request. WebAuthn needs a secure context
 * (HTTPS, or http://localhost) and a domain name as the relying party: an
 * address typed as an IP never works. The relying party is the host the
 * browser used (Host, or X-Forwarded-Host behind a trusted proxy), so the same
 * server works by domain with HTTPS (passkeys on) and by IP on the local network
 * (passkeys off). A forged header cannot produce a valid passkey: the browser
 * signs the real origin and each passkey is bound to the domain it was made on.
 */
export function relyingParty(request, { trustProxy = false } = {}) {
  const host = (trustProxy && forwardedValue(request.headers['x-forwarded-host'])[0]) || request.headers.host;
  const https = Boolean(request.socket?.encrypted) || forwardedValue(request.headers['x-forwarded-proto'])[0] === 'https';
  let url;
  try {
    url = new URL(`${https ? 'https' : 'http'}://${host}`);
  } catch {
    return { available: false, reason: 'host' };
  }
  if (!host || url.username || url.password || url.pathname !== '/') return { available: false, reason: 'host' };
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname)) return { available: false, reason: 'ip' };
  const localhost = hostname === 'localhost' || hostname.endsWith('.localhost');
  if (!https && !localhost) return { available: false, reason: 'insecure' };
  return { available: true, rpID: hostname, origin: url.origin };
}

/** Short-lived, single-use WebAuthn challenges, kept in memory (a restart only cancels pending prompts). */
export function createChallengeStore({ now = Date.now, ttlMs = CHALLENGE_TTL_MS, maxEntries = 10_000 } = {}) {
  const entries = new Map();

  function prune(time) {
    for (const [id, entry] of entries) if (entry.expiresAt <= time) entries.delete(id);
    for (const id of entries.keys()) {
      if (entries.size < maxEntries) break;
      entries.delete(id);
    }
  }

  return {
    create(data) {
      const time = now();
      prune(time);
      const id = randomUUID();
      entries.set(id, { ...data, expiresAt: time + ttlMs });
      return id;
    },
    /** Returns and forgets the challenge (a failed attempt needs a new prompt). */
    take(id) {
      if (typeof id !== 'string') return null;
      const entry = entries.get(id);
      entries.delete(id);
      if (!entry || entry.expiresAt <= now()) return null;
      return entry;
    },
  };
}

function cleanName(input, fallback) {
  const name = typeof input === 'string' ? input.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_LENGTH) : '';
  return name || fallback;
}

/**
 * Passkeys of each user (WebAuthn with @simplewebauthn/server). Registration and
 * sign-in require user verification (fingerprint, face, PIN), so a passkey
 * stands for two factors. The stored public key is not secret; the private key
 * never leaves the user's device or password manager.
 */
export function createPasskeys(db, { now = Date.now, challenges = createChallengeStore({ now }) } = {}) {
  const sql = {
    handle: db.prepare('SELECT webauthn_id FROM users WHERE id = ?').pluck(),
    setHandle: db.prepare('UPDATE users SET webauthn_id = ? WHERE id = ? AND webauthn_id IS NULL'),
    list: db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at'),
    byId: db.prepare('SELECT * FROM passkeys WHERE id = ?'),
    count: db.prepare('SELECT COUNT(*) FROM passkeys WHERE user_id = ?').pluck(),
    countFor: db.prepare('SELECT COUNT(*) FROM passkeys WHERE user_id = ? AND rp_id = ?').pluck(),
    insert: db.prepare(`
      INSERT INTO passkeys (id, user_id, public_key, counter, transports, rp_id, name, device_type, backed_up, created_at)
      VALUES (@id, @userId, @publicKey, @counter, @transports, @rpId, @name, @deviceType, @backedUp, @createdAt)`),
    used: db.prepare('UPDATE passkeys SET counter = ?, backed_up = ?, last_used_at = ? WHERE id = ?'),
    remove: db.prepare('DELETE FROM passkeys WHERE user_id = ? AND id = ?'),
  };

  /** Random, stable WebAuthn user handle (never the numeric id or the username). */
  function userHandle(userId) {
    let handle = sql.handle.get(userId);
    if (!handle) {
      sql.setHandle.run(randomBytes(32).toString('base64url'), userId);
      handle = sql.handle.get(userId);
    }
    return handle;
  }

  const summary = (row) => ({
    id: row.id, name: row.name, domain: row.rp_id, createdAt: row.created_at, lastUsedAt: row.last_used_at,
    synced: Boolean(row.backed_up),
  });

  const descriptor = (row) => ({ id: row.id, transports: row.transports ? JSON.parse(row.transports) : undefined });

  return {
    list(userId) {
      return sql.list.all(userId).map(summary);
    },

    count(userId) {
      return sql.count.get(userId);
    },

    /** Passkeys of the user that work on this domain. */
    countFor(userId, rp) {
      return rp?.available ? sql.countFor.get(userId, rp.rpID) : 0;
    },

    async registrationOptions(user, rp) {
      if (!rp.available) throw passkeyError('PASSKEY_UNAVAILABLE', 'Passkeys precisam de HTTPS e do endereço com o nome do domínio.');
      if (sql.count.get(user.id) >= MAX_PASSKEYS) throw passkeyError('TOO_MANY_PASSKEYS', `Cada usuário pode ter até ${MAX_PASSKEYS} passkeys. Remova uma antes de adicionar outra.`);
      const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID: rp.rpID,
        userName: user.username,
        userDisplayName: user.username,
        userID: Buffer.from(userHandle(user.id), 'base64url'),
        attestationType: 'none',
        // The same authenticator is not registered twice for this domain.
        excludeCredentials: sql.list.all(user.id).filter((row) => row.rp_id === rp.rpID).map(descriptor),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        supportedAlgorithmIDs: ALGORITHMS,
      });
      const challengeId = challenges.create({ purpose: 'register', userId: user.id, challenge: options.challenge, rp });
      return { challengeId, options };
    },

    async register(user, rp, { challengeId, response, name }) {
      const pending = challenges.take(challengeId);
      if (!pending || pending.purpose !== 'register' || pending.userId !== user.id || pending.rp.origin !== rp.origin) {
        throw passkeyError('PASSKEY_EXPIRED', 'O pedido da passkey expirou. Tente de novo.');
      }
      let verification;
      try {
        verification = await verifyRegistrationResponse({
          response, expectedChallenge: pending.challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID,
          requireUserVerification: true, supportedAlgorithmIDs: ALGORITHMS,
        });
      } catch {
        verification = { verified: false };
      }
      if (!verification.verified) throw passkeyError('PASSKEY_INVALID', 'Não foi possível confirmar a passkey. Tente de novo.');
      const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
      if (sql.byId.get(credential.id)) throw passkeyError('PASSKEY_EXISTS', 'Essa passkey já está cadastrada.');
      const row = {
        id: credential.id,
        userId: user.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports: credential.transports?.length ? JSON.stringify(credential.transports) : null,
        rpId: rp.rpID,
        name: cleanName(name, `Passkey ${sql.count.get(user.id) + 1}`),
        deviceType: credentialDeviceType,
        backedUp: credentialBackedUp ? 1 : 0,
        createdAt: now(),
      };
      sql.insert.run(row);
      return summary(sql.byId.get(row.id));
    },

    /**
     * Options to sign in or confirm with a passkey. Without `userId` any passkey of
     * this domain may answer (sign-in without typing the username); with it, only
     * that user's passkeys (second step of the login, re-authentication).
     */
    async authenticationOptions(rp, { purpose, userId = null }) {
      if (!rp.available) throw passkeyError('PASSKEY_UNAVAILABLE', 'Passkeys precisam de HTTPS e do endereço com o nome do domínio.');
      const allowCredentials = userId === null ? [] : sql.list.all(userId).filter((row) => row.rp_id === rp.rpID).map(descriptor);
      if (userId !== null && !allowCredentials.length) throw passkeyError('NO_PASSKEY', 'Nenhuma passkey cadastrada funciona neste endereço.');
      const options = await generateAuthenticationOptions({ rpID: rp.rpID, allowCredentials, userVerification: 'required' });
      const challengeId = challenges.create({ purpose, userId, challenge: options.challenge, rp });
      return { challengeId, options };
    },

    /** Verifies a passkey answer. Returns { userId, passkeyId }; throws PASSKEY_INVALID or PASSKEY_EXPIRED. */
    async authenticate(rp, { challengeId, response, purpose, userId = null }) {
      const pending = challenges.take(challengeId);
      if (!pending || pending.purpose !== purpose || pending.userId !== userId || !rp.available || pending.rp.origin !== rp.origin) {
        throw passkeyError('PASSKEY_EXPIRED', 'O pedido da passkey expirou. Tente de novo.');
      }
      const row = typeof response?.id === 'string' ? sql.byId.get(response.id) : null;
      // The passkey must belong to the expected user (when there is one) and to this domain.
      const invalid = () => passkeyError('PASSKEY_INVALID', 'Não foi possível confirmar com essa passkey.');
      if (!row || row.rp_id !== rp.rpID || (userId !== null && row.user_id !== userId)) throw invalid();
      let verification;
      try {
        verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge: pending.challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.rpID,
          credential: { id: row.id, publicKey: Buffer.from(row.public_key, 'base64url'), counter: row.counter, transports: descriptor(row).transports },
          requireUserVerification: true,
        });
      } catch {
        verification = { verified: false };
      }
      if (!verification.verified) throw invalid();
      const { newCounter, credentialBackedUp } = verification.authenticationInfo;
      sql.used.run(newCounter, credentialBackedUp ? 1 : 0, now(), row.id);
      return { userId: row.user_id, passkeyId: row.id };
    },

    remove(userId, id) {
      if (typeof id !== 'string' || sql.remove.run(userId, id).changes !== 1) throw passkeyError('PASSKEY_NOT_FOUND', 'Essa passkey não existe mais.');
    },
  };
}
