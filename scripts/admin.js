#!/usr/bin/env node
// Account recovery for the server administrator (run on the server, with the same .env).
//
//   npm run admin -- users                       users and the sign-in methods each one has
//   npm run admin -- disable-2fa <user>          turns off the authenticator app and its recovery codes
//   npm run admin -- remove-passkeys <user>      deletes every passkey of the user
//   npm run admin -- reset-password <user>       sets a new password (asked in the terminal) and ends every session
//
// For someone who lost the phone and the recovery codes, or forgot the password.
// Only DATA_DIR is needed (like npm run backup); run it as the service user.
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createAuth, normalizeUsername } from '../src/auth.js';
import { openDatabase } from '../src/db.js';

const USAGE = `Uso:
  npm run admin -- users
  npm run admin -- disable-2fa <usuário>
  npm run admin -- remove-passkeys <usuário>
  npm run admin -- reset-password <usuário>`;

/** Reads a line without showing what is typed (a password). */
function askHidden(question) {
  return new Promise((resolve) => {
    const input = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = input._writeToOutput?.bind(input);
    input._writeToOutput = (text) => { if (!write || text.includes(question)) write?.(text); };
    input.question(question, (answer) => {
      input.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

export async function runAdmin(argv, { db, auth, log = console.log, ask = askHidden }) {
  const [command, name] = argv;
  const findUser = () => {
    let username;
    try {
      username = normalizeUsername(name ?? '');
    } catch {
      throw new Error(`Informe um nome de usuário válido.\n${USAGE}`);
    }
    const user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username);
    if (!user) throw new Error(`Usuário não encontrado: ${username}`);
    return user;
  };

  if (command === 'users') {
    const rows = db.prepare(`
      SELECT u.username,
        EXISTS (SELECT 1 FROM totp_credentials t WHERE t.user_id = u.id AND t.confirmed_at IS NOT NULL) AS totp,
        (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = u.id) AS passkeys
      FROM users u ORDER BY u.username`).all();
    if (!rows.length) log('Nenhum usuário cadastrado.');
    for (const row of rows) {
      const methods = ['senha', row.totp ? 'app autenticador' : null, row.passkeys ? `${row.passkeys} passkey${row.passkeys === 1 ? '' : 's'}` : null].filter(Boolean);
      log(`${row.username}: ${methods.join(', ')}`);
    }
    return;
  }

  if (command === 'disable-2fa') {
    const user = findUser();
    db.transaction(() => {
      db.prepare('DELETE FROM totp_credentials WHERE user_id = ?').run(user.id);
      db.prepare('DELETE FROM recovery_codes WHERE user_id = ?').run(user.id);
    })();
    log(`App autenticador desativado para ${user.username}. A pessoa entra só com a senha e pode ativá-lo de novo em Configurações → Segurança e autenticação.`);
    return;
  }

  if (command === 'remove-passkeys') {
    const user = findUser();
    const { changes } = db.prepare('DELETE FROM passkeys WHERE user_id = ?').run(user.id);
    log(`${changes} passkey${changes === 1 ? '' : 's'} removida${changes === 1 ? '' : 's'} de ${user.username}.`);
    return;
  }

  if (command === 'reset-password') {
    const user = findUser();
    const password = await ask(`Nova senha para ${user.username} (mínimo de 8 caracteres): `);
    const again = await ask('Repita a nova senha: ');
    if (password !== again) throw new Error('As senhas não conferem. Nada foi alterado.');
    const revoked = await auth.changePassword(user.id, password);
    log(`Senha de ${user.username} alterada. ${revoked} sess${revoked === 1 ? 'ão encerrada' : 'ões encerradas'}.`);
    return;
  }

  throw new Error(USAGE);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const databasePath = join(resolve(process.env.DATA_DIR?.trim() || './data'), 'finance-chat.sqlite');
    if (!existsSync(databasePath)) throw new Error(`Banco não encontrado em ${databasePath}. Defina DATA_DIR com a pasta de dados do Finance Chat.`);
    const db = openDatabase(databasePath);
    // Passwords are hashed with scrypt alone; the key only signs session tokens, and none is created here.
    const auth = createAuth({ db, appSecret: randomBytes(32).toString('base64url') });
    await runAdmin(process.argv.slice(2), { db, auth });
    db.close();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
