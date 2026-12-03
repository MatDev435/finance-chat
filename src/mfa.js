import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { deriveKey } from './secrets.js';
import { generateSecret, verifyTotp } from './totp.js';

/** An authenticator app being set up must be confirmed within this time. */
export const TOTP_SETUP_TTL_MS = 30 * 60 * 1000;
export const RECOVERY_CODE_COUNT = 10;
/** Second step of a login (password accepted, code still missing). */
export const MFA_TICKET_TTL_MS = 5 * 60 * 1000;

// No 0/o, 1/l/i: the codes are copied by hand from paper.
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RECOVERY_LENGTH = 10;

function mfaError(code, message, field) {
  return Object.assign(new Error(message), { code, field });
}

/** "ABCDE-FGHJK", "abcde fghjk" → "abcdefghjk"; anything else → null. */
export function normalizeRecoveryCode(input) {
  if (typeof input !== 'string' || input.length > 40) return null;
  const clean = input.toLowerCase().replace(/[\s-]/g, '');
  if (clean.length !== RECOVERY_LENGTH) return null;
  return [...clean].every((char) => RECOVERY_ALPHABET.includes(char)) ? clean : null;
}

export function generateRecoveryCode() {
  let code = '';
  for (let index = 0; index < RECOVERY_LENGTH; index += 1) code += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/**
 * Second factor of each user: the authenticator app (TOTP) and its one-time
 * recovery codes. The TOTP secret is sealed with AES-256-GCM (its own key
 * derived from APP_SECRET, bound to the user id); recovery codes are stored
 * only as HMAC-SHA256 digests keyed with APP_SECRET (useless without it).
 */
export function createMfaStore(db, { secretBox, appSecret, now = Date.now }) {
  const recoveryKey = deriveKey(appSecret, 'recovery-code-v1');
  const context = (userId) => `user:${userId}:totp`;
  const digest = (userId, code) => createHmac('sha256', recoveryKey).update(`${userId}:${code}`).digest('hex');

  const sql = {
    totp: db.prepare('SELECT secret, confirmed_at, last_step, created_at FROM totp_credentials WHERE user_id = ?'),
    saveSetup: db.prepare(`
      INSERT INTO totp_credentials (user_id, secret, confirmed_at, last_step, created_at) VALUES (?, ?, NULL, NULL, ?)
      ON CONFLICT(user_id) DO UPDATE SET secret = excluded.secret, confirmed_at = NULL, last_step = NULL, created_at = excluded.created_at`),
    confirm: db.prepare('UPDATE totp_credentials SET confirmed_at = ?, last_step = ? WHERE user_id = ? AND confirmed_at IS NULL'),
    useStep: db.prepare('UPDATE totp_credentials SET last_step = ? WHERE user_id = ? AND (last_step IS NULL OR last_step < ?)'),
    deleteTotp: db.prepare('DELETE FROM totp_credentials WHERE user_id = ?'),
    deleteCodes: db.prepare('DELETE FROM recovery_codes WHERE user_id = ?'),
    insertCode: db.prepare('INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)'),
    codesLeft: db.prepare('SELECT COUNT(*) FROM recovery_codes WHERE user_id = ? AND used_at IS NULL').pluck(),
    useCode: db.prepare('UPDATE recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL'),
  };

  function confirmedSecret(userId) {
    const row = sql.totp.get(userId);
    if (!row?.confirmed_at) return null;
    return { secret: secretBox.open(row.secret, context(userId)), lastStep: row.last_step };
  }

  const replaceCodes = db.transaction((userId) => {
    sql.deleteCodes.run(userId);
    const codes = [];
    const time = now();
    while (codes.length < RECOVERY_CODE_COUNT) {
      const code = generateRecoveryCode();
      try {
        sql.insertCode.run(userId, digest(userId, normalizeRecoveryCode(code)), time);
        codes.push(code);
      } catch (error) {
        if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error; // astronomically unlikely: draw another
      }
    }
    return codes;
  });

  const confirmTransaction = db.transaction((userId, step) => {
    if (sql.confirm.run(now(), step, userId).changes !== 1) return null;
    return replaceCodes(userId);
  });

  return {
    status(userId) {
      const row = sql.totp.get(userId);
      const enabled = Boolean(row?.confirmed_at);
      return { totp: enabled, totpSince: enabled ? row.confirmed_at : null, recoveryCodesLeft: enabled ? sql.codesLeft.get(userId) : 0 };
    },

    totpEnabled(userId) {
      return Boolean(sql.totp.get(userId)?.confirmed_at);
    },

    /** Starts (or restarts) the setup of an authenticator app. Returns the new Base32 secret. */
    beginTotp(userId) {
      if (this.totpEnabled(userId)) throw mfaError('TOTP_ALREADY_ENABLED', 'O app autenticador já está ativo. Desative-o antes de configurar outro.');
      const secret = generateSecret();
      sql.saveSetup.run(userId, secretBox.seal(secret, context(userId)), now());
      return secret;
    },

    /** Confirms the setup with a code from the app. Returns the recovery codes (shown once). */
    confirmTotp(userId, code) {
      const row = sql.totp.get(userId);
      if (!row || row.confirmed_at) throw mfaError('NO_TOTP_SETUP', 'Comece a configuração do app autenticador novamente.');
      if (now() - row.created_at > TOTP_SETUP_TTL_MS) throw mfaError('NO_TOTP_SETUP', 'A configuração expirou. Comece novamente e leia o novo QR code.');
      const step = verifyTotp(secretBox.open(row.secret, context(userId)), code, { now: now() });
      if (step === null) throw mfaError('INVALID_CODE', 'Código incorreto. Confira se o relógio do celular está certo e digite o código atual do app.', 'code');
      const codes = confirmTransaction(userId, step);
      if (!codes) throw mfaError('NO_TOTP_SETUP', 'Comece a configuração do app autenticador novamente.');
      return codes;
    },

    /** Checks a code of the active app; a code is accepted only once. */
    verifyTotp(userId, code) {
      const credential = confirmedSecret(userId);
      if (!credential) return false;
      const step = verifyTotp(credential.secret, code, { now: now(), lastStep: credential.lastStep });
      // The conditional update makes two parallel requests with the same code succeed only once.
      return step !== null && sql.useStep.run(step, userId, step).changes === 1;
    },

    /** Spends one recovery code. */
    useRecoveryCode(userId, input) {
      if (!this.totpEnabled(userId)) return false;
      const code = normalizeRecoveryCode(input);
      if (!code) return false;
      return sql.useCode.run(now(), userId, digest(userId, code)).changes === 1;
    },

    regenerateRecoveryCodes(userId) {
      if (!this.totpEnabled(userId)) throw mfaError('TOTP_NOT_ENABLED', 'Ative o app autenticador primeiro.');
      return replaceCodes(userId);
    },

    disableTotp: db.transaction((userId) => {
      sql.deleteTotp.run(userId);
      sql.deleteCodes.run(userId);
    }),
  };
}

/**
 * Login tickets: after a correct password, a short-lived signed token (in an
 * HttpOnly cookie) stands for "password checked, second factor pending". It is
 * accepted once.
 */
export function createMfaTickets(appSecret, { now = Date.now, ttlMs = MFA_TICKET_TTL_MS } = {}) {
  const key = deriveKey(appSecret, 'mfa-ticket-v1');
  const sign = (data) => createHmac('sha256', key).update(data).digest();
  const used = new Map();

  function prune(time) {
    for (const [nonce, expiresAt] of used) if (expiresAt <= time) used.delete(nonce);
  }

  function read(token) {
    if (typeof token !== 'string' || token.length > 512) return null;
    const [version, payload, provided] = token.split('.');
    if (version !== 'm1' || !payload || !provided) return null;
    const expected = sign(`m1.${payload}`);
    const actual = Buffer.from(provided, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    try {
      const { u, n, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!Number.isInteger(u) || typeof n !== 'string' || !Number.isFinite(e) || e <= now() || used.has(n)) return null;
      return { userId: u, nonce: n, expiresAt: e };
    } catch {
      return null;
    }
  }

  return {
    ttlMs,
    issue(userId) {
      const expiresAt = now() + ttlMs;
      const payload = Buffer.from(JSON.stringify({ u: userId, n: randomBytes(16).toString('base64url'), e: expiresAt })).toString('base64url');
      return { token: `m1.${payload}.${sign(`m1.${payload}`).toString('base64url')}`, expiresAt };
    },
    /** The user id of a valid, unused ticket (it stays usable: a wrong code can be retried). */
    peek: read,
    /** Accepts the ticket once. */
    consume(token) {
      const ticket = read(token);
      if (!ticket) return null;
      prune(now());
      used.set(ticket.nonce, ticket.expiresAt);
      return ticket;
    },
  };
}
