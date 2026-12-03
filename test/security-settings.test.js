import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryCodesText } from '../public/js/security-settings.js';

test('the recovery codes file names the user and lists one code per line', () => {
  const text = recoveryCodesText('ana', ['abcde-fghjk', 'mnpqr-stuvw'], new Date(2026, 11, 3, 10, 30));
  const lines = text.split('\n');
  assert.equal(lines[0], 'Finance Chat: códigos de recuperação');
  assert.equal(lines[1], 'Usuário: ana');
  assert.match(lines[2], /^Gerados em: 03\/12\/2026/);
  assert.deepEqual(lines.slice(-3), ['abcde-fghjk', 'mnpqr-stuvw', '']);
});

test('a confirmation asks for the app code first, then a passkey; recovery codes are the fallback', async () => {
  const { secondFactorMethods } = await import('../public/js/security-settings.js');
  assert.deepEqual(secondFactorMethods({ totp: false, recoveryCode: false, passkey: false }), { methods: [], blocked: false });
  assert.deepEqual(secondFactorMethods({ totp: true, recoveryCode: true, passkey: false }), { methods: ['code', 'recovery'], blocked: false });
  assert.deepEqual(secondFactorMethods({ totp: true, recoveryCode: true, passkey: true }), { methods: ['code', 'passkey', 'recovery'], blocked: false });
  assert.deepEqual(secondFactorMethods({ totp: false, recoveryCode: false, passkey: true }), { methods: ['passkey'], blocked: false });
  // In the desktop app window passkeys cannot be used: the app code still can.
  assert.deepEqual(secondFactorMethods({ totp: true, recoveryCode: true, passkey: true }, 'desktop'), { methods: ['code', 'recovery'], blocked: false });
  assert.deepEqual(secondFactorMethods({ totp: false, recoveryCode: false, passkey: true }, 'desktop'), { methods: [], blocked: true });
});

test('the passkey card explains why passkeys are off on this address', async () => {
  const { passkeyUnavailableText } = await import('../public/js/security-settings.js');
  assert.equal(passkeyUnavailableText({ available: true }, null), '');
  assert.match(passkeyUnavailableText({ available: false, reason: 'ip' }, null), /endereço é um IP/);
  assert.match(passkeyUnavailableText({ available: false, reason: 'insecure' }, null), /precisam de HTTPS/);
  assert.match(passkeyUnavailableText({ available: true }, 'desktop'), /abra o Finance Chat no navegador/);
  assert.match(passkeyUnavailableText({ available: true }, 'browser'), /não oferece passkeys/);
});
