import test from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, totp } from '../src/totp.js';
import { signedIn, startApp } from './support/app-harness.js';

const PASSWORD = 'senha-forte-1';

/** A controllable clock: authenticator codes are accepted once per 30-second step. */
function clock(start = Date.UTC(2026, 11, 3, 12, 0, 0)) {
  let time = start;
  return { now: () => time, tick: (seconds = 30) => { time += seconds * 1000; } };
}

/** Turns on the authenticator app for a signed-in client; returns its code generator and recovery codes. */
async function enableTotp(client, time) {
  const setup = await client.post('/api/security/totp/setup', { password: PASSWORD });
  assert.equal(setup.status, 200, JSON.stringify(setup.body));
  const secret = base32Decode(setup.body.secret);
  const code = () => totp(secret, time.now());
  const confirm = await client.post('/api/security/totp/confirm', { code: code() });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  time.tick();
  return { code, recoveryCodes: confirm.body.recoveryCodes };
}

test('authenticator setup: password first, QR and key, confirmation with a code, then recovery codes', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const ana = await signedIn(app, 'ana');
  assert.deepEqual((await ana.get('/api/security')).body, {
    ok: true, totp: { enabled: false, since: null }, recoveryCodesLeft: 0, passkeys: { available: false, reason: 'ip', domain: null, items: [] },
    factors: { totp: false, recoveryCode: false, passkey: false },
  });

  const wrong = await ana.post('/api/security/totp/setup', { password: 'errada-123' });
  assert.equal(wrong.status, 403, 'a wrong password is not a session problem (no 401)');
  assert.equal(wrong.body.code, 'INVALID_PASSWORD');
  assert.equal(wrong.body.field, 'password');

  const setup = await ana.post('/api/security/totp/setup', { password: PASSWORD });
  assert.equal(setup.status, 200);
  assert.match(setup.body.secret, /^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
  assert.match(setup.body.uri, /^otpauth:\/\/totp\/Finance%20Chat:ana\?secret=[A-Z2-7]{32}&issuer=Finance%20Chat/);
  assert.match(setup.body.qr, /^data:image\/svg\+xml;base64,/);

  const secret = base32Decode(setup.body.secret);
  assert.equal((await ana.post('/api/security/totp/confirm', { code: '000000' === totp(secret, time.now()) ? '111111' : '000000' })).body.code, 'INVALID_CODE');
  assert.equal((await ana.get('/api/security')).body.totp.enabled, false, 'not active before the confirmation');
  const confirm = await ana.post('/api/security/totp/confirm', { code: totp(secret, time.now()) });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.recoveryCodes.length, 10);
  assert.ok(confirm.body.recoveryCodes.every((code) => /^[a-z2-9]{5}-[a-z2-9]{5}$/.test(code)));
  assert.equal(new Set(confirm.body.recoveryCodes).size, 10);
  assert.deepEqual(confirm.body.security, {
    totp: { enabled: true, since: time.now() }, recoveryCodesLeft: 10, passkeys: { available: false, reason: 'ip', domain: null, items: [] },
    factors: { totp: true, recoveryCode: true, passkey: false },
  });
  // The secret is stored sealed, never in clear text.
  const stored = app.db.prepare('SELECT secret FROM totp_credentials').pluck().get();
  assert.ok(!stored.includes(setup.body.secret.replace(/ /g, '')));
  assert.ok(app.db.prepare('SELECT code_hash FROM recovery_codes').pluck().all().every((hash) => /^[0-9a-f]{64}$/.test(hash)));

  const again = await ana.post('/api/security/totp/setup', { password: PASSWORD, code: totp(secret, time.now() + 30000) });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'TOTP_ALREADY_ENABLED');
  await app.close();
});

test('an unconfirmed setup expires after 30 minutes', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const ana = await signedIn(app, 'ana');
  const setup = await ana.post('/api/security/totp/setup', { password: PASSWORD });
  time.tick(31 * 60);
  const late = await ana.post('/api/security/totp/confirm', { code: totp(base32Decode(setup.body.secret), time.now()) });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'NO_TOTP_SETUP');
  await app.close();
});

test('login with the authenticator: no session until the code, codes work once', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const { code } = await enableTotp(await signedIn(app, 'ana'), time);

  const browser = app.client();
  const login = await browser.post('/api/auth/login', { username: 'ana', password: PASSWORD });
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { ok: true, mfaRequired: true, methods: { totp: true, recoveryCode: true, passkey: false } });
  const cookies = Object.fromEntries(login.setCookies.map((cookie) => [cookie.name, cookie.attrs]));
  assert.deepEqual(Object.keys(cookies), ['fc_mfa'], 'no session cookies yet');
  assert.equal(cookies.fc_mfa.httponly, true);
  assert.equal(cookies.fc_mfa.samesite, 'Strict');
  assert.equal(cookies.fc_mfa.path, '/api/auth');
  assert.ok(Number(cookies.fc_mfa['max-age']) <= 300);
  assert.equal((await browser.get('/api/me')).status, 401);

  const wrong = await browser.post('/api/auth/mfa', { code: '12345' });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body.code, 'INVALID_CODE');
  const ticket = browser.jar.get('fc_mfa').value;
  const used = code();
  const ok = await browser.post('/api/auth/mfa', { code: used });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.user, { id: 1, username: 'ana' });
  assert.equal(browser.jar.has('fc_mfa'), false, 'the ticket cookie is cleared');
  assert.equal((await browser.get('/api/me')).body.user.username, 'ana');

  // The same ticket cannot open a second session, and the same code cannot be used again.
  const replay = app.client();
  replay.jar.set('fc_mfa', { value: ticket, path: '/api/auth' });
  assert.equal((await replay.post('/api/auth/mfa', { code: used })).body.code, 'MFA_EXPIRED');
  const other = app.client();
  await other.post('/api/auth/login', { username: 'ana', password: PASSWORD });
  assert.equal((await other.post('/api/auth/mfa', { code: used })).body.code, 'INVALID_CODE', 'a code is accepted only once');
  time.tick();
  assert.equal((await other.post('/api/auth/mfa', { code: code() })).status, 200);
  await app.close();
});

test('recovery codes sign in once each; a forged or missing ticket is refused', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const { recoveryCodes } = await enableTotp(await signedIn(app, 'ana'), time);

  const nobody = app.client();
  assert.equal((await nobody.post('/api/auth/mfa', { code: '123456' })).body.code, 'MFA_EXPIRED');
  nobody.jar.set('fc_mfa', { value: 'm1.forged.sig', path: '/api/auth' });
  assert.equal((await nobody.post('/api/auth/mfa', { code: '123456' })).body.code, 'MFA_EXPIRED');

  const browser = app.client();
  await browser.post('/api/auth/login', { username: 'ana', password: PASSWORD });
  const recovered = await browser.post('/api/auth/mfa', { recoveryCode: recoveryCodes[0].toUpperCase().replace('-', ' ') });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.recoveryCodesLeft, 9);

  const again = app.client();
  await again.post('/api/auth/login', { username: 'ana', password: PASSWORD });
  const reused = await again.post('/api/auth/mfa', { recoveryCode: recoveryCodes[0] });
  assert.equal(reused.status, 401);
  assert.equal(reused.body.field, 'recoveryCode');
  assert.equal((await again.post('/api/auth/mfa', { recoveryCode: recoveryCodes[1] })).status, 200);
  await app.close();
});

test('wrong codes on the second step are rate limited per user', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const { code } = await enableTotp(await signedIn(app, 'ana'), time);
  const browser = app.client();
  await browser.post('/api/auth/login', { username: 'ana', password: PASSWORD });
  const bad = code() === '000000' ? '111111' : '000000';
  for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await browser.post('/api/auth/mfa', { code: bad })).status, 401);
  const blocked = await browser.post('/api/auth/mfa', { code: code() });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, 'TOO_MANY_ATTEMPTS');
  await app.close();
});

test('password change: current password and code first; other sessions end, this one stays', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const ana = await signedIn(app, 'ana');
  const laptop = app.client();
  assert.equal((await laptop.post('/api/auth/login', { username: 'ana', password: PASSWORD })).status, 200);

  const wrong = await ana.post('/api/security/password', { currentPassword: 'errada-123', newPassword: 'nova-senha-123' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.field, 'currentPassword');
  assert.equal((await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: 'curta' })).body.code, 'INVALID_INPUT');
  assert.equal((await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: PASSWORD })).body.field, 'newPassword');

  const changed = await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: 'nova-senha-123' });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.revokedSessions, 1);
  assert.equal((await ana.get('/api/me')).status, 200, 'the session that changed the password stays');
  assert.equal((await laptop.get('/api/me')).status, 401, 'other sessions are signed out');
  assert.equal((await laptop.post('/api/auth/refresh')).status, 401);
  assert.equal((await app.client().post('/api/auth/login', { username: 'ana', password: PASSWORD })).status, 401);
  assert.equal((await app.client().post('/api/auth/login', { username: 'ana', password: 'nova-senha-123' })).status, 200);
  await app.close();
});

test('with the authenticator active, sensitive changes need a code (or a recovery code)', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  const ana = await signedIn(app, 'ana');
  const { code, recoveryCodes } = await enableTotp(ana, time);

  const noCode = await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: 'nova-senha-123' });
  assert.equal(noCode.status, 403);
  assert.equal(noCode.body.code, 'INVALID_CODE');
  assert.equal(noCode.body.field, 'code');
  assert.equal((await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: 'nova-senha-123', code: code() })).status, 200);
  time.tick();

  // New recovery codes replace the old ones.
  const regenerated = await ana.post('/api/security/recovery-codes', { password: 'nova-senha-123', recoveryCode: recoveryCodes[0] });
  assert.equal(regenerated.status, 200);
  assert.equal(regenerated.body.recoveryCodes.length, 10);
  assert.equal((await ana.post('/api/security/recovery-codes', { password: 'nova-senha-123', recoveryCode: recoveryCodes[1] })).body.code, 'INVALID_CODE', 'old codes stop working');

  // Turning the app off needs the password and a code; afterwards the login is a single step again.
  assert.equal((await ana.post('/api/security/totp/disable', { password: 'nova-senha-123' })).status, 403);
  const disabled = await ana.post('/api/security/totp/disable', { password: 'nova-senha-123', code: code() });
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body.security, {
    totp: { enabled: false, since: null }, recoveryCodesLeft: 0, passkeys: { available: false, reason: 'ip', domain: null, items: [] },
    factors: { totp: false, recoveryCode: false, passkey: false },
  });
  assert.equal(app.db.prepare('SELECT COUNT(*) FROM recovery_codes').pluck().get(), 0);
  const login = await app.client().post('/api/auth/login', { username: 'ana', password: 'nova-senha-123' });
  assert.deepEqual(login.body.user, { id: 1, username: 'ana' });
  await app.close();
});

test('security routes require a session and are per user', async () => {
  const time = clock();
  const app = await startApp({ now: time.now });
  for (const [method, path] of [['GET', '/api/security'], ['POST', '/api/security/password'], ['POST', '/api/security/totp/setup'], ['POST', '/api/security/totp/confirm'], ['POST', '/api/security/totp/disable'], ['POST', '/api/security/recovery-codes']]) {
    assert.equal((await app.client().request(method, path, method === 'GET' ? {} : { body: {} })).status, 401, `${method} ${path}`);
  }
  await enableTotp(await signedIn(app, 'ana'), time);
  const bia = await signedIn(app, 'bia');
  assert.equal((await bia.get('/api/security')).body.totp.enabled, false);
  assert.equal((await app.client().post('/api/auth/login', { username: 'bia', password: PASSWORD })).body.user.username, 'bia');
  await app.close();
});
