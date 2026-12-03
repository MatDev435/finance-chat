import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import qrcode from 'qrcode-generator';

/**
 * TOTP (RFC 6238) over HOTP (RFC 4226) with the parameters every authenticator
 * app understands: HMAC-SHA1, 6 digits, 30-second steps, a 20-byte secret in
 * Base32 (Google Authenticator, Microsoft Authenticator, 1Password, Bitwarden,
 * Authy, Aegis...). Apps ignore other algorithms or lengths without warning, so
 * these values are fixed.
 */
export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
export const SECRET_BYTES = 20;
/** Steps accepted before and after the current one (phones with a clock slightly off). */
export const TOTP_WINDOW = 1;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error('Invalid Base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateSecret() {
  return base32Encode(randomBytes(SECRET_BYTES));
}

/** HOTP value for a counter (RFC 4226, dynamic truncation). `secret` is a Buffer. */
export function hotp(secret, counter, { digits = TOTP_DIGITS, algorithm = 'sha1' } = {}) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac(algorithm, secret).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function timeStep(timeMs, stepSeconds = TOTP_STEP_SECONDS) {
  return Math.floor(timeMs / 1000 / stepSeconds);
}

export function totp(secret, timeMs, options = {}) {
  return hotp(secret, timeStep(timeMs, options.stepSeconds), options);
}

/** "123 456", "123-456" → "123456"; anything else that is not 6 digits → null. */
export function normalizeTotpCode(input) {
  if (typeof input !== 'string' || input.length > 20) return null;
  const digits = input.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

function sameCode(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Checks a code against the Base32 secret. Returns the matched time step, or
 * null. A step at or before `lastStep` is refused, so a code (or an older one
 * seen by someone else) can never be used twice.
 */
export function verifyTotp(secretBase32, input, { now = Date.now(), lastStep = null, window = TOTP_WINDOW } = {}) {
  const code = normalizeTotpCode(input);
  if (!code) return null;
  const secret = base32Decode(secretBase32);
  const current = timeStep(now);
  let matched = null;
  // Every candidate is computed (no early exit), so the timing does not reveal which step matched.
  for (let offset = -window; offset <= window; offset += 1) {
    const step = current + offset;
    if (step < 0) continue;
    if (sameCode(hotp(secret, step), code) && (lastStep === null || step > lastStep) && matched === null) matched = step;
  }
  return matched;
}

/** otpauth:// URI read by the apps from the QR code (issuer shown as the app name). */
export function otpauthUri({ secret, account, issuer = 'Finance Chat' }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, '%20')}`;
}

/** "JBSWY3DPEHPK3PXP..." → "JBSW Y3DP EHPK 3PXP ..." (easier to type by hand). */
export function groupSecret(secret) {
  return secret.replace(/(.{4})(?=.)/g, '$1 ');
}

/** The QR code as an SVG data URI: black modules on white with the standard quiet zone (scans in any theme). */
export function qrDataUri(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const margin = 4;
  const size = count + margin * 2;
  let path = '';
  for (let row = 0; row < count; row += 1) {
    for (let column = 0; column < count; column += 1) {
      if (qr.isDark(row, column)) path += `M${column + margin} ${row + margin}h1v1h-1z`;
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}
