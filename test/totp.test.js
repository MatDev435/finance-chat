import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode, base32Encode, generateSecret, groupSecret, hotp, normalizeTotpCode, otpauthUri, qrDataUri, totp, verifyTotp,
} from '../src/totp.js';

// RFC 4226 appendix D and RFC 6238 appendix B use this ASCII secret.
const RFC_SECRET = Buffer.from('12345678901234567890');

test('HOTP matches the RFC 4226 test values', () => {
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  expected.forEach((value, counter) => assert.equal(hotp(RFC_SECRET, counter), value, `counter ${counter}`));
});

test('TOTP (SHA-1) matches the RFC 6238 test values', () => {
  const vectors = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];
  for (const [seconds, value] of vectors) assert.equal(totp(RFC_SECRET, seconds * 1000, { digits: 8 }), value, `t=${seconds}`);
  // The 6-digit codes the apps show are the last 6 digits of the same values.
  assert.equal(totp(RFC_SECRET, 59 * 1000), '287082');
});

test('Base32 round-trips and decodes what the apps encode', () => {
  assert.equal(base32Encode(RFC_SECRET), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), RFC_SECRET);
  const secret = generateSecret();
  assert.match(secret, /^[A-Z2-7]{32}$/, '20 random bytes, 32 Base32 characters');
  assert.equal(base32Encode(base32Decode(secret)), secret);
  assert.throws(() => base32Decode('not base32!'));
  assert.equal(groupSecret('ABCDEFGHIJ'), 'ABCD EFGH IJ');
});

test('codes are verified with one step of clock tolerance and never twice', () => {
  const secret = base32Encode(RFC_SECRET);
  const now = 1111111111 * 1000;
  const code = totp(RFC_SECRET, now);
  const step = Math.floor(now / 30000);
  assert.equal(verifyTotp(secret, code, { now }), step);
  assert.equal(verifyTotp(secret, totp(RFC_SECRET, now - 30000), { now }), step - 1, 'previous step accepted');
  assert.equal(verifyTotp(secret, totp(RFC_SECRET, now + 30000), { now }), step + 1, 'next step accepted');
  assert.equal(verifyTotp(secret, totp(RFC_SECRET, now - 60000), { now }), null, 'two steps away refused');
  assert.equal(verifyTotp(secret, code, { now, lastStep: step }), null, 'a used step is refused');
  assert.equal(verifyTotp(secret, totp(RFC_SECRET, now - 30000), { now, lastStep: step }), null, 'older steps too');
  assert.equal(verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, { now }), step, 'spaces are ignored');
  assert.equal(verifyTotp(secret, '12345', { now }), null);
  assert.equal(verifyTotp(secret, undefined, { now }), null);
});

test('only 6-digit codes are accepted as input', () => {
  assert.equal(normalizeTotpCode('123 456'), '123456');
  assert.equal(normalizeTotpCode('123-456'), '123456');
  assert.equal(normalizeTotpCode('12345a'), null);
  assert.equal(normalizeTotpCode('1234567'), null);
  assert.equal(normalizeTotpCode(123456), null);
});

test('the otpauth URI uses the standard parameters and escapes the account', () => {
  const uri = otpauthUri({ secret: 'JBSWY3DPEHPK3PXP', account: 'ana.silva' });
  assert.equal(uri, 'otpauth://totp/Finance%20Chat:ana.silva?secret=JBSWY3DPEHPK3PXP&issuer=Finance%20Chat&algorithm=SHA1&digits=6&period=30');
  assert.match(otpauthUri({ secret: 'A', account: 'a b/c' }), /^otpauth:\/\/totp\/Finance%20Chat:a%20b%2Fc\?/);
});

test('the QR code is an SVG data URI with black modules on white', () => {
  const uri = qrDataUri('otpauth://totp/Finance%20Chat:ana?secret=JBSWY3DPEHPK3PXP&issuer=Finance%20Chat');
  assert.match(uri, /^data:image\/svg\+xml;base64,/);
  const svg = Buffer.from(uri.split(',')[1], 'base64').toString('utf8');
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 (\d+) \1"/);
  assert.match(svg, /<rect width="\d+" height="\d+" fill="#fff"\/><path fill="#000" d="M/);
});
