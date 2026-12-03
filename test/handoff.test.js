import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandoffs, generateHandoffCode } from '../src/handoff.js';
import { signedIn, startApp } from './support/app-harness.js';

test('handoff codes are easy to compare: XXXX-XXXX without look-alike characters', () => {
  for (let index = 0; index < 50; index += 1) assert.match(generateHandoffCode(), /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
});

test('a handoff request is authorized once, then forgotten; it expires after 5 minutes', () => {
  let time = 0;
  const handoffs = createHandoffs({ now: () => time });
  const request = handoffs.start({ ip: '10.0.0.5' });
  assert.notEqual(request.id, request.pollToken);
  assert.deepEqual(handoffs.poll(request.pollToken), { status: 'pending', expiresAt: 5 * 60 * 1000 });
  assert.equal(handoffs.view(request.id, { ip: '10.0.0.5' }).sameNetwork, true);
  assert.equal(handoffs.view(request.id, { ip: '203.0.113.9' }).sameNetwork, false);
  assert.equal(handoffs.view(request.id).code, request.code);
  // The public id (in the browser link) does not work as the poll token.
  assert.deepEqual(handoffs.poll(request.id), { status: 'expired' });

  assert.equal(handoffs.approve(request.id, 7), true);
  assert.equal(handoffs.approve(request.id, 8), false, 'decided requests cannot be decided again');
  assert.equal(handoffs.view(request.id), null);
  assert.deepEqual(handoffs.poll(request.pollToken), { status: 'approved', userId: 7 });
  assert.deepEqual(handoffs.poll(request.pollToken), { status: 'expired' }, 'the session is handed over only once');

  const denied = handoffs.start();
  assert.equal(handoffs.deny(denied.id), true);
  assert.deepEqual(handoffs.poll(denied.pollToken), { status: 'denied' });

  const late = handoffs.start();
  time += 5 * 60 * 1000;
  assert.equal(handoffs.approve(late.id, 7), false);
  assert.deepEqual(handoffs.poll(late.pollToken), { status: 'expired' });
  assert.deepEqual(handoffs.poll(42), { status: 'expired' });
});

test('desktop sign-in through the browser: the app polls, the signed-in browser authorizes', async () => {
  const app = await startApp();
  const browser = await signedIn(app, 'ana');
  const desktop = app.client();

  const start = await desktop.post('/api/auth/handoff/start');
  assert.equal(start.status, 200);
  const { id, pollToken, code } = start.body;
  assert.deepEqual((await desktop.post('/api/auth/handoff/poll', { pollToken })).body.status, 'pending');
  assert.equal((await desktop.get('/api/me')).status, 401);

  // Viewing and authorizing need a session in the browser.
  assert.equal((await app.client().post('/api/handoff/view', { id })).status, 401);
  const view = await browser.post('/api/handoff/view', { id });
  assert.equal(view.status, 200);
  assert.equal(view.body.code, code);
  assert.equal(view.body.sameNetwork, true);
  assert.equal((await browser.post('/api/handoff/approve', { id })).status, 200);

  const done = await desktop.post('/api/auth/handoff/poll', { pollToken });
  assert.equal(done.body.status, 'approved');
  assert.equal(done.body.user.username, 'ana');
  assert.ok(done.setCookies.some((cookie) => cookie.name === 'fc_access' && cookie.value));
  assert.equal((await desktop.get('/api/me')).body.user.username, 'ana');
  assert.equal((await browser.get('/api/me')).status, 200, 'the browser session goes on');

  const reused = await browser.post('/api/handoff/approve', { id });
  assert.equal(reused.status, 404);
  assert.equal(reused.body.code, 'HANDOFF_NOT_FOUND');

  // Refused in the browser: the app is told so and gets no session.
  const other = app.client();
  const second = (await other.post('/api/auth/handoff/start')).body;
  assert.equal((await browser.post('/api/handoff/deny', { id: second.id })).status, 200);
  assert.equal((await other.post('/api/auth/handoff/poll', { pollToken: second.pollToken })).body.status, 'denied');
  assert.equal((await other.get('/api/me')).status, 401);
  await app.close();
});

test('the browser takes the request id out of the address bar and keeps it in the tab', async () => {
  const { pendingHandoff, clearHandoff, handoffLink } = await import('../public/js/handoff.js');
  const values = new Map();
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
  const replaced = [];
  const history = { state: { financeChat: true }, replaceState: (state, title, url) => replaced.push([state, url]) };
  const id = 'AbCdEfGhIjKlMnOp_-12';
  const link = handoffLink('https://finance.example', id);
  assert.equal(link, `https://finance.example/?handoff=${id}`);

  assert.equal(pendingHandoff({ location: { href: `${link}#x` }, history, storage }), id);
  assert.deepEqual(replaced, [[{ financeChat: true }, '/#x']]);
  assert.equal(pendingHandoff({ location: { href: 'https://finance.example/' }, history, storage }), id, 'a reload keeps the request');
  clearHandoff(storage);
  assert.equal(pendingHandoff({ location: { href: 'https://finance.example/' }, history, storage }), null);
  assert.equal(pendingHandoff({ location: { href: 'https://finance.example/?handoff=<script>' }, history, storage }), null, 'a malformed id is ignored');
});
