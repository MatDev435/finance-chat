/**
 * Desktop app sign-in through the system browser (server: src/handoff.js).
 *
 * In the app: "Entrar pelo navegador" asks the server for a request, opens
 * its link in the browser (Tauri command open_browser_login) and polls until
 * the browser authorizes it; the server then answers with a session.
 *
 * In the browser: the link (/?handoff=<id>) shows, after the sign-in, which
 * code the app is showing and asks to authorize or refuse.
 */
import { api } from './api.js';
import { invoke, isDesktop } from './desktop-bridge.js';

const STORAGE_KEY = 'finance-chat-handoff';
const POLL_MS = 2000;
const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** The browser link of a request (the same one the desktop app opens). */
export function handoffLink(origin, id) {
  return `${origin}/?handoff=${encodeURIComponent(id)}`;
}

/**
 * The request id of the current page, if it was opened by the desktop app.
 * The id leaves the address bar (a reload or a shared link does not repeat it)
 * and stays in this tab until the decision.
 */
export function pendingHandoff({ location = window.location, history = window.history, storage = window.sessionStorage } = {}) {
  const url = new URL(location.href);
  const fromUrl = url.searchParams.get('handoff');
  if (fromUrl !== null) {
    url.searchParams.delete('handoff');
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
    if (ID_PATTERN.test(fromUrl)) {
      try { storage.setItem(STORAGE_KEY, fromUrl); } catch { /* private mode: the id lives only in memory */ }
      return fromUrl;
    }
  }
  try {
    const stored = storage.getItem(STORAGE_KEY);
    return stored && ID_PATTERN.test(stored) ? stored : null;
  } catch {
    return null;
  }
}

export function clearHandoff(storage = window.sessionStorage) {
  try { storage.removeItem(STORAGE_KEY); } catch { /* nothing stored */ }
}

/** Desktop app: the "Entrar pelo navegador" button and the waiting panel of the login card. */
export function createBrowserLogin({ card, onSignedIn }) {
  const entry = card.querySelector('#browser-login');
  const button = card.querySelector('#browser-login-button');
  const error = card.querySelector('#browser-login-error');
  const wait = card.querySelector('#handoff-wait');
  const status = card.querySelector('#handoff-wait-status');
  const linkBox = card.querySelector('#handoff-wait-link');
  const link = card.querySelector('#handoff-link');
  // Everything else in the card (tabs, password form, passkey button) hides while waiting.
  const others = () => [...card.children].filter((node) => node !== wait && node !== entry && !node.hidden);
  let hiddenWhileWaiting = [];
  let request = null;
  let timer = null;
  let available = false;

  function stop() {
    clearTimeout(timer);
    timer = null;
    request = null;
  }

  function showWaiting(visible) {
    if (visible) {
      hiddenWhileWaiting = others();
      hiddenWhileWaiting.forEach((node) => { node.hidden = true; });
    } else {
      hiddenWhileWaiting.forEach((node) => { node.hidden = false; });
      hiddenWhileWaiting = [];
    }
    wait.hidden = !visible;
    entry.hidden = visible || !available;
  }

  function back(message = '') {
    stop();
    showWaiting(false);
    error.textContent = message;
    error.hidden = !message;
    button.focus();
  }

  async function openBrowser() {
    const url = handoffLink(window.location.origin, request.id);
    link.textContent = url;
    try {
      await invoke('open_browser_login', { id: request.id });
      linkBox.hidden = true;
    } catch {
      // An older app (without the command) or a blocked opener: the address can still be copied.
      linkBox.hidden = false;
    }
  }

  async function poll() {
    const current = request;
    if (!current) return;
    let result;
    try {
      result = await api('POST', '/api/auth/handoff/poll', { pollToken: current.pollToken });
    } catch (failure) {
      if (request !== current) return;
      status.className = 'form-status error';
      status.textContent = failure.status === 0 ? 'Sem conexão com o servidor. Tentando de novo...' : failure.message;
      timer = setTimeout(poll, POLL_MS * 2);
      return;
    }
    if (request !== current) return;
    if (result.status === 'pending') {
      status.className = 'form-status info';
      status.textContent = 'Aguardando a autorização no navegador...';
      timer = setTimeout(poll, POLL_MS);
    } else if (result.status === 'approved') {
      stop();
      status.className = 'form-status success';
      status.textContent = 'Autorizado! Entrando...';
      await onSignedIn();
      showWaiting(false);
    } else if (result.status === 'denied') {
      back('A entrada foi recusada no navegador.');
    } else {
      back('O tempo para autorizar acabou. Clique em “Entrar pelo navegador” para tentar de novo.');
    }
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    error.hidden = true;
    try {
      request = await api('POST', '/api/auth/handoff/start');
      card.querySelector('#handoff-wait-code').textContent = request.code;
      status.className = 'form-status info';
      status.textContent = 'Aguardando a autorização no navegador...';
      showWaiting(true);
      card.querySelector('#handoff-wait-title').focus();
      await openBrowser();
      timer = setTimeout(poll, POLL_MS);
    } catch (failure) {
      back(failure.message);
    } finally {
      button.disabled = false;
    }
  });

  card.querySelector('#handoff-reopen').addEventListener('click', () => { if (request) openBrowser(); });
  card.querySelector('#handoff-cancel').addEventListener('click', () => back());
  card.querySelector('#handoff-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(link.textContent);
      status.className = 'form-status success';
      status.textContent = 'Endereço copiado. Abra-o no navegador.';
    } catch {
      status.className = 'form-status info';
      status.textContent = 'Selecione o endereço e copie manualmente.';
    }
  });

  return {
    /** Shows the button in the desktop app, on the login tab (`visible`); cancels a request in progress. */
    reset(visible) {
      available = visible && isDesktop();
      if (request || !wait.hidden) back();
      entry.hidden = !available;
      error.hidden = true;
    },
  };
}

/** Browser: the screen that authorizes (or refuses) the desktop app request. */
export function createHandoffApproval({ screen, onContinue }) {
  const ask = screen.querySelector('#handoff-ask');
  const done = screen.querySelector('#handoff-done');
  const status = screen.querySelector('#handoff-status');
  const approve = screen.querySelector('#handoff-approve');
  const deny = screen.querySelector('#handoff-deny');
  let id = null;

  function finish(title, text) {
    clearHandoff();
    id = null;
    ask.hidden = true;
    done.hidden = false;
    screen.querySelector('#handoff-done-title').textContent = title;
    screen.querySelector('#handoff-done-text').textContent = text;
    screen.querySelector('#handoff-done-title').focus();
  }

  async function decide(path, success) {
    approve.disabled = true;
    deny.disabled = true;
    try {
      await api('POST', path, { id });
      finish(...success);
    } catch (failure) {
      if (failure.code === 'HANDOFF_NOT_FOUND') {
        finish('Pedido expirado', failure.message);
        return;
      }
      status.hidden = false;
      status.className = 'form-status error';
      status.textContent = failure.message;
    } finally {
      approve.disabled = false;
      deny.disabled = false;
    }
  }

  approve.addEventListener('click', () => decide('/api/handoff/approve', ['App autorizado', 'O app para computador já está entrando na sua conta. Pode voltar para ele e fechar esta aba.']));
  deny.addEventListener('click', () => decide('/api/handoff/deny', ['Pedido recusado', 'O app para computador não entrou na sua conta.']));
  screen.querySelector('#handoff-continue').addEventListener('click', () => onContinue());

  return {
    /** Loads the request `requestId` for the signed-in `user`; false when there is nothing to show. */
    async open(requestId, user) {
      id = requestId;
      ask.hidden = false;
      done.hidden = true;
      status.hidden = true;
      let view;
      try {
        view = await api('POST', '/api/handoff/view', { id });
      } catch (failure) {
        if (failure.code !== 'HANDOFF_NOT_FOUND') throw failure;
        finish('Pedido expirado', failure.message);
        return;
      }
      const intro = screen.querySelector('#handoff-intro');
      intro.replaceChildren('O app do Finance Chat para computador pediu para entrar na conta ', Object.assign(document.createElement('strong'), { textContent: user.username }), '.');
      screen.querySelector('#handoff-code').textContent = view.code;
      screen.querySelector('#handoff-network').hidden = view.sameNetwork;
      screen.querySelector('#handoff-title').focus();
    },
  };
}
