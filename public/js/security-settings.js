import { api } from './api.js';
import { answerPasskeyPrompt, createPasskey, passkeyBlocker } from './webauthn.js';

const USE_LABELS = {
  code: 'Usar o código do app autenticador',
  recovery: 'Usar um código de recuperação',
  passkey: 'Usar uma passkey',
};

/**
 * Methods of the second factor available for a confirmation, in order of
 * preference: the authenticator app code first (typed in the same form), then
 * a passkey; recovery codes are the fallback of the app. `blocked` is set when
 * the only factor is a passkey this page cannot use (desktop app window).
 */
export function secondFactorMethods(factors, blocker = null) {
  const methods = [];
  if (factors?.totp) methods.push('code');
  if (factors?.passkey && !blocker) methods.push('passkey');
  if (factors?.recoveryCode) methods.push('recovery');
  return { methods, blocked: Boolean(factors?.passkey && blocker && !factors?.totp) };
}

/**
 * The second-factor block of a form: a code of the authenticator app, a
 * recovery code or a passkey, whichever the user has on this address. Hidden
 * when the password alone is enough.
 */
export function secondFactorFields(container) {
  const block = container.querySelector('[data-second-factor]');
  const panes = Object.fromEntries([...block.querySelectorAll('[data-method]')].map((node) => [node.dataset.method, node]));
  const switches = Object.fromEntries([...block.querySelectorAll('[data-use]')].map((node) => [node.dataset.use, node]));
  const code = panes.code.querySelector('input');
  const recovery = panes.recovery.querySelector('input');
  const passkeyText = panes.passkey.querySelector('span');
  const passkeyDefault = passkeyText.textContent;
  let methods = [];
  let current = null;
  let blocked = false;

  function use(method) {
    current = method;
    for (const [name, pane] of Object.entries(panes)) pane.hidden = name !== method;
    for (const [name, button] of Object.entries(switches)) {
      button.hidden = name === method || !methods.includes(name);
      button.textContent = USE_LABELS[name];
    }
  }

  for (const [name, button] of Object.entries(switches)) {
    button.addEventListener('click', () => {
      use(name);
      (name === 'code' ? code : name === 'recovery' ? recovery : null)?.focus();
    });
  }

  return {
    /** `factors` from GET /api/security ({ totp, recoveryCode, passkey }). */
    show(factors) {
      const result = secondFactorMethods(factors, passkeyBlocker());
      methods = result.methods;
      blocked = result.blocked;
      code.value = '';
      recovery.value = '';
      passkeyText.textContent = result.blocked
        ? 'Para confirmar, use a sua passkey abrindo o Finance Chat no navegador: ela não funciona dentro da janela do app.'
        : passkeyDefault;
      block.hidden = !methods.length && !result.blocked;
      use(result.blocked ? 'passkey' : (methods[0] ?? null));
    },
    get usesPasskey() {
      return !block.hidden && current === 'passkey';
    },
    /** Body fields for the API; with a passkey, shows the browser prompt first. */
    async values() {
      if (block.hidden || !current) return {};
      if (current === 'code') return { code: code.value.trim() };
      if (current === 'recovery') return { recoveryCode: recovery.value.trim() };
      if (blocked) throw Object.assign(new Error(passkeyText.textContent), { field: 'passkey' });
      return { passkey: await answerPasskeyPrompt(api, '/api/security/passkey-challenge') };
    },
    focusFor(field) {
      if (field === 'recoveryCode' && methods.includes('recovery')) { use('recovery'); recovery.focus(); return true; }
      if (field === 'code' && methods.includes('code')) { use('code'); code.focus(); return true; }
      if (field === 'passkey') {
        if (methods.includes('passkey')) use('passkey');
        return true;
      }
      return false;
    },
    clear() {
      code.value = '';
      recovery.value = '';
    },
  };
}

function setStatus(element, kind, text) {
  element.hidden = !text;
  element.className = `form-status ${kind}`;
  element.textContent = text || '';
}

/** "ana" + codes → the text of the recovery codes file. */
export function recoveryCodesText(username, codes, date = new Date()) {
  return [
    'Finance Chat: códigos de recuperação',
    `Usuário: ${username}`,
    `Gerados em: ${date.toLocaleString('pt-BR')}`,
    '',
    'Cada código permite entrar uma vez no lugar do código do app autenticador.',
    '',
    ...codes,
    '',
  ].join('\n');
}

/** Why passkeys cannot be added here (server address or this browser), or '' when they can. */
export function passkeyUnavailableText(server, blocker) {
  if (server && !server.available) {
    if (server.reason === 'ip') return 'Passkeys só funcionam com o Finance Chat aberto pelo nome do domínio, com HTTPS (por exemplo, https://finance.seudominio.com). Este endereço é um IP, então a opção fica desativada aqui.';
    if (server.reason === 'insecure') return 'Passkeys precisam de HTTPS. Este endereço usa HTTP sem criptografia, então a opção fica desativada aqui. Para usar, acesse o Finance Chat por um domínio com HTTPS.';
    return 'Passkeys não estão disponíveis neste endereço. Acesse o Finance Chat pelo nome do domínio, com HTTPS.';
  }
  if (blocker === 'desktop') return 'Dentro do app para computador as passkeys não funcionam. Para cadastrar uma, abra o Finance Chat no navegador.';
  if (blocker === 'insecure') return 'Passkeys precisam de HTTPS. Acesse o Finance Chat por um domínio com HTTPS.';
  if (blocker === 'browser') return 'Este navegador não oferece passkeys. Use uma versão recente do Chrome, Edge, Safari ou Firefox.';
  return '';
}

const dateText = (time) => new Date(time).toLocaleDateString('pt-BR');

async function copyText(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

/** Disables the buttons of a form while `task` runs. */
async function submitting(form, task) {
  const buttons = [...form.querySelectorAll('button')];
  buttons.forEach((button) => { button.disabled = true; });
  try {
    await task();
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

/** Shows an API error in the form's status line and moves the focus to the field it names. */
function failure(form, error, factor) {
  setStatus(form.querySelector('.form-status[role="status"]'), error.cancelled ? 'info' : 'error', error.message);
  const target = form.elements[error.field];
  if (target instanceof HTMLInputElement) {
    target.setAttribute('aria-invalid', 'true');
    target.focus();
  } else {
    factor?.focusFor(error.field);
  }
}

/** One card made of steps (only one visible); `message` is announced in that step's status line. */
function stepper(card) {
  const steps = [...card.querySelectorAll('.security-step')];
  return {
    get current() {
      return steps.find((step) => !step.hidden)?.dataset.step;
    },
    show(name, { focus, message } = {}) {
      for (const step of steps) step.hidden = step.dataset.step !== name;
      const current = steps.find((step) => step.dataset.step === name);
      for (const status of current.querySelectorAll('.form-status[role="status"]')) setStatus(status, 'info', '');
      for (const input of current.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid');
      if (message) setStatus(current.querySelector('.form-status[role="status"]'), 'success', message);
      if (focus) current.querySelector(focus)?.focus();
    },
  };
}

/**
 * Settings → Security and authentication: password change, the authenticator
 * app (setup with QR code, recovery codes, turning it off) and passkeys. Every
 * sensitive change asks for the password and the second factor the user has
 * on this address (app code, recovery code or passkey).
 */
export function createSecuritySettings({ panel, getUser }) {
  let security = null;
  const factorsOf = secondFactorFields;

  /* ---------- Password ---------- */

  const passwordForm = panel.querySelector('#password-form');
  const passwordStatus = panel.querySelector('#password-status');
  const passwordFactor = factorsOf(passwordForm);

  passwordForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const { currentPassword, newPassword, confirmPassword } = passwordForm.elements;
    for (const input of passwordForm.querySelectorAll('[aria-invalid]')) input.removeAttribute('aria-invalid');
    if (newPassword.value !== confirmPassword.value) {
      setStatus(passwordStatus, 'error', 'A confirmação não é igual à nova senha.');
      confirmPassword.setAttribute('aria-invalid', 'true');
      confirmPassword.focus();
      return;
    }
    submitting(passwordForm, async () => {
      setStatus(passwordStatus, 'info', passwordFactor.usesPasskey ? 'Confirme com a sua passkey...' : 'Alterando a senha...');
      try {
        const data = await api('POST', '/api/security/password', {
          currentPassword: currentPassword.value, newPassword: newPassword.value, ...(await passwordFactor.values()),
        });
        passwordForm.reset();
        passwordFactor.clear();
        setStatus(passwordStatus, 'success', data.message);
      } catch (error) {
        failure(passwordForm, error, passwordFactor);
      }
    });
  });

  /* ---------- Authenticator app ---------- */

  const card = panel.querySelector('#totp-card');
  const totpSteps = stepper(card);
  const badge = card.querySelector('#totp-badge');
  const passwordStep = card.querySelector('#totp-password-form');
  const scanStep = card.querySelector('#totp-scan-form');
  const confirmStep = card.querySelector('#totp-confirm-form');
  const startFactor = factorsOf(passwordStep);
  const confirmFactor = factorsOf(confirmStep);
  const recoveryList = card.querySelector('#recovery-list');
  const copyStatus = card.querySelector('#recovery-copy-status');
  let recoveryCodes = [];
  let confirmAction = null;

  function renderTotp() {
    const on = Boolean(security?.totp.enabled);
    badge.textContent = on ? 'Ativo' : 'Desativado';
    badge.classList.toggle('on', on);
    const summary = card.querySelector('#totp-summary');
    summary.replaceChildren();
    if (on) {
      const row = (label, value) => {
        const group = document.createElement('div');
        group.append(Object.assign(document.createElement('dt'), { textContent: label }), Object.assign(document.createElement('dd'), { textContent: value }));
        summary.append(group);
      };
      row('Ativo desde', dateText(security.totp.since));
      const left = security.recoveryCodesLeft;
      row('Códigos de recuperação', left ? `${left} de 10 disponíve${left === 1 ? 'l' : 'is'}` : 'Nenhum disponível: gere novos');
    }
  }

  function showCodes(codes, title) {
    recoveryCodes = codes;
    recoveryList.replaceChildren(...codes.map((code) => Object.assign(document.createElement('li'), { textContent: code })));
    totpSteps.show('codes');
    setStatus(copyStatus, 'info', '');
    const heading = card.querySelector('#totp-codes-title');
    heading.textContent = title;
    heading.focus({ preventScroll: false });
  }

  card.querySelector('#totp-start').addEventListener('click', () => {
    passwordStep.reset();
    startFactor.show(security?.factors);
    totpSteps.show('password', { focus: 'input[name="password"]' });
  });

  for (const button of card.querySelectorAll('[data-cancel]')) {
    button.addEventListener('click', () => {
      for (const form of card.querySelectorAll('form')) form.reset();
      confirmFactor.clear();
      startFactor.clear();
      totpSteps.show(security?.totp.enabled ? 'on' : 'off');
      card.querySelector(security?.totp.enabled ? '#totp-disable' : '#totp-start').focus();
    });
  }

  passwordStep.addEventListener('submit', (event) => {
    event.preventDefault();
    submitting(passwordStep, async () => {
      setStatus(passwordStep.querySelector('.form-status'), 'info', startFactor.usesPasskey ? 'Confirme com a sua passkey...' : 'Conferindo...');
      try {
        const data = await api('POST', '/api/security/totp/setup', { password: passwordStep.elements.password.value, ...(await startFactor.values()) });
        passwordStep.reset();
        card.querySelector('#totp-qr').src = data.qr;
        card.querySelector('#totp-secret').textContent = data.secret;
        scanStep.reset();
        totpSteps.show('scan', { focus: 'input[name="code"]' });
      } catch (error) {
        failure(passwordStep, error, startFactor);
      }
    });
  });

  card.querySelector('#totp-copy-secret').addEventListener('click', async () => {
    const status = scanStep.querySelector('.form-status');
    const secret = card.querySelector('#totp-secret').textContent.replace(/\s/g, '');
    try {
      setStatus(status, 'info', (await copyText(secret)) ? 'Chave copiada.' : 'Selecione a chave e copie manualmente.');
    } catch {
      setStatus(status, 'info', 'Selecione a chave e copie manualmente.');
    }
  });

  scanStep.addEventListener('submit', (event) => {
    event.preventDefault();
    submitting(scanStep, async () => {
      setStatus(scanStep.querySelector('.form-status'), 'info', 'Conferindo o código...');
      try {
        const data = await api('POST', '/api/security/totp/confirm', { code: scanStep.elements.code.value });
        update(data.security);
        card.querySelector('#totp-qr').removeAttribute('src');
        card.querySelector('#totp-secret').textContent = '';
        showCodes(data.recoveryCodes, 'Pronto! O app autenticador está ativo. A partir de agora, o Finance Chat pede o código dele ao entrar com a senha.');
      } catch (error) {
        if (error.code === 'NO_TOTP_SETUP') {
          startFactor.show(security?.factors);
          totpSteps.show('password', { focus: 'input[name="password"]' });
          setStatus(passwordStep.querySelector('.form-status'), 'error', error.message);
        } else {
          failure(scanStep, error);
        }
      }
    });
  });

  card.querySelector('#recovery-copy').addEventListener('click', async () => {
    try {
      const copied = await copyText(recoveryCodes.join('\n'));
      setStatus(copyStatus, copied ? 'success' : 'info', copied ? 'Códigos copiados.' : 'Selecione os códigos e copie manualmente.');
    } catch {
      setStatus(copyStatus, 'info', 'Selecione os códigos e copie manualmente.');
    }
  });

  card.querySelector('#recovery-download').addEventListener('click', () => {
    const blob = new Blob([recoveryCodesText(getUser()?.username ?? '', recoveryCodes)], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = Object.assign(document.createElement('a'), { href: url, download: 'finance-chat-codigos-de-recuperacao.txt' });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(copyStatus, 'success', 'Arquivo baixado. Guarde-o num lugar seguro.');
  });

  card.querySelector('#recovery-done').addEventListener('click', () => {
    recoveryCodes = [];
    recoveryList.replaceChildren();
    totpSteps.show('on', { focus: '#recovery-regenerate' });
  });

  function askConfirmation(action) {
    confirmAction = action;
    confirmStep.reset();
    confirmFactor.show(security?.factors);
    card.querySelector('#totp-confirm-intro').textContent = action === 'disable'
      ? 'Para desativar, confirme que é você. Depois disso, quem entra com a senha não precisa mais do código, e os códigos de recuperação deixam de valer.'
      : 'Para gerar novos códigos, confirme que é você. Os códigos antigos deixam de valer.';
    const submit = card.querySelector('#totp-confirm-submit');
    submit.textContent = action === 'disable' ? 'Desativar' : 'Gerar novos códigos';
    submit.className = action === 'disable' ? 'danger-button' : 'primary-button';
    totpSteps.show('confirm', { focus: 'input[name="password"]' });
  }

  card.querySelector('#totp-disable').addEventListener('click', () => askConfirmation('disable'));
  card.querySelector('#recovery-regenerate').addEventListener('click', () => askConfirmation('regenerate'));

  confirmStep.addEventListener('submit', (event) => {
    event.preventDefault();
    submitting(confirmStep, async () => {
      setStatus(confirmStep.querySelector('.form-status'), 'info', confirmFactor.usesPasskey ? 'Confirme com a sua passkey...' : 'Conferindo...');
      try {
        const body = { password: confirmStep.elements.password.value, ...(await confirmFactor.values()) };
        if (confirmAction === 'disable') {
          const data = await api('POST', '/api/security/totp/disable', body);
          update(data.security);
          totpSteps.show('off', { focus: '#totp-start', message: 'App autenticador desativado. O Finance Chat volta a pedir só a senha ao entrar.' });
        } else {
          const data = await api('POST', '/api/security/recovery-codes', body);
          update(data.security);
          showCodes(data.recoveryCodes, 'Novos códigos de recuperação gerados. Os anteriores deixaram de valer.');
        }
        confirmStep.reset();
        confirmFactor.clear();
      } catch (error) {
        failure(confirmStep, error, confirmFactor);
      }
    });
  });

  /* ---------- Passkeys ---------- */

  const passkeyCard = panel.querySelector('#passkey-card');
  const passkeySteps = stepper(passkeyCard);
  const passkeyBadge = passkeyCard.querySelector('#passkey-badge');
  const passkeyList = passkeyCard.querySelector('#passkey-list');
  const unavailable = passkeyCard.querySelector('#passkey-unavailable');
  const addButton = passkeyCard.querySelector('#passkey-add');
  const addForm = passkeyCard.querySelector('#passkey-add-form');
  const removeForm = passkeyCard.querySelector('#passkey-remove-form');
  const addFactor = factorsOf(addForm);
  const removeFactor = factorsOf(removeForm);
  // Options already confirmed by the server: pressing "Criar passkey" again (after a cancelled
  // prompt) shows the browser prompt directly, within a fresh click.
  let pendingRegistration = null;
  let removing = null;

  function renderPasskeys() {
    const { items } = security.passkeys;
    passkeyBadge.textContent = items.length ? `${items.length} cadastrada${items.length === 1 ? '' : 's'}` : 'Nenhuma';
    passkeyBadge.classList.toggle('on', items.length > 0);
    const text = passkeyUnavailableText(security.passkeys, passkeyBlocker());
    unavailable.hidden = !text;
    unavailable.textContent = text;
    addButton.disabled = Boolean(text);
    passkeyList.hidden = !items.length;
    passkeyList.replaceChildren(...items.map((item) => {
      const row = document.createElement('li');
      row.className = 'passkey-item';
      const info = document.createElement('div');
      info.className = 'passkey-text';
      const details = [`Criada em ${dateText(item.createdAt)}`, item.lastUsedAt ? `último uso em ${dateText(item.lastUsedAt)}` : 'ainda não usada'];
      if (item.synced) details.push('sincronizada entre aparelhos');
      info.append(Object.assign(document.createElement('strong'), { textContent: item.name }), Object.assign(document.createElement('small'), { textContent: details.join(' · ') }));
      if (!item.here) info.append(Object.assign(document.createElement('small'), { textContent: `Funciona só em ${item.domain}.` }));
      const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'link-button', textContent: 'Remover' });
      remove.setAttribute('aria-label', `Remover a passkey ${item.name}`);
      remove.addEventListener('click', () => askRemoval(item));
      row.append(info, remove);
      return row;
    }));
  }

  addButton.addEventListener('click', () => {
    pendingRegistration = null;
    addForm.reset();
    addFactor.show(security?.factors);
    passkeySteps.show('add', { focus: 'input[name="name"]' });
  });

  function askRemoval(item) {
    removing = item;
    removeForm.reset();
    removeFactor.show(security?.factors);
    passkeyCard.querySelector('#passkey-remove-intro').textContent = `Remover a passkey “${item.name}”? Ela deixa de entrar no Finance Chat. Se quiser, apague-a também do aparelho ou do gerenciador de senhas.`;
    passkeySteps.show('remove', { focus: 'input[name="password"]' });
  }

  for (const button of passkeyCard.querySelectorAll('[data-cancel]')) {
    button.addEventListener('click', () => {
      pendingRegistration = null;
      removing = null;
      addForm.reset();
      removeForm.reset();
      passkeySteps.show('idle', { focus: '#passkey-add' });
    });
  }

  addForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const status = addForm.querySelector('.form-status');
    submitting(addForm, async () => {
      try {
        if (!pendingRegistration) {
          setStatus(status, 'info', addFactor.usesPasskey ? 'Confirme com a passkey que você já tem...' : 'Conferindo...');
          const confirm = { password: addForm.elements.password.value, ...(await addFactor.values()) };
          pendingRegistration = await api('POST', '/api/security/passkeys/options', confirm);
        }
        setStatus(status, 'info', 'Siga as instruções do navegador para criar a passkey...');
        const response = await createPasskey(pendingRegistration.options);
        const data = await api('POST', '/api/security/passkeys', { challengeId: pendingRegistration.challengeId, response, name: addForm.elements.name.value });
        pendingRegistration = null;
        addForm.reset();
        update(data.security);
        passkeySteps.show('idle', { focus: '#passkey-add', message: `Passkey “${data.passkey.name}” criada. Na próxima vez, use “Entrar com passkey” na tela de entrada.` });
      } catch (error) {
        if (['PASSKEY_EXPIRED', 'PASSKEY_INVALID'].includes(error.code)) pendingRegistration = null;
        if (pendingRegistration && error.cancelled) {
          setStatus(status, 'info', `${error.message} Para tentar de novo, toque em “Criar passkey”.`);
          return;
        }
        failure(addForm, error, addFactor);
      }
    });
  });

  removeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!removing) return;
    submitting(removeForm, async () => {
      setStatus(removeForm.querySelector('.form-status'), 'info', removeFactor.usesPasskey ? 'Confirme com a sua passkey...' : 'Conferindo...');
      try {
        const body = { id: removing.id, password: removeForm.elements.password.value, ...(await removeFactor.values()) };
        const data = await api('POST', '/api/security/passkeys/remove', body);
        const name = removing.name;
        removing = null;
        removeForm.reset();
        update(data.security);
        passkeySteps.show('idle', { focus: '#passkey-add', message: `Passkey “${name}” removida.` });
      } catch (error) {
        failure(removeForm, error, removeFactor);
      }
    });
  });

  /* ---------- Shared ---------- */

  /** New summary from the server: badges, lists and which second factors each form asks for. */
  function update(summary) {
    security = summary;
    renderTotp();
    renderPasskeys();
    // Forms not being filled in follow the new factors (a step in progress keeps its fields).
    passwordFactor.show(security.factors);
    if (totpSteps.current !== 'confirm') confirmFactor.show(security.factors);
    if (totpSteps.current !== 'password') startFactor.show(security.factors);
    if (passkeySteps.current !== 'add') addFactor.show(security.factors);
    if (passkeySteps.current !== 'remove') removeFactor.show(security.factors);
  }

  return {
    async open() {
      setStatus(passwordStatus, 'info', '');
      passwordForm.reset();
      let summary;
      try {
        summary = await api('GET', '/api/security');
      } catch (error) {
        setStatus(passwordStatus, 'error', error.message);
        return;
      }
      // Steps in progress (setup or new codes on screen) are kept while the settings stay open.
      if (!['scan', 'codes'].includes(totpSteps.current)) totpSteps.show(summary.totp.enabled ? 'on' : 'off');
      if (!['add', 'remove'].includes(passkeySteps.current)) passkeySteps.show('idle');
      update(summary);
    },
  };
}
