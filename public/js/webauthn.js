/**
 * Passkeys in the browser (WebAuthn): turns the JSON options from the server
 * into navigator.credentials calls and the answer back into JSON (the shape
 * @simplewebauthn/server reads). Errors become messages for the user.
 */
import { isDesktop } from './desktop-bridge.js';

const toBytes = (value) => {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0)).buffer;
};

const toBase64Url = (buffer) => {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const descriptors = (list) => (list ?? []).map((item) => ({ ...item, id: toBytes(item.id) }));

/**
 * Why passkeys cannot be used on this page, or null when they can. The desktop
 * app shows the site in a system web view without passkey support, so there
 * the browser is used instead (sign-in by the browser).
 */
export function passkeyBlocker() {
  if (isDesktop()) return 'desktop';
  if (!window.isSecureContext) return 'insecure';
  if (typeof window.PublicKeyCredential !== 'function' || !navigator.credentials) return 'browser';
  return null;
}

export class PasskeyError extends Error {
  constructor(message, { cancelled = false } = {}) {
    super(message);
    this.cancelled = cancelled;
  }
}

function failure(error, action) {
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
    return new PasskeyError(action === 'create'
      ? 'A passkey não foi criada (o pedido foi cancelado ou o tempo acabou).'
      : 'A passkey não foi usada (o pedido foi cancelado, o tempo acabou ou não há passkey deste site no aparelho).', { cancelled: true });
  }
  if (error?.name === 'InvalidStateError') return new PasskeyError('Este aparelho (ou gerenciador de senhas) já tem uma passkey sua cadastrada aqui.');
  if (error?.name === 'SecurityError') return new PasskeyError('O navegador recusou a passkey neste endereço. Abra o Finance Chat pelo nome do domínio, com HTTPS.');
  if (error?.name === 'NotSupportedError') return new PasskeyError('Este navegador ou aparelho não oferece passkeys compatíveis.');
  return new PasskeyError('Não foi possível usar a passkey. Tente de novo.');
}

/** navigator.credentials.create() with the server options; resolves to the JSON answer. */
export async function createPasskey(options) {
  const publicKey = {
    ...options,
    challenge: toBytes(options.challenge),
    user: { ...options.user, id: toBytes(options.user.id) },
    excludeCredentials: descriptors(options.excludeCredentials),
  };
  let credential;
  try {
    credential = await navigator.credentials.create({ publicKey });
  } catch (error) {
    throw failure(error, 'create');
  }
  if (!credential) throw failure(null, 'create');
  const { response } = credential;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
      transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    },
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
  };
}

/** navigator.credentials.get() with the server options; resolves to the JSON answer. */
export async function getPasskey(options) {
  const publicKey = { ...options, challenge: toBytes(options.challenge), allowCredentials: descriptors(options.allowCredentials) };
  let credential;
  try {
    credential = await navigator.credentials.get({ publicKey });
  } catch (error) {
    throw failure(error, 'get');
  }
  if (!credential) throw failure(null, 'get');
  const { response } = credential;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      authenticatorData: toBase64Url(response.authenticatorData),
      signature: toBase64Url(response.signature),
      userHandle: response.userHandle ? toBase64Url(response.userHandle) : undefined,
    },
    clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
  };
}

/** Asks the server for a prompt (`path`), shows it and returns { challengeId, response }. */
export async function answerPasskeyPrompt(api, path) {
  const { challengeId, options } = await api('POST', path);
  return { challengeId, response: await getPasskey(options) };
}
