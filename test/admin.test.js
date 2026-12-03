import test from 'node:test';
import assert from 'node:assert/strict';
import { runAdmin } from '../scripts/admin.js';
import { createAuth } from '../src/auth.js';
import { openDatabase } from '../src/db.js';

const SECRET = 'z'.repeat(43);

async function setup() {
  const db = openDatabase(':memory:');
  const auth = createAuth({ db, appSecret: SECRET, passwordParams: { N: 1024, r: 8, p: 1 } });
  const ana = await auth.register('ana', 'senha-forte-1', { allowSignup: true });
  await auth.register('bia', 'senha-forte-1', { allowSignup: true });
  db.prepare("INSERT INTO totp_credentials (user_id, secret, confirmed_at, created_at) VALUES (?, 'sealed', 1, 1)").run(ana.id);
  db.prepare("INSERT INTO recovery_codes (user_id, code_hash, created_at) VALUES (?, 'h1', 1)").run(ana.id);
  db.prepare("INSERT INTO passkeys (id, user_id, public_key, rp_id, name, created_at) VALUES ('c1', ?, 'k', 'finance.example', 'Celular', 1), ('c2', ?, 'k', 'finance.example', 'Notebook', 1)").run(ana.id, ana.id);
  const lines = [];
  return { db, auth, ana, lines, log: (line) => lines.push(line) };
}

test('admin: list users with their sign-in methods', async () => {
  const { db, auth, lines, log } = await setup();
  await runAdmin(['users'], { db, auth, log });
  assert.deepEqual(lines, ['ana: senha, app autenticador, 2 passkeys', 'bia: senha']);
});

test('admin: turn off the authenticator app and remove passkeys of one user', async () => {
  const { db, auth, ana, lines, log } = await setup();
  await runAdmin(['disable-2fa', 'ANA'], { db, auth, log });
  assert.equal(db.prepare('SELECT COUNT(*) FROM totp_credentials WHERE user_id = ?').pluck().get(ana.id), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM recovery_codes WHERE user_id = ?').pluck().get(ana.id), 0);
  await runAdmin(['remove-passkeys', 'ana'], { db, auth, log });
  assert.equal(db.prepare('SELECT COUNT(*) FROM passkeys').pluck().get(), 0);
  assert.match(lines[1], /^2 passkeys removidas de ana\.$/);
  await assert.rejects(runAdmin(['disable-2fa', 'carla'], { db, auth, log }), /Usuário não encontrado: carla/);
  await assert.rejects(runAdmin(['disable-2fa'], { db, auth, log }), /Uso:/);
  await assert.rejects(runAdmin(['explode'], { db, auth, log }), /Uso:/);
});

test('admin: reset a password (typed twice) and end every session', async () => {
  const { db, auth, ana, lines, log } = await setup();
  const session = auth.createSession(ana.id);
  const answers = ['nova-senha-9', 'nova-senha-9'];
  await runAdmin(['reset-password', 'ana'], { db, auth, log, ask: async () => answers.shift() });
  assert.equal(lines[0], 'Senha de ana alterada. 1 sessão encerrada.');
  assert.equal(auth.authenticate(session.accessToken), null);
  assert.ok(await auth.verifyCredentials('ana', 'nova-senha-9'));

  const mismatch = ['uma-senha-1', 'outra-senha-2'];
  await assert.rejects(runAdmin(['reset-password', 'ana'], { db, auth, log, ask: async () => mismatch.shift() }), /não conferem/);
  assert.ok(await auth.verifyCredentials('ana', 'nova-senha-9'), 'nothing changed');
});
