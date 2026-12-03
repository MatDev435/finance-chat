import test from 'node:test';
import assert from 'node:assert/strict';
import { createChallengeStore, relyingParty } from '../src/passkeys.js';
import { base32Decode, totp } from '../src/totp.js';
import { signedIn, startApp } from './support/app-harness.js';
import { createSoftAuthenticator } from './support/soft-authenticator.js';

const PASSWORD = 'senha-forte-1';
const SITE = 'https://finance.example';

function request(headers, { encrypted = false } = {}) {
  return { headers, socket: { encrypted } };
}

test('passkeys need a domain name and HTTPS (or localhost); an IP address never works', () => {
  assert.deepEqual(relyingParty(request({ host: 'finance.example' }, { encrypted: true })), { available: true, rpID: 'finance.example', origin: 'https://finance.example' });
  assert.deepEqual(relyingParty(request({ host: 'finance.example:8443', 'x-forwarded-proto': 'https' })), { available: true, rpID: 'finance.example', origin: 'https://finance.example:8443' });
  assert.deepEqual(relyingParty(request({ host: 'finance.example' })), { available: false, reason: 'insecure' });
  assert.deepEqual(relyingParty(request({ host: 'localhost:3000' })), { available: true, rpID: 'localhost', origin: 'http://localhost:3000' });
  assert.deepEqual(relyingParty(request({ host: '192.168.0.10:3000' })), { available: false, reason: 'ip' });
  assert.deepEqual(relyingParty(request({ host: '192.168.0.10', 'x-forwarded-proto': 'https' })), { available: false, reason: 'ip' });
  assert.deepEqual(relyingParty(request({ host: '[::1]:3000' })), { available: false, reason: 'ip' });
  assert.deepEqual(relyingParty(request({})), { available: false, reason: 'host' });
  assert.deepEqual(relyingParty(request({ host: 'a@b.example' }, { encrypted: true })), { available: false, reason: 'host' });

  // X-Forwarded-Host is the address the browser used only behind a trusted proxy.
  const proxied = request({ host: '127.0.0.1:3000', 'x-forwarded-host': 'finance.example', 'x-forwarded-proto': 'https' });
  assert.equal(relyingParty(proxied).available, false);
  assert.deepEqual(relyingParty(proxied, { trustProxy: true }), { available: true, rpID: 'finance.example', origin: 'https://finance.example' });
});

test('passkey challenges are single-use and expire', () => {
  let time = 0;
  const challenges = createChallengeStore({ now: () => time, ttlMs: 1000 });
  const first = challenges.create({ challenge: 'a' });
  assert.equal(challenges.take(first).challenge, 'a');
  assert.equal(challenges.take(first), null, 'a challenge is answered only once');
  const second = challenges.create({ challenge: 'b' });
  time = 1000;
  assert.equal(challenges.take(second), null);
  assert.equal(challenges.take(42), null);
});

/** Adds a passkey for a signed-in client (password plus the second factor already in `confirm`). */
async function addPasskey(client, authenticator, { confirm = { password: PASSWORD }, name = 'Celular', origin = SITE } = {}) {
  const start = await client.post('/api/security/passkeys/options', confirm);
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const response = authenticator.create(start.body.options, { origin });
  const saved = await client.post('/api/security/passkeys', { challengeId: start.body.challengeId, response, name });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  return saved.body;
}

/** Answers a passkey prompt (step-up confirmation). */
async function stepUpPasskey(client, authenticator) {
  const prompt = await client.post('/api/security/passkey-challenge');
  assert.equal(prompt.status, 200, JSON.stringify(prompt.body));
  return { challengeId: prompt.body.challengeId, response: authenticator.get(prompt.body.options, { origin: SITE }) };
}

test('adding a passkey: only by domain with HTTPS, after the password; the server keeps only the public key', async () => {
  const app = await startApp({ trustProxy: true });
  const byIp = await signedIn(app, 'ana');
  const summary = (await byIp.get('/api/security')).body;
  assert.deepEqual(summary.passkeys, { available: false, reason: 'ip', domain: null, items: [] });
  const refused = await byIp.post('/api/security/passkeys/options', { password: PASSWORD });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'PASSKEY_UNAVAILABLE');

  const ana = app.client({ site: SITE });
  assert.equal((await ana.post('/api/auth/login', { username: 'ana', password: PASSWORD })).status, 200);
  assert.equal((await ana.get('/api/auth/options')).body.passkeys, true);
  assert.equal((await byIp.get('/api/auth/options')).body.passkeys, false);
  const wrong = await ana.post('/api/security/passkeys/options', { password: 'errada-123' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.field, 'password');

  const phone = createSoftAuthenticator();
  const start = await ana.post('/api/security/passkeys/options', { password: PASSWORD });
  const { options } = start.body;
  assert.equal(options.rp.id, 'finance.example');
  assert.equal(options.rp.name, 'Finance Chat');
  assert.equal(options.user.name, 'ana');
  assert.equal(options.authenticatorSelection.residentKey, 'required');
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.equal(options.attestation, 'none');
  assert.notEqual(Buffer.from(options.user.id, 'base64url').toString(), '1', 'the user handle is random, not the database id');

  // Without user verification (no fingerprint, face or PIN) the passkey is refused.
  const unverified = await ana.post('/api/security/passkeys', { challengeId: start.body.challengeId, response: phone.create(options, { origin: SITE, userVerified: false }) });
  assert.equal(unverified.status, 400);
  assert.equal(unverified.body.code, 'PASSKEY_INVALID');

  const saved = await addPasskey(ana, phone, { name: '  iPhone   da Ana ' });
  assert.equal(saved.passkey.name, 'iPhone da Ana');
  assert.equal(saved.passkey.domain, 'finance.example');
  assert.equal(saved.passkey.synced, true);
  assert.deepEqual(Object.keys(saved.passkey).sort(), ['createdAt', 'domain', 'id', 'lastUsedAt', 'name', 'synced']);
  assert.equal(saved.security.passkeys.items[0].here, true);
  assert.deepEqual(saved.security.factors, { totp: false, recoveryCode: false, passkey: true });

  // The same authenticator is not offered twice for this domain.
  const again = await ana.post('/api/security/passkeys/options', { password: PASSWORD, passkey: await stepUpPasskey(ana, phone) });
  assert.deepEqual(again.body.options.excludeCredentials.map((item) => item.id), [saved.passkey.id]);
  assert.throws(() => phone.create(again.body.options, { origin: SITE }), { name: 'InvalidStateError' });

  // A registration answer made for another site is rejected.
  const other = await ana.post('/api/security/passkeys/options', { password: PASSWORD, passkey: await stepUpPasskey(ana, phone) });
  const laptop = createSoftAuthenticator();
  const forged = await ana.post('/api/security/passkeys', { challengeId: other.body.challengeId, response: laptop.create(other.body.options, { origin: 'https://evil.example' }) });
  assert.equal(forged.body.code, 'PASSKEY_INVALID');

  // On the IP address the passkey is listed, but marked as belonging to another address.
  const items = (await byIp.get('/api/security')).body.passkeys.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].here, false);
  await app.close();
});

test('sign-in with a passkey: no username or password, a session like any other', async () => {
  const app = await startApp({ trustProxy: true });
  const ana = await signedIn(app, 'ana', undefined, { site: SITE });
  const phone = createSoftAuthenticator({ synced: false });
  const { passkey } = await addPasskey(ana, phone);

  const visitor = app.client({ site: SITE });
  const prompt = await visitor.post('/api/auth/passkey/options');
  assert.equal(prompt.status, 200);
  assert.equal(prompt.body.options.rpId, 'finance.example');
  assert.deepEqual(prompt.body.options.allowCredentials, [], 'any passkey of this domain may answer');
  assert.equal(prompt.body.options.userVerification, 'required');
  const response = phone.get(prompt.body.options, { origin: SITE });
  const login = await visitor.post('/api/auth/passkey', { challengeId: prompt.body.challengeId, response });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.username, 'ana');
  assert.equal((await visitor.get('/api/me')).status, 200);
  const stored = app.db.prepare('SELECT counter, last_used_at FROM passkeys WHERE id = ?').get(passkey.id);
  assert.equal(stored.counter, 1);
  assert.ok(stored.last_used_at);

  // The same answer cannot be replayed (the challenge was spent).
  const replay = await app.client({ site: SITE }).post('/api/auth/passkey', { challengeId: prompt.body.challengeId, response });
  assert.equal(replay.status, 401);
  assert.equal(replay.body.code, 'PASSKEY_EXPIRED');

  // An answer signed for another origin (a phishing copy of the site) is refused.
  const second = await visitor.post('/api/auth/passkey/options');
  const phished = await app.client({ site: SITE }).post('/api/auth/passkey', { challengeId: second.body.challengeId, response: phone.get(second.body.options, { origin: 'https://finance-example.com' }) });
  assert.equal(phished.status, 401);

  // Not offered on the IP address.
  const byIp = await app.client().post('/api/auth/passkey/options');
  assert.equal(byIp.status, 409);
  assert.equal(byIp.body.code, 'PASSKEY_UNAVAILABLE');
  await app.close();
});

test('the authenticator app login step accepts a passkey of the same user', async () => {
  let time = Date.UTC(2026, 11, 3, 12, 0, 0);
  const app = await startApp({ trustProxy: true, now: () => time });
  const ana = await signedIn(app, 'ana', undefined, { site: SITE });
  const setup = await ana.post('/api/security/totp/setup', { password: PASSWORD });
  const secret = base32Decode(setup.body.secret);
  await ana.post('/api/security/totp/confirm', { code: totp(secret, time) });
  time += 30_000;
  const phone = createSoftAuthenticator();
  await addPasskey(ana, phone, { confirm: { password: PASSWORD, code: totp(secret, time) } });
  time += 30_000;

  const bia = await signedIn(app, 'bia', undefined, { site: SITE });
  const biaKey = createSoftAuthenticator();
  await addPasskey(bia, biaKey);

  const visitor = app.client({ site: SITE });
  const login = await visitor.post('/api/auth/login', { username: 'ana', password: PASSWORD });
  assert.deepEqual(login.body.methods, { totp: true, recoveryCode: true, passkey: true });
  const prompt = await visitor.post('/api/auth/mfa/passkey-options');
  assert.equal(prompt.status, 200);
  assert.equal(prompt.body.options.allowCredentials.length, 1, "only Ana's passkeys are allowed");

  // Bia's passkey cannot finish Ana's login.
  const intruder = await visitor.post('/api/auth/mfa', { passkey: { challengeId: prompt.body.challengeId, response: biaKey.get({ ...prompt.body.options, allowCredentials: [] }, { origin: SITE }) } });
  assert.equal(intruder.status, 401);
  assert.equal(intruder.body.field, 'passkey');

  const retry = await visitor.post('/api/auth/mfa/passkey-options');
  const done = await visitor.post('/api/auth/mfa', { passkey: { challengeId: retry.body.challengeId, response: phone.get(retry.body.options, { origin: SITE }) } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.user.username, 'ana');
  assert.equal(done.body.recoveryCodesLeft, undefined);

  // Without the password step there is no ticket.
  const lost = await app.client({ site: SITE }).post('/api/auth/mfa/passkey-options');
  assert.equal(lost.status, 401);
  assert.equal(lost.body.code, 'MFA_EXPIRED');
  await app.close();
});

test('sensitive changes ask for the passkey when the user has one on this address', async () => {
  const app = await startApp({ trustProxy: true });
  const ana = await signedIn(app, 'ana', undefined, { site: SITE });
  const phone = createSoftAuthenticator();
  const { passkey } = await addPasskey(ana, phone);

  const missing = await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: 'outra-senha-2' });
  assert.equal(missing.status, 403);
  assert.equal(missing.body.code, 'PASSKEY_REQUIRED');
  assert.equal(missing.body.field, 'passkey');

  const changed = await ana.post('/api/security/password', { currentPassword: PASSWORD, newPassword: 'outra-senha-2', passkey: await stepUpPasskey(ana, phone) });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));

  // On the IP address the passkey cannot be used, so the password is enough there.
  const byIp = app.client();
  assert.equal((await byIp.post('/api/auth/login', { username: 'ana', password: 'outra-senha-2' })).status, 200);
  assert.equal((await byIp.post('/api/security/password', { currentPassword: 'outra-senha-2', newPassword: PASSWORD })).body.revokedSessions, 1);
  assert.equal((await ana.get('/api/me')).status, 401, 'the password change ended the other session');
  assert.equal((await ana.post('/api/auth/login', { username: 'ana', password: PASSWORD })).status, 200);

  // Removing asks for the confirmation too; then the password alone is enough again.
  assert.equal((await ana.post('/api/security/passkeys/remove', { password: PASSWORD, id: passkey.id })).body.code, 'PASSKEY_REQUIRED');
  const removed = await ana.post('/api/security/passkeys/remove', { password: PASSWORD, id: passkey.id, passkey: await stepUpPasskey(ana, phone) });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(removed.body.security.passkeys.items, []);
  const gone = await ana.post('/api/security/passkeys/remove', { password: PASSWORD, id: passkey.id });
  assert.equal(gone.status, 404);
  assert.equal(gone.body.code, 'PASSKEY_NOT_FOUND');
  await app.close();
});
