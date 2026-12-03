import Database from 'better-sqlite3';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Ordered schema migrations. Each entry runs once, inside a transaction, and
 * bumps PRAGMA user_version. Never edit a released migration: append a new one.
 */
export const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    refresh_hash TEXT NOT NULL UNIQUE,
    previous_refresh_hash TEXT,
    rotated_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  ) STRICT;
  CREATE INDEX sessions_user_id ON sessions(user_id);
  CREATE INDEX sessions_previous_refresh_hash ON sessions(previous_refresh_hash);

  CREATE TABLE actual_connections (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    server_url TEXT NOT NULL,
    sync_id TEXT NOT NULL,
    auth_method TEXT NOT NULL CHECK (auth_method IN ('password', 'token')),
    server_secret TEXT NOT NULL,
    encryption_password TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE user_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    default_account_id TEXT,
    updated_at INTEGER NOT NULL
  ) STRICT;
  `,
  `
  -- Optional AI mode, per user. api_key is sealed with AES-256-GCM (src/secrets.js,
  -- purpose "openai-api-key-v1", bound to the user id); the master key is APP_SECRET.
  CREATE TABLE ai_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    model TEXT NOT NULL,
    api_key TEXT,
    key_updated_at INTEGER,
    updated_at INTEGER NOT NULL
  ) STRICT;

  -- One row per OpenAI request made by the Finance Chat. No message or model output is
  -- stored. Token counts come from the API; NULL means the API gave no usage (timeout).
  -- cost_nano_usd (1e-9 USD) is computed with the price table in force when the row is
  -- written and never recomputed; NULL means the cost could not be estimated safely.
  CREATE TABLE ai_usage (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    local_month TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('chat', 'test')),
    model TEXT NOT NULL,
    outcome TEXT NOT NULL,
    response_id TEXT UNIQUE,
    usage_known INTEGER NOT NULL CHECK (usage_known IN (0, 1)),
    input_tokens INTEGER,
    cached_input_tokens INTEGER,
    cache_write_tokens INTEGER,
    output_tokens INTEGER,
    reasoning_tokens INTEGER,
    total_tokens INTEGER,
    cost_nano_usd INTEGER,
    pricing_version TEXT
  ) STRICT;
  CREATE INDEX ai_usage_user_month ON ai_usage(user_id, local_month);
  `,
  // 3: voice transcription (desktop app) is recorded with the AI usage. SQLite cannot alter a CHECK
  // constraint, so the table is rebuilt with the new purpose and the audio duration (milliseconds).
  `
  CREATE TABLE ai_usage_v3 (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    local_month TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('chat', 'test', 'transcription')),
    model TEXT NOT NULL,
    outcome TEXT NOT NULL,
    response_id TEXT UNIQUE,
    usage_known INTEGER NOT NULL CHECK (usage_known IN (0, 1)),
    input_tokens INTEGER,
    cached_input_tokens INTEGER,
    cache_write_tokens INTEGER,
    output_tokens INTEGER,
    reasoning_tokens INTEGER,
    total_tokens INTEGER,
    cost_nano_usd INTEGER,
    pricing_version TEXT,
    audio_ms INTEGER
  ) STRICT;
  INSERT INTO ai_usage_v3 (id, user_id, created_at, local_month, purpose, model, outcome, response_id, usage_known, input_tokens,
    cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, cost_nano_usd, pricing_version)
    SELECT id, user_id, created_at, local_month, purpose, model, outcome, response_id, usage_known, input_tokens,
      cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, cost_nano_usd, pricing_version
    FROM ai_usage;
  DROP TABLE ai_usage;
  ALTER TABLE ai_usage_v3 RENAME TO ai_usage;
  CREATE INDEX ai_usage_user_month ON ai_usage(user_id, local_month);
  `,
  // 4: theme preference (Settings → Appearance). "system" follows the operating system.
  `
  ALTER TABLE user_settings ADD COLUMN theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark'));
  `,
  // 5: two-factor authentication with an authenticator app (TOTP, src/totp.js and src/mfa.js).
  // secret is sealed with AES-256-GCM (purpose "totp-secret-v1", bound to the user id); confirmed_at
  // stays NULL while the app is being set up; last_step is the last accepted time step (a code is
  // never accepted twice). Recovery codes are stored only as HMAC-SHA256 digests keyed by APP_SECRET.
  `
  CREATE TABLE totp_credentials (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret TEXT NOT NULL,
    confirmed_at INTEGER,
    last_step INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE recovery_codes (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL UNIQUE,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX recovery_codes_user_id ON recovery_codes(user_id);
  `,
  // 6: passkeys (WebAuthn, src/passkeys.js). users.webauthn_id is the random user handle given to
  // authenticators (never the numeric id). Each passkey keeps its public key (COSE, base64url; not a
  // secret), the signature counter and the domain (rp_id) it was created on: it only works there.
  `
  ALTER TABLE users ADD COLUMN webauthn_id TEXT;
  CREATE UNIQUE INDEX users_webauthn_id ON users(webauthn_id);

  CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    rp_id TEXT NOT NULL,
    name TEXT NOT NULL,
    device_type TEXT,
    backed_up INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0, 1)),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  ) STRICT;
  CREATE INDEX passkeys_user_id ON passkeys(user_id);
  `,
];

export function migrate(db, migrations = MIGRATIONS) {
  const current = db.pragma('user_version', { simple: true });
  if (current > migrations.length) {
    throw new Error(`O banco de dados está na versão ${current}, mais nova que esta versão do Finance Chat (${migrations.length}). Atualize o código antes de iniciar.`);
  }
  for (let version = current; version < migrations.length; version += 1) {
    db.transaction(() => {
      db.exec(migrations[version]);
      db.pragma(`user_version = ${version + 1}`);
    })();
  }
  return { from: current, to: migrations.length };
}

/** Opens (creating if needed) the SQLite database and applies pending migrations. */
export function openDatabase(file) {
  const inMemory = file === ':memory:';
  if (!inMemory) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new Database(file);
  if (!inMemory) {
    // The database holds password hashes and encrypted credentials: owner-only access.
    try { chmodSync(file, 0o600); } catch { /* not supported on every filesystem */ }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  }
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}
