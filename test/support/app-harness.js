/**
 * Starts the real HTTP app with SQLite in memory, a fake Actual API and, for
 * the AI mode, a fake OpenAI transport. Nothing here touches the network:
 * the fake OpenAI fetch is injected and every test supplies its responses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActualManager } from '../../src/actual.js';
import { createApp } from '../../src/app.js';
import { createAuth } from '../../src/auth.js';
import { loadConfig } from '../../src/config.js';
import { openDatabase } from '../../src/db.js';
import { createMfaStore } from '../../src/mfa.js';
import { createPasskeys } from '../../src/passkeys.js';
import { createPendingStore } from '../../src/pending.js';
import { createSecretBox } from '../../src/secrets.js';
import { createUserStore } from '../../src/user-store.js';
import { createAiStore } from '../../src/ai/store.js';
import { createOpenAIClient } from '../../src/ai/openai-client.js';
import { createFakeOpenAI } from './fake-openai.js';
import { createBudget, createFakeActual } from './fake-actual.js';
import { createClient } from './http-client.js';

export const SECRET = 'z'.repeat(43);
const dataRoot = mkdtempSync(join(tmpdir(), 'finance-chat-app-'));
// Servers left open by a failed assertion would keep the test process alive.
const openServers = new Set();
test.after(async () => {
  for (const server of openServers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  rmSync(dataRoot, { recursive: true, force: true });
});

export const CATEGORIES = [{ id: 'cat-food', name: 'Alimentação' }, { id: 'cat-salary', name: 'Salário' }];

export const ANA_CONNECTION = { serverUrl: 'https://ana.example/', syncId: 'sync-ana-0001', authMethod: 'password', serverSecret: 'ana-server-pass' };
export const BIA_CONNECTION = { serverUrl: 'https://bia.example', syncId: 'sync-bia-0001', authMethod: 'password', serverSecret: 'bia-server-pass' };

/**
 * `extraApp` is merged into the createApp() options (e.g. a fake OpenAI client).
 * `now` is the clock of the second-factor store (authenticator codes depend on it).
 * `anaBudget` overrides parts of Ana's budget (accounts, categories, months, transactions).
 */
export async function startApp({ allowSignup = true, extraApp = {}, anaBudget = {}, categories = CATEGORIES, now = Date.now, trustProxy = false } = {}) {
  const anaFile = createBudget({
    accounts: [
      { id: 'acc-nubank', name: 'Nubank' },
      { id: 'acc-inter', name: 'Inter' },
      { id: 'acc-closed', name: 'Antiga', closed: true },
    ],
    categories,
    months: { [new Date().toISOString().slice(0, 7)]: { categoryGroups: [{ categories: [{ id: 'cat-food', balance: 12345 }] }] } },
    ...anaBudget,
  });
  if (anaBudget.transactions) anaFile.transactions = structuredClone(anaBudget.transactions);
  const servers = {
    'https://ana.example': {
      password: 'ana-server-pass',
      token: 'ana-api-key',
      files: { 'sync-ana-0001': anaFile },
    },
    'https://bia.example': {
      password: 'bia-server-pass',
      files: { 'sync-bia-0001': createBudget({ accounts: [{ id: 'acc-carteira', name: 'Carteira' }], categories: CATEGORIES }) },
    },
  };
  const api = createFakeActual(servers);
  const db = openDatabase(':memory:');
  const config = loadConfig({ APP_SECRET: SECRET, ALLOW_SIGNUP: String(allowSignup), DATA_DIR: dataRoot, TRUST_PROXY: String(trustProxy) });
  const logs = [];
  const aiStore = createAiStore(db, createSecretBox(SECRET, 'openai-api-key-v1'));
  // Every app gets a fake OpenAI transport: an unexpected request fails, nothing reaches the network.
  const openai = createFakeOpenAI();
  const handler = createApp({
    config,
    auth: createAuth({ db, appSecret: SECRET, passwordParams: { N: 1024, r: 8, p: 1 } }),
    store: createUserStore(db, createSecretBox(SECRET)),
    aiStore,
    mfa: createMfaStore(db, { secretBox: createSecretBox(SECRET, 'totp-secret-v1'), appSecret: SECRET, now }),
    passkeys: createPasskeys(db, { now }),
    openai: createOpenAIClient({ fetch: openai.fetch }),
    actual: createActualManager({ api, dataRoot }),
    pending: createPendingStore(),
    publicDir: fileURLToPath(new URL('../../public', import.meta.url)),
    log: { error: (...args) => logs.push(args.map(String).join(' ')), warn: (...args) => logs.push(args.map(String).join(' ')) },
    ...extraApp,
  });
  const server = createServer(handler);
  openServers.add(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  /**
   * `site` ('https://finance.example') makes the client reach the app as that origin through a
   * reverse proxy (X-Forwarded-Host and -Proto; the app needs `trustProxy`).
   */
  const client = ({ site } = {}) => {
    if (!site) return createClient(base, { origin: base });
    const url = new URL(site);
    const headers = { 'x-forwarded-host': url.host, 'x-forwarded-proto': url.protocol.slice(0, -1) };
    return createClient(base, { origin: url.origin, headers });
  };
  return { api, db, servers, base, client, logs, aiStore, openai, budget: anaFile,
    close: () => {
      openServers.delete(server);
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function signedIn(app, username, connection, { site } = {}) {
  const client = app.client({ site });
  assert.equal((await client.post('/api/auth/register', { username, password: 'senha-forte-1' })).status, 201);
  if (connection) assert.equal((await client.put('/api/connection', connection)).status, 200);
  return client;
}
