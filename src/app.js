import { createReadStream } from 'node:fs';
import { listChatAccounts } from './budget-operations.js';
import { createChat } from './chat.js';
import { createConversationStore } from './conversation.js';
import {
  HttpError, applySecurityHeaders, clientIp, isCrossSite, isSecureRequest, parseCookies, readJson,
  sendJson, serializeCookie, serveStatic,
} from './http.js';
import { createRateLimiter } from './rate-limit.js';
import { createSearch } from './search.js';
import { createSummary } from './summary.js';
import { contentDisposition, createDesktopDownloads } from './desktop-downloads.js';
import { createVoiceTranscription, readAudio } from './voice-transcription.js';
import { currentLocalDate } from './transaction-mapping.js';
import { createUndoStore } from './undo.js';
import { createHandoffs } from './handoff.js';
import { createMfaTickets } from './mfa.js';
import { relyingParty } from './passkeys.js';
import { groupSecret, otpauthUri, qrDataUri } from './totp.js';
import { ACCOUNT_ID_PATTERN, THEMES, inputError, resolveConnectionInput } from './user-store.js';
import { AI_MODELS, DEFAULT_MODEL, findModel } from './ai/models.js';
import { aiError, createInterpreter } from './ai/interpreter.js';
import { weekdayOf } from './ai/plan-schema.js';
import { perMillionText, priceTableAt } from './ai/pricing.js';
import { apiKeyFrom, resolveAiSettingsInput } from './ai/store.js';

export const ACCESS_COOKIE = 'fc_access';
export const REFRESH_COOKIE = 'fc_refresh';
/** Password accepted, second factor pending (src/mfa.js tickets). */
export const MFA_COOKIE = 'fc_mfa';
const REFRESH_COOKIE_PATH = '/api/auth';
const MAX_MESSAGE_LENGTH = 500;
const MINUTE = 60 * 1000;

const ERROR_STATUS = {
  INVALID_INPUT: 400,
  INVALID_COMMAND: 400,
  VALIDATION_ERROR: 400,
  CATEGORY_NOT_FOUND: 400,
  SIGNUP_DISABLED: 403,
  USERNAME_TAKEN: 409,
  ACCOUNT_UNAVAILABLE: 409,
  NO_PENDING_TRANSACTION: 409,
  PENDING_EXPIRED: 409,
  NO_UNDO: 409,
  UNDO_EXPIRED: 409,
  UNDO_NOT_FOUND: 409,
  UNDO_CHANGED: 409,
  ACTUAL_ERROR: 503,
  WRITE_UNCERTAIN: 503,
  UNDO_UNCERTAIN: 503,
  // AI mode: OpenAI errors (src/ai/openai-client.js) and interpretation outcomes.
  AI_AUTH: 502,
  AI_FORBIDDEN: 502,
  AI_QUOTA: 502,
  AI_MODEL_UNAVAILABLE: 502,
  AI_BAD_REQUEST: 502,
  AI_INVALID_OUTPUT: 502,
  AI_UNAVAILABLE: 503,
  AI_NETWORK: 503,
  AI_TIMEOUT: 504,
  AI_RATE_LIMIT: 429,
  AI_TOO_MANY: 429,
  AI_REFUSAL: 422,
  AI_INCOMPLETE: 422,
  AI_INVALID_PLAN: 422,
  AI_KEY_UNREADABLE: 409,
  AI_DISABLED: 409,
  INVALID_AUDIO: 400,
  NO_DRAFT: 409,
  // Two-factor authentication (src/mfa.js).
  INVALID_CODE: 400,
  TOTP_ALREADY_ENABLED: 409,
  TOTP_NOT_ENABLED: 409,
  NO_TOTP_SETUP: 409,
  // Passkeys (src/passkeys.js).
  PASSKEY_UNAVAILABLE: 409,
  TOO_MANY_PASSKEYS: 409,
  PASSKEY_EXISTS: 409,
  NO_PASSKEY: 409,
  PASSKEY_EXPIRED: 400,
  PASSKEY_INVALID: 400,
  PASSKEY_NOT_FOUND: 404,
};

function optionalCategoryId(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !ACCOUNT_ID_PATTERN.test(value)) throw inputError('Categoria inválida.', 'categoryId');
  return value;
}

function accountIdFrom(value) {
  if (typeof value !== 'string' || !ACCOUNT_ID_PATTERN.test(value)) throw inputError('Selecione uma conta válida.', 'accountId');
  return value;
}

/** Models offered in the settings, with the prices of the table in force (USD per 1M tokens). */
function publicModels() {
  const table = priceTableAt(Date.now());
  return AI_MODELS.map(({ id, name, description }) => {
    const price = table?.models[id];
    return {
      id, name, description,
      prices: price ? { input: perMillionText(price.input), cachedInput: perMillionText(price.cachedInput), output: perMillionText(price.output) } : null,
    };
  });
}

/** The message used by the explicit key test: exercises the real schema with a tiny, fictitious context. */
function probeContext() {
  const today = currentLocalDate();
  return { today, weekday: weekdayOf(today), currency: 'BRL', categories: ['Teste'], draft: null, lastSearch: null, message: 'Quanto tenho disponível em Teste?' };
}

function positiveInt(value, max, field) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw inputError('Item inválido.', field);
  return value;
}

export function createApp({
  config, auth, store, aiStore, mfa, passkeys, openai, actual, pending, undo = createUndoStore(), conversations = createConversationStore(),
  handoffs = createHandoffs(),
  search, summary, desktopDownloads, publicDir, log = console,
}) {
  const mfaTickets = createMfaTickets(config.appSecret);
  const downloads = desktopDownloads ?? createDesktopDownloads({ dir: config.desktopDir });
  const limiters = {
    loginIp: createRateLimiter({ limit: 20, windowMs: 15 * MINUTE }),
    loginUser: createRateLimiter({ limit: 5, windowMs: 15 * MINUTE }),
    signup: createRateLimiter({ limit: 10, windowMs: 60 * MINUTE }),
    connectionTest: createRateLimiter({ limit: 10, windowMs: 5 * MINUTE }),
    aiTest: createRateLimiter({ limit: 10, windowMs: 5 * MINUTE }),
    aiChat: createRateLimiter({ limit: 40, windowMs: 10 * MINUTE }),
    voice: createRateLimiter({ limit: 60, windowMs: 10 * MINUTE }),
    // Second step of the login, per user (6-digit codes: a handful of tries is enough for typos).
    mfa: createRateLimiter({ limit: 5, windowMs: 15 * MINUTE }),
    // Password or code typed again before a sensitive change in the security settings.
    stepUp: createRateLimiter({ limit: 10, windowMs: 15 * MINUTE }),
    // Passkey prompts started without a session (each one keeps a challenge in memory for 5 minutes).
    passkeyPrompt: createRateLimiter({ limit: 30, windowMs: 5 * MINUTE }),
  };
  const voice = createVoiceTranscription({ openai, aiStore, log });
  const interpreter = createInterpreter({ client: openai, aiStore, log });

  function logOpenAI(error) {
    if (error?.code?.startsWith?.('AI_')) log.error(`[openai] ${error.code}${error.status ? ` status=${error.status}` : ''}${error.apiCode ? ` code=${error.apiCode}` : ''}${error.requestId ? ` request=${error.requestId}` : ''}`);
  }

  /** The stored key for an explicit test; a key sealed with another APP_SECRET asks for it again. */
  function storedKey(userId) {
    try {
      return aiStore.storedKey(userId);
    } catch (error) {
      if (error.code === 'SECRET_UNREADABLE') throw new HttpError(409, 'AI_KEY_UNREADABLE', 'Não foi possível ler a chave da OpenAI salva (a APP_SECRET mudou?). Informe a chave novamente.');
      throw error;
    }
  }

  function enforce(limiter, key) {
    const { allowed, retryAfterMs } = limiter.check(key);
    if (!allowed) {
      const minutes = Math.max(1, Math.ceil(retryAfterMs / MINUTE));
      throw new HttpError(429, 'TOO_MANY_ATTEMPTS', `Muitas tentativas. Tente novamente em ${minutes} minuto${minutes > 1 ? 's' : ''}.`, { retryAfter: Math.ceil(retryAfterMs / 1000) });
    }
  }

  function setSessionCookies(ctx, session) {
    const now = Date.now();
    ctx.response.setHeader('Set-Cookie', [
      serializeCookie(ACCESS_COOKIE, session.accessToken, { path: '/', maxAge: (session.accessExpiresAt - now) / 1000, secure: ctx.secure }),
      serializeCookie(REFRESH_COOKIE, session.refreshToken, { path: REFRESH_COOKIE_PATH, maxAge: (session.refreshExpiresAt - now) / 1000, secure: ctx.secure }),
      // A pending second step (if any) is over once a session exists.
      serializeCookie(MFA_COOKIE, '', { path: REFRESH_COOKIE_PATH, maxAge: 0, secure: ctx.secure }),
    ]);
  }

  function setMfaCookie(ctx, ticket) {
    ctx.response.setHeader('Set-Cookie', serializeCookie(MFA_COOKIE, ticket.token, { path: REFRESH_COOKIE_PATH, maxAge: (ticket.expiresAt - Date.now()) / 1000, secure: ctx.secure }));
  }

  function clearMfaCookie(ctx) {
    ctx.response.setHeader('Set-Cookie', serializeCookie(MFA_COOKIE, '', { path: REFRESH_COOKIE_PATH, maxAge: 0, secure: ctx.secure }));
  }

  /** Where passkeys work for this request (domain with HTTPS); computed once per request. */
  function rpOf(ctx) {
    ctx.rp ??= relyingParty(ctx.request, { trustProxy: config.trustProxy });
    return ctx.rp;
  }

  /** Second factors a user can use right now, on this address (second step of the login, confirmations). */
  function secondFactors(userId, rp) {
    const totp = mfa.totpEnabled(userId);
    return { totp, recoveryCode: totp, passkey: passkeys.countFor(userId, rp) > 0 };
  }

  /** Summary for Settings → Security. Never includes secrets. */
  function securitySummary(ctx) {
    const userId = ctx.user.id;
    const status = mfa.status(userId);
    const rp = rpOf(ctx);
    return {
      totp: { enabled: status.totp, since: status.totpSince },
      recoveryCodesLeft: status.recoveryCodesLeft,
      passkeys: {
        available: rp.available,
        reason: rp.available ? null : rp.reason,
        domain: rp.available ? rp.rpID : null,
        items: passkeys.list(userId).map((item) => ({ ...item, here: rp.available && item.domain === rp.rpID })),
      },
      factors: secondFactors(userId, rp),
    };
  }

  /**
   * Re-authentication before a sensitive change (password, authenticator app,
   * recovery codes, passkeys): the password (in `passwordField`) and a second
   * factor whenever the user has one on this address: a code from the
   * authenticator app, a recovery code or a passkey ({ challengeId, response }
   * from POST /api/security/passkey-challenge).
   */
  async function confirmIdentity(ctx, { passwordField = 'password' } = {}) {
    const userId = ctx.user.id;
    const key = `user:${userId}`;
    enforce(limiters.stepUp, key);
    const fail = (code, message, field) => {
      limiters.stepUp.hit(key);
      return new HttpError(403, code, message, { field });
    };
    if (!(await auth.checkPassword(userId, ctx.body[passwordField]))) {
      throw fail('INVALID_PASSWORD', passwordField === 'password' ? 'Senha incorreta.' : 'A senha atual está incorreta.', passwordField);
    }
    const factors = secondFactors(userId, rpOf(ctx));
    const { code, recoveryCode, passkey } = ctx.body;
    if (factors.passkey && passkey) {
      try {
        await passkeys.authenticate(rpOf(ctx), { challengeId: passkey.challengeId, response: passkey.response, purpose: 'step-up', userId });
      } catch (error) {
        if (!error.code?.startsWith('PASSKEY_')) throw error;
        throw fail(error.code, error.message, 'passkey');
      }
      return;
    }
    if (factors.totp) {
      if (recoveryCode) {
        if (!mfa.useRecoveryCode(userId, recoveryCode)) throw fail('INVALID_CODE', 'Código de recuperação inválido ou já usado.', 'recoveryCode');
      } else if (!mfa.verifyTotp(userId, code)) {
        throw fail('INVALID_CODE', code ? 'Código incorreto. Digite o código atual do app autenticador.' : 'Digite o código do app autenticador.', 'code');
      }
      return;
    }
    if (factors.passkey) throw new HttpError(403, 'PASSKEY_REQUIRED', 'Confirme com a sua passkey.', { field: 'passkey' });
  }

  /** A passkey answer from the body: { challengeId, response }. */
  function passkeyAnswer(value) {
    if (!value || typeof value !== 'object' || typeof value.challengeId !== 'string' || !value.response || typeof value.response !== 'object') {
      throw new HttpError(400, 'INVALID_INPUT', 'Resposta da passkey inválida.');
    }
    return value;
  }

  function clearSessionCookies(ctx) {
    ctx.response.setHeader('Set-Cookie', [
      serializeCookie(ACCESS_COOKIE, '', { path: '/', maxAge: 0, secure: ctx.secure }),
      serializeCookie(REFRESH_COOKIE, '', { path: REFRESH_COOKIE_PATH, maxAge: 0, secure: ctx.secure }),
    ]);
  }

  function requireConnection(userId) {
    let connection;
    try {
      connection = store.getConnection(userId);
    } catch (error) {
      if (error.code === 'SECRET_UNREADABLE') {
        throw new HttpError(409, 'CONNECTION_UNREADABLE', 'Não foi possível ler as credenciais salvas do Actual (a APP_SECRET mudou?). Configure a conexão novamente.');
      }
      throw error;
    }
    if (!connection) throw new HttpError(409, 'CONNECTION_REQUIRED', 'Configure a conexão com o Actual Budget primeiro.');
    return connection;
  }

  function existingConnection(userId) {
    try {
      return store.getConnection(userId);
    } catch {
      return null;
    }
  }

  function candidateConnection(ctx) {
    enforce(limiters.connectionTest, `user:${ctx.user.id}`);
    limiters.connectionTest.hit(`user:${ctx.user.id}`);
    return { userId: ctx.user.id, ...resolveConnectionInput(ctx.body, existingConnection(ctx.user.id)) };
  }

  const chat = createChat({
    actual,
    pending,
    undo,
    conversations,
    aiStore,
    interpreter,
    search: search ?? createSearch({ actual, conversations }),
    summary: summary ?? createSummary({ actual }),
    requireConnection,
    aiLimiter: limiters.aiChat,
    isKnownError: (code) => Boolean(ERROR_STATUS[code]),
    log,
  });

  const routes = {
    'GET /api/auth/options': {
      public: true,
      handler(ctx) {
        const firstUser = auth.userCount() === 0;
        return sendJson(ctx.response, 200, { ok: true, signupOpen: config.allowSignup || firstUser, firstUser, passkeys: rpOf(ctx).available });
      },
    },

    'POST /api/auth/register': {
      public: true,
      async handler(ctx) {
        enforce(limiters.signup, `ip:${ctx.ip}`);
        limiters.signup.hit(`ip:${ctx.ip}`);
        const user = await auth.register(ctx.body.username, ctx.body.password, { allowSignup: config.allowSignup });
        setSessionCookies(ctx, auth.createSession(user.id));
        return sendJson(ctx.response, 201, { ok: true, user });
      },
    },

    'POST /api/auth/login': {
      public: true,
      async handler(ctx) {
        const username = typeof ctx.body.username === 'string' ? ctx.body.username.trim().toLowerCase().slice(0, 64) : '';
        const ipKey = `ip:${ctx.ip}`;
        const userKey = `user:${username}`;
        enforce(limiters.loginIp, ipKey);
        enforce(limiters.loginUser, userKey);
        const user = await auth.verifyCredentials(ctx.body.username, ctx.body.password);
        if (!user) {
          limiters.loginIp.hit(ipKey);
          limiters.loginUser.hit(userKey);
          throw new HttpError(401, 'INVALID_CREDENTIALS', 'Usuário ou senha incorretos.');
        }
        limiters.loginUser.reset(userKey);
        if (mfa.totpEnabled(user.id)) {
          // Correct password, but the session only starts after the second factor (POST /api/auth/mfa).
          setMfaCookie(ctx, mfaTickets.issue(user.id));
          return sendJson(ctx.response, 200, { ok: true, mfaRequired: true, methods: secondFactors(user.id, rpOf(ctx)) });
        }
        setSessionCookies(ctx, auth.createSession(user.id));
        return sendJson(ctx.response, 200, { ok: true, user });
      },
    },

    /**
     * Sign-in with a passkey, without username or password: any passkey created
     * on this domain may answer. It already proves two factors (the device and
     * its fingerprint, face or PIN), so the authenticator app is not asked.
     */
    'POST /api/auth/passkey/options': {
      public: true,
      async handler(ctx) {
        enforce(limiters.passkeyPrompt, `ip:${ctx.ip}`);
        limiters.passkeyPrompt.hit(`ip:${ctx.ip}`);
        enforce(limiters.loginIp, `ip:${ctx.ip}`);
        return sendJson(ctx.response, 200, { ok: true, ...(await passkeys.authenticationOptions(rpOf(ctx), { purpose: 'login' })) });
      },
    },

    'POST /api/auth/passkey': {
      public: true,
      async handler(ctx) {
        const ipKey = `ip:${ctx.ip}`;
        enforce(limiters.loginIp, ipKey);
        const answer = passkeyAnswer(ctx.body);
        let result;
        try {
          result = await passkeys.authenticate(rpOf(ctx), { challengeId: answer.challengeId, response: answer.response, purpose: 'login' });
        } catch (error) {
          if (!error.code?.startsWith('PASSKEY_')) throw error;
          limiters.loginIp.hit(ipKey);
          throw new HttpError(401, error.code, error.code === 'PASSKEY_INVALID' ? 'Essa passkey não é reconhecida aqui. Entre com usuário e senha.' : error.message);
        }
        setSessionCookies(ctx, auth.createSession(result.userId));
        return sendJson(ctx.response, 200, { ok: true, user: auth.getUser(result.userId) });
      },
    },

    /** Passkey prompt for the second step of the login (password already accepted). */
    'POST /api/auth/mfa/passkey-options': {
      public: true,
      async handler(ctx) {
        const ticket = mfaTickets.peek(ctx.cookies[MFA_COOKIE]);
        if (!ticket) {
          clearMfaCookie(ctx);
          throw new HttpError(401, 'MFA_EXPIRED', 'A verificação expirou. Entre com a sua senha novamente.');
        }
        enforce(limiters.passkeyPrompt, `ip:${ctx.ip}`);
        limiters.passkeyPrompt.hit(`ip:${ctx.ip}`);
        return sendJson(ctx.response, 200, { ok: true, ...(await passkeys.authenticationOptions(rpOf(ctx), { purpose: 'mfa', userId: ticket.userId })) });
      },
    },

    /** Second step of the login: a code from the authenticator app, a recovery code or a passkey. */
    'POST /api/auth/mfa': {
      public: true,
      async handler(ctx) {
        const token = ctx.cookies[MFA_COOKIE];
        const ticket = mfaTickets.peek(token);
        if (!ticket) {
          clearMfaCookie(ctx);
          throw new HttpError(401, 'MFA_EXPIRED', 'A verificação expirou. Entre com a sua senha novamente.');
        }
        const userKey = `user:${ticket.userId}`;
        const ipKey = `ip:${ctx.ip}`;
        enforce(limiters.mfa, userKey);
        enforce(limiters.loginIp, ipKey);
        const { code, recoveryCode, passkey } = ctx.body;
        let valid;
        let message;
        let field;
        if (passkey) {
          const answer = passkeyAnswer(passkey);
          try {
            await passkeys.authenticate(rpOf(ctx), { challengeId: answer.challengeId, response: answer.response, purpose: 'mfa', userId: ticket.userId });
            valid = true;
          } catch (error) {
            if (!error.code?.startsWith('PASSKEY_')) throw error;
            valid = false;
            message = error.message;
            field = 'passkey';
          }
        } else if (recoveryCode) {
          valid = mfa.useRecoveryCode(ticket.userId, recoveryCode);
          message = 'Código de recuperação inválido ou já usado.';
          field = 'recoveryCode';
        } else {
          valid = mfa.verifyTotp(ticket.userId, code);
          message = 'Código incorreto. Digite o código atual do app autenticador.';
          field = 'code';
        }
        if (!valid) {
          limiters.mfa.hit(userKey);
          limiters.loginIp.hit(ipKey);
          throw new HttpError(401, field === 'passkey' ? 'PASSKEY_INVALID' : 'INVALID_CODE', message, { field });
        }
        if (!mfaTickets.consume(token)) throw new HttpError(401, 'MFA_EXPIRED', 'A verificação expirou. Entre com a sua senha novamente.');
        limiters.mfa.reset(userKey);
        setSessionCookies(ctx, auth.createSession(ticket.userId));
        const body = { ok: true, user: auth.getUser(ticket.userId) };
        if (recoveryCode && !passkey) body.recoveryCodesLeft = mfa.status(ticket.userId).recoveryCodesLeft;
        return sendJson(ctx.response, 200, body);
      },
    },

    /** Desktop app: starts a sign-in through the system browser (src/handoff.js). */
    'POST /api/auth/handoff/start': {
      public: true,
      handler(ctx) {
        enforce(limiters.passkeyPrompt, `ip:${ctx.ip}`);
        limiters.passkeyPrompt.hit(`ip:${ctx.ip}`);
        return sendJson(ctx.response, 200, { ok: true, ...handoffs.start({ ip: ctx.ip }) });
      },
    },

    /** Desktop app: result of the request; once authorized in the browser, the app gets its own session. */
    'POST /api/auth/handoff/poll': {
      public: true,
      handler(ctx) {
        const result = handoffs.poll(ctx.body.pollToken);
        if (result.status !== 'approved') return sendJson(ctx.response, 200, { ok: true, ...result });
        setSessionCookies(ctx, auth.createSession(result.userId));
        return sendJson(ctx.response, 200, { ok: true, status: 'approved', user: auth.getUser(result.userId) });
      },
    },

    'POST /api/auth/refresh': {
      public: true,
      handler(ctx) {
        const result = auth.refresh(ctx.cookies[REFRESH_COOKIE]);
        if (result.status !== 'rotated') {
          clearSessionCookies(ctx);
          throw new HttpError(401, 'SESSION_EXPIRED', 'Sua sessão expirou. Entre novamente.');
        }
        setSessionCookies(ctx, result);
        return sendJson(ctx.response, 200, { ok: true });
      },
    },

    'POST /api/auth/logout': {
      public: true,
      handler(ctx) {
        auth.logout({ accessToken: ctx.cookies[ACCESS_COOKIE], refreshToken: ctx.cookies[REFRESH_COOKIE] });
        clearSessionCookies(ctx);
        return sendJson(ctx.response, 200, { ok: true });
      },
    },

    /** Browser: the request of the desktop app about to be authorized (code to compare, same network or not). */
    'POST /api/handoff/view': {
      handler(ctx) {
        const view = handoffs.view(ctx.body.id, { ip: ctx.ip });
        if (!view) throw new HttpError(404, 'HANDOFF_NOT_FOUND', 'Este pedido de entrada expirou ou já foi usado. No app, clique em “Entrar pelo navegador” de novo.');
        return sendJson(ctx.response, 200, { ok: true, ...view });
      },
    },

    'POST /api/handoff/approve': {
      handler(ctx) {
        if (!handoffs.approve(ctx.body.id, ctx.user.id)) throw new HttpError(404, 'HANDOFF_NOT_FOUND', 'Este pedido de entrada expirou ou já foi usado. No app, clique em “Entrar pelo navegador” de novo.');
        return sendJson(ctx.response, 200, { ok: true });
      },
    },

    'POST /api/handoff/deny': {
      handler(ctx) {
        handoffs.deny(ctx.body.id);
        return sendJson(ctx.response, 200, { ok: true });
      },
    },

    'GET /api/security': {
      handler: (ctx) => sendJson(ctx.response, 200, { ok: true, ...securitySummary(ctx) }),
    },

    /** Passkey prompt to confirm a sensitive change (only the user's passkeys of this domain answer). */
    'POST /api/security/passkey-challenge': {
      async handler(ctx) {
        enforce(limiters.stepUp, `user:${ctx.user.id}`);
        return sendJson(ctx.response, 200, { ok: true, ...(await passkeys.authenticationOptions(rpOf(ctx), { purpose: 'step-up', userId: ctx.user.id })) });
      },
    },

    /** Starts adding a passkey (after the password and second factor): options for navigator.credentials.create(). */
    'POST /api/security/passkeys/options': {
      async handler(ctx) {
        if (!rpOf(ctx).available) throw new HttpError(409, 'PASSKEY_UNAVAILABLE', 'Passkeys precisam de HTTPS e do endereço com o nome do domínio.');
        await confirmIdentity(ctx);
        return sendJson(ctx.response, 200, { ok: true, ...(await passkeys.registrationOptions(ctx.user, rpOf(ctx))) });
      },
    },

    /** Saves the new passkey (answer of the browser to the options above). */
    'POST /api/security/passkeys': {
      async handler(ctx) {
        const answer = passkeyAnswer(ctx.body);
        const passkey = await passkeys.register(ctx.user, rpOf(ctx), { challengeId: answer.challengeId, response: answer.response, name: ctx.body.name });
        return sendJson(ctx.response, 201, { ok: true, passkey, security: securitySummary(ctx) });
      },
    },

    'POST /api/security/passkeys/remove': {
      async handler(ctx) {
        await confirmIdentity(ctx);
        passkeys.remove(ctx.user.id, ctx.body.id);
        return sendJson(ctx.response, 200, { ok: true, security: securitySummary(ctx) });
      },
    },

    /** Changes the password: the current one (and the second factor, when active) first. Other sessions end. */
    'POST /api/security/password': {
      async handler(ctx) {
        await confirmIdentity(ctx, { passwordField: 'currentPassword' });
        const { newPassword } = ctx.body;
        if (newPassword === ctx.body.currentPassword) throw inputError('A nova senha precisa ser diferente da atual.', 'newPassword');
        const revoked = await auth.changePassword(ctx.user.id, newPassword, { keepSessionId: ctx.sessionId });
        return sendJson(ctx.response, 200, {
          ok: true,
          revokedSessions: revoked,
          message: revoked ? 'Senha alterada. As outras sessões abertas foram encerradas.' : 'Senha alterada.',
        });
      },
    },

    /** Starts the setup of an authenticator app: a new secret, its QR code and the key to type by hand. */
    'POST /api/security/totp/setup': {
      async handler(ctx) {
        await confirmIdentity(ctx);
        const secret = mfa.beginTotp(ctx.user.id);
        const uri = otpauthUri({ secret, account: ctx.user.username });
        return sendJson(ctx.response, 200, { ok: true, secret: groupSecret(secret), uri, qr: qrDataUri(uri) });
      },
    },

    /** Confirms the setup with a code from the app; answers with the recovery codes (shown only now). */
    'POST /api/security/totp/confirm': {
      handler(ctx) {
        const key = `user:${ctx.user.id}`;
        enforce(limiters.stepUp, key);
        try {
          const recoveryCodes = mfa.confirmTotp(ctx.user.id, ctx.body.code);
          return sendJson(ctx.response, 200, { ok: true, recoveryCodes, security: securitySummary(ctx) });
        } catch (error) {
          if (error.code === 'INVALID_CODE') limiters.stepUp.hit(key);
          throw error;
        }
      },
    },

    'POST /api/security/totp/disable': {
      async handler(ctx) {
        await confirmIdentity(ctx);
        mfa.disableTotp(ctx.user.id);
        return sendJson(ctx.response, 200, { ok: true, security: securitySummary(ctx) });
      },
    },

    /** New recovery codes (the old ones stop working). */
    'POST /api/security/recovery-codes': {
      async handler(ctx) {
        await confirmIdentity(ctx);
        const recoveryCodes = mfa.regenerateRecoveryCodes(ctx.user.id);
        return sendJson(ctx.response, 200, { ok: true, recoveryCodes, security: securitySummary(ctx) });
      },
    },

    'GET /api/me': {
      handler: (ctx) => sendJson(ctx.response, 200, {
        ok: true,
        user: ctx.user,
        connection: store.connectionSummary(ctx.user.id),
        settings: store.getSettings(ctx.user.id),
        ai: aiStore.settings(ctx.user.id),
      }),
    },

    'GET /api/ai': {
      handler(ctx) {
        const table = priceTableAt(Date.now());
        return sendJson(ctx.response, 200, {
          ok: true,
          settings: aiStore.settings(ctx.user.id),
          models: publicModels(),
          defaultModel: DEFAULT_MODEL,
          pricing: table ? { version: table.version, source: table.source } : null,
          usage: aiStore.usageSummary(ctx.user.id),
        });
      },
    },

    'PUT /api/ai/settings': {
      handler(ctx) {
        const settings = aiStore.update(ctx.user.id, resolveAiSettingsInput(ctx.body));
        return sendJson(ctx.response, 200, { ok: true, settings });
      },
    },

    /**
     * Explicit test of a key and model (typed or saved), without saving: the key
     * must list the model (when it can list models at all) and the model must
     * answer one request with the real Structured Outputs schema. The test
     * request is billed like any other and recorded with purpose "test".
     */
    /** Desktop app: a WAV recorded by the app, transcribed with the user's OpenAI key. Nothing is stored but the usage. */
    'POST /api/voice/transcribe': {
      raw: true,
      async handler(ctx) {
        const userKey = `user:${ctx.user.id}`;
        enforce(limiters.voice, userKey);
        let credentials;
        try {
          credentials = aiStore.credentials(ctx.user.id);
        } catch (error) {
          if (error.code === 'SECRET_UNREADABLE') throw new HttpError(409, 'AI_KEY_UNREADABLE', 'Não foi possível ler a chave da OpenAI salva (a APP_SECRET mudou?). Informe a chave novamente.');
          throw error;
        }
        if (!credentials) throw new HttpError(409, 'AI_DISABLED', 'Para usar a voz, ative a IA e cadastre a chave da OpenAI nas configurações do Finance Chat.');
        const audio = await readAudio(ctx.request);
        limiters.voice.hit(userKey);
        try {
          return sendJson(ctx.response, 200, { ok: true, ...(await voice.transcribe({ userId: ctx.user.id, credentials, audio })) });
        } catch (error) {
          logOpenAI(error);
          throw error;
        }
      },
    },

    'POST /api/ai/test': {
      async handler(ctx) {
        const userKey = `user:${ctx.user.id}`;
        enforce(limiters.aiTest, userKey);
        limiters.aiTest.hit(userKey);
        const requested = ctx.body.model === undefined ? aiStore.settings(ctx.user.id).model : ctx.body.model;
        const model = typeof requested === 'string' ? findModel(requested) : null;
        if (!model) throw inputError('Escolha um dos modelos da lista.', 'model');
        const apiKey = ctx.body.apiKey ? apiKeyFrom(ctx.body.apiKey) : storedKey(ctx.user.id);
        if (!apiKey) throw inputError('Informe a chave de API da OpenAI.', 'apiKey');

        let listed = null;
        try {
          listed = await openai.listModels({ apiKey });
        } catch (error) {
          logOpenAI(error);
          // A restricted key may be allowed to create responses without listing models.
          if (error.code !== 'AI_FORBIDDEN') throw error;
        }
        if (listed && !listed.includes(model.id)) {
          throw aiError('AI_MODEL_UNAVAILABLE', `A chave funciona, mas o modelo ${model.name} não está disponível para ela. Escolha outro modelo.`);
        }
        try {
          await interpreter.interpret({ userId: ctx.user.id, credentials: { model: model.id, apiKey }, context: probeContext(), purpose: 'test' });
        } catch (error) {
          // A truncated answer still proves that the key, the model and the schema were accepted.
          if (error.code !== 'AI_INCOMPLETE') throw error;
        }
        return sendJson(ctx.response, 200, {
          ok: true,
          message: `Chave e modelo funcionando: o ${model.name} respondeu no formato esperado.`,
          availableModels: listed ? AI_MODELS.filter((item) => listed.includes(item.id)).map((item) => item.id) : null,
          usage: aiStore.usageSummary(ctx.user.id),
        });
      },
    },

    'POST /api/connection/test': {
      async handler(ctx) {
        const accounts = await actual.test(candidateConnection(ctx), listChatAccounts);
        return sendJson(ctx.response, 200, { ok: true, accounts, message: `Conexão funcionando! ${accounts.length} conta${accounts.length === 1 ? '' : 's'} encontrada${accounts.length === 1 ? '' : 's'}.` });
      },
    },

    'PUT /api/connection': {
      async handler(ctx) {
        const candidate = candidateConnection(ctx);
        // Saved only after a successful test with exactly these values.
        const accounts = await actual.test(candidate, listChatAccounts);
        store.saveConnection(ctx.user.id, candidate);
        return sendJson(ctx.response, 200, { ok: true, accounts, connection: store.connectionSummary(ctx.user.id) });
      },
    },

    'GET /api/desktop': {
      async handler(ctx) {
        return sendJson(ctx.response, 200, { ok: true, ...(await downloads.list()) });
      },
    },

    'GET /api/accounts': {
      async handler(ctx) {
        const accounts = await actual.run(requireConnection(ctx.user.id), listChatAccounts);
        return sendJson(ctx.response, 200, { ok: true, accounts });
      },
    },

    /** Updates the preferences present in the body: the default account and/or the theme. */
    'PUT /api/settings': {
      async handler(ctx) {
        const { defaultAccountId, theme } = ctx.body;
        if (defaultAccountId === undefined && theme === undefined) throw inputError('Nada para salvar.', 'settings');
        let accountId = null;
        if (defaultAccountId !== undefined && defaultAccountId !== null) {
          accountId = accountIdFrom(defaultAccountId);
          const accounts = await actual.run(requireConnection(ctx.user.id), listChatAccounts);
          if (!accounts.some((account) => account.id === accountId)) {
            throw Object.assign(new Error('Essa conta não está disponível no Actual Budget. Atualize a lista de contas.'), { code: 'ACCOUNT_UNAVAILABLE' });
          }
        }
        if (theme !== undefined && !THEMES.includes(theme)) throw inputError('Escolha um dos temas da lista.', 'theme');
        let settings = store.getSettings(ctx.user.id);
        if (defaultAccountId !== undefined) settings = store.setDefaultAccount(ctx.user.id, accountId);
        if (theme !== undefined) settings = store.setTheme(ctx.user.id, theme);
        return sendJson(ctx.response, 200, { ok: true, settings });
      },
    },

    'POST /api/chat/preview': {
      async handler(ctx) {
        const accountId = accountIdFrom(ctx.body.accountId);
        const { message } = ctx.body;
        const categoryId = optionalCategoryId(ctx.body.categoryId);
        if (typeof message === 'string' && message.length > MAX_MESSAGE_LENGTH) throw inputError(`A mensagem pode ter no máximo ${MAX_MESSAGE_LENGTH} caracteres.`, 'message');
        return sendJson(ctx.response, 200, await chat.handleMessage({ userId: ctx.user.id, accountId, message, categoryId }));
      },
    },

    /** A category picked on screen for an incomplete AI draft. Writes nothing and calls no AI. */
    'POST /api/chat/draft': {
      async handler(ctx) {
        const accountId = accountIdFrom(ctx.body.accountId);
        const { draftId } = ctx.body;
        if (typeof draftId !== 'string' || draftId.length > 64) throw inputError('Rascunho inválido.', 'draftId');
        const item = positiveInt(ctx.body.item, 10, 'item');
        const part = ctx.body.part === null || ctx.body.part === undefined ? null : positiveInt(ctx.body.part, 10, 'part');
        const categoryId = optionalCategoryId(ctx.body.categoryId);
        if (!categoryId) throw inputError('Escolha uma categoria.', 'categoryId');
        return sendJson(ctx.response, 200, await chat.chooseCategory({ userId: ctx.user.id, accountId, draftId, item, part, categoryId }));
      },
    },

    'POST /api/chat/confirm': {
      async handler(ctx) {
        return sendJson(ctx.response, 200, await chat.confirm({ userId: ctx.user.id, pendingId: ctx.body.pendingId }));
      },
    },

    'POST /api/chat/undo': {
      async handler(ctx) {
        const accountId = accountIdFrom(ctx.body.accountId);
        return sendJson(ctx.response, 200, await chat.performUndo(ctx.user.id, accountId, ctx.body.undoId));
      },
    },

    'POST /api/chat/cancel': {
      handler(ctx) {
        if (ctx.body.draftId !== undefined) {
          const accountId = accountIdFrom(ctx.body.accountId);
          chat.cancelDraft({ userId: ctx.user.id, accountId, draftId: ctx.body.draftId });
          return sendJson(ctx.response, 200, { ok: true, message: 'Pronto, descartei as movimentações incompletas. Nada foi registrado.' });
        }
        pending.cancel(ctx.user.id, ctx.body.pendingId);
        return sendJson(ctx.response, 200, { ok: true, message: 'Movimentação cancelada.' });
      },
    },
  };

  function sendError(response, error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    if (error instanceof HttpError) {
      const headers = error.extra.retryAfter ? { 'Retry-After': String(error.extra.retryAfter) } : {};
      if (error.status === 413) headers.Connection = 'close';
      const body = { ok: false, code: error.code, error: error.message };
      if (error.extra.field) body.field = error.extra.field;
      return sendJson(response, error.status, body, headers);
    }
    const status = ERROR_STATUS[error?.code];
    if (status && error.retryAfter) {
      return sendJson(response, status, { ok: false, code: error.code, error: error.message, retryAfter: error.retryAfter }, { 'Retry-After': String(error.retryAfter) });
    }
    if (status) {
      if (['ACTUAL_ERROR', 'WRITE_UNCERTAIN', 'UNDO_UNCERTAIN'].includes(error.code)) log.error(`[actual] ${error.code} ${error.reason || ''} ${error.detail || error.cause?.code || ''}`.trim());
      const body = { ok: false, code: error.code, error: error.message };
      if (error.field) body.field = error.field;
      if (error.reason) body.reason = error.reason;
      if (Array.isArray(error.suggestions)) body.suggestions = error.suggestions;
      return sendJson(response, status, body);
    }
    log.error('[http] unexpected error', error);
    return sendJson(response, 500, { ok: false, code: 'INTERNAL_ERROR', error: 'Erro interno. Tente novamente.' });
  }

  /** An installer of the desktop app, for signed-in users only (the settings page links here). */
  async function serveDownload(request, response, pathname) {
    if (!auth.authenticate(parseCookies(request.headers.cookie)[ACCESS_COOKIE])) throw new HttpError(401, 'AUTH_REQUIRED', 'Sua sessão expirou. Entre novamente.');
    let name;
    try {
      name = decodeURIComponent(pathname.slice('/downloads/'.length));
    } catch {
      throw new HttpError(404, 'NOT_FOUND', 'Arquivo não encontrado.');
    }
    const file = await downloads.open(name);
    if (!file) throw new HttpError(404, 'NOT_FOUND', 'Arquivo não encontrado.');
    response.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': file.size,
      'Content-Disposition': contentDisposition(file.name),
      'Cache-Control': 'private, no-cache',
    });
    if (request.method === 'HEAD') return response.end();
    const stream = createReadStream(file.path);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
    return undefined;
  }

  return async function handle(request, response) {
    applySecurityHeaders(response);
    try {
      const { pathname } = new URL(request.url, 'http://localhost');
      if (pathname === '/health' && request.method === 'GET') return sendJson(response, 200, { ok: true });

      if (pathname.startsWith('/api/')) {
        const route = routes[`${request.method} ${pathname}`];
        if (!route) throw new HttpError(404, 'NOT_FOUND', 'Rota não encontrada.');
        const ctx = {
          request,
          response,
          ip: clientIp(request, config.trustProxy),
          secure: isSecureRequest(request, config.cookieSecure),
          cookies: parseCookies(request.headers.cookie),
          body: {},
        };
        if (request.method !== 'GET' && isCrossSite(request, config.trustProxy)) throw new HttpError(403, 'CROSS_SITE', 'Origem não permitida.');
        if (!route.public) {
          const session = auth.authenticate(ctx.cookies[ACCESS_COOKIE]);
          if (!session) throw new HttpError(401, 'AUTH_REQUIRED', 'Sua sessão expirou. Entre novamente.');
          ctx.user = session.user;
          ctx.sessionId = session.sessionId;
        }
        if (request.method !== 'GET' && !route.raw) ctx.body = await readJson(request);
        return await route.handler(ctx);
      }

      if ((request.method === 'GET' || request.method === 'HEAD') && pathname.startsWith('/downloads/')) {
        return await serveDownload(request, response, pathname);
      }
      if (request.method === 'GET' || request.method === 'HEAD') return await serveStatic(request, response, publicDir, pathname);
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Método não permitido.');
    } catch (error) {
      return sendError(response, error);
    }
  };
}
