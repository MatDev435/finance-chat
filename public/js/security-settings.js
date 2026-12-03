import { api } from './api.js';

/**
 * Fields of the second factor in a form (code of the authenticator app, or a
 * recovery code instead). Shown only while the app is active.
 */
export function secondFactorFields(container) {
  const block = container.querySelector('[data-second-factor]');
  const codeField = block.querySelector('[data-code-field]');
  const recoveryField = block.querySelector('[data-recovery-field]');
  const toggle = block.querySelector('[data-recovery-toggle]');
  const code = codeField.querySelector('input');
  const recovery = recoveryField.querySelector('input');
  let usingRecovery = false;

  function setRecovery(value) {
    usingRecovery = value;
    codeField.hidden = value;
    recoveryField.hidden = !value;
    toggle.textContent = value ? 'Usar o código do app autenticador' : 'Usar um código de recuperação';
  }
  toggle.addEventListener('click', () => {
    setRecovery(!usingRecovery);
    (usingRecovery ? recovery : code).focus();
  });

  return {
    show(active) {
      block.hidden = !active;
      setRecovery(false);
      code.value = '';
      recovery.value = '';
    },
    /** Body fields for the API (nothing when the app is not active). */
    values() {
      if (block.hidden) return {};
      return usingRecovery ? { recoveryCode: recovery.value.trim() } : { code: code.value.trim() };
    },
    focusFor(field) {
      if (field === 'recoveryCode') { setRecovery(true); recovery.focus(); return true; }
      if (field === 'code') { setRecovery(false); code.focus(); return true; }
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

async function copyText(text) {
  if (navigator.clipboard?.writeText && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return true;
  }
  return false;
}

/**
 * Settings → Security and authentication: password change and the
 * authenticator app (setup with QR code, recovery codes, turning it off).
 * Every sensitive change asks for the password (and a code, with the app on).
 */
export function createSecuritySettings({ panel, getUser }) {
  let security = null;

  /* ---------- Password ---------- */

  const passwordForm = panel.querySelector('#password-form');
  const passwordStatus = panel.querySelector('#password-status');
  const passwordFactor = secondFactorFields(passwordForm);

  passwordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { currentPassword, newPassword, confirmPassword } = passwordForm.elements;
    for (const input of [currentPassword, newPassword, confirmPassword]) input.removeAttribute('aria-invalid');
    if (newPassword.value !== confirmPassword.value) {
      setStatus(passwordStatus, 'error', 'A confirmação não é igual à nova senha.');
      confirmPassword.setAttribute('aria-invalid', 'true');
      confirmPassword.focus();
      return;
    }
    const button = passwordForm.querySelector('button[type="submit"]');
    button.disabled = true;
    setStatus(passwordStatus, 'info', 'Alterando a senha...');
    try {
      const data = await api('POST', '/api/security/password', {
        currentPassword: currentPassword.value, newPassword: newPassword.value, ...passwordFactor.values(),
      });
      passwordForm.reset();
      passwordFactor.clear();
      setStatus(passwordStatus, 'success', data.message);
    } catch (error) {
      setStatus(passwordStatus, 'error', error.message);
      const target = passwordForm.elements[error.field];
      if (target instanceof HTMLInputElement) {
        target.setAttribute('aria-invalid', 'true');
        target.focus();
      } else {
        passwordFactor.focusFor(error.field);
      }
    } finally {
      button.disabled = false;
    }
  });

  /* ---------- Authenticator app ---------- */

  const card = panel.querySelector('#totp-card');
  const badge = card.querySelector('#totp-badge');
  const steps = [...card.querySelectorAll('.security-step')];
  const passwordStep = card.querySelector('#totp-password-form');
  const scanStep = card.querySelector('#totp-scan-form');
  const codesStep = card.querySelector('#totp-codes');
  const confirmStep = card.querySelector('#totp-confirm-form');
  const confirmFactor = secondFactorFields(confirmStep);
  const recoveryList = card.querySelector('#recovery-list');
  const copyStatus = card.querySelector('#recovery-copy-status');
  let recoveryCodes = [];
  let confirmAction = null;

  /** Shows one step of the card; `message` is announced in that step's status line. */
  function showStep(name, { focus, message } = {}) {
    for (const step of steps) step.hidden = step.dataset.step !== name;
    const current = steps.find((step) => step.dataset.step === name);
    for (const status of current.querySelectorAll('.form-status[role="status"]')) setStatus(status, 'info', '');
    if (message) setStatus(current.querySelector('.form-status[role="status"]'), 'success', message);
    if (focus) current.querySelector(focus)?.focus();
  }

  function render() {
    const on = Boolean(security?.totp.enabled);
    badge.textContent = on ? 'Ativo' : 'Desativado';
    badge.classList.toggle('on', on);
    passwordFactor.show(on);
    const summary = card.querySelector('#totp-summary');
    summary.replaceChildren();
    if (on) {
      const row = (label, value) => {
        const group = document.createElement('div');
        group.append(Object.assign(document.createElement('dt'), { textContent: label }), Object.assign(document.createElement('dd'), { textContent: value }));
        summary.append(group);
      };
      row('Ativo desde', new Date(security.totp.since).toLocaleDateString('pt-BR'));
      const left = security.recoveryCodesLeft;
      row('Códigos de recuperação', left ? `${left} de 10 disponíve${left === 1 ? 'l' : 'is'}` : 'Nenhum disponível: gere novos');
    }
  }

  function showCodes(codes, title) {
    recoveryCodes = codes;
    recoveryList.replaceChildren(...codes.map((code) => Object.assign(document.createElement('li'), { textContent: code })));
    showStep('codes');
    setStatus(copyStatus, 'info', '');
    const heading = card.querySelector('#totp-codes-title');
    heading.textContent = title;
    heading.focus({ preventScroll: false });
  }

  function failure(form, error, factor) {
    const status = form.querySelector('.form-status[role="status"]');
    setStatus(status, 'error', error.message);
    const target = form.elements[error.field];
    if (target instanceof HTMLInputElement) target.focus();
    else factor?.focusFor(error.field);
  }

  async function submitting(form, task) {
    const buttons = [...form.querySelectorAll('button')];
    buttons.forEach((button) => { button.disabled = true; });
    try {
      await task();
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  card.querySelector('#totp-start').addEventListener('click', () => {
    passwordStep.reset();
    showStep('password', { focus: 'input[name="password"]' });
  });

  for (const button of card.querySelectorAll('[data-cancel]')) {
    button.addEventListener('click', () => {
      for (const form of card.querySelectorAll('form')) form.reset();
      confirmFactor.clear();
      showStep(security?.totp.enabled ? 'on' : 'off');
      card.querySelector(security?.totp.enabled ? '#totp-disable' : '#totp-start').focus();
    });
  }

  passwordStep.addEventListener('submit', (event) => {
    event.preventDefault();
    submitting(passwordStep, async () => {
      setStatus(passwordStep.querySelector('.form-status'), 'info', 'Conferindo...');
      try {
        const data = await api('POST', '/api/security/totp/setup', { password: passwordStep.elements.password.value });
        passwordStep.reset();
        card.querySelector('#totp-qr').src = data.qr;
        card.querySelector('#totp-secret').textContent = data.secret;
        scanStep.reset();
        showStep('scan', { focus: 'input[name="code"]' });
      } catch (error) {
        failure(passwordStep, error);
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
        security = data.security;
        render();
        card.querySelector('#totp-qr').removeAttribute('src');
        card.querySelector('#totp-secret').textContent = '';
        showCodes(data.recoveryCodes, 'Pronto! O app autenticador está ativo. A partir de agora, o Finance Chat pede o código dele ao entrar.');
      } catch (error) {
        if (error.code === 'NO_TOTP_SETUP') {
          showStep('password', { focus: 'input[name="password"]' });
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
    showStep('on', { focus: '#recovery-regenerate' });
  });

  function askConfirmation(action) {
    confirmAction = action;
    confirmStep.reset();
    confirmFactor.show(true);
    card.querySelector('#totp-confirm-intro').textContent = action === 'disable'
      ? 'Para desativar, confirme a sua senha e um código do app autenticador. Depois disso, o Finance Chat volta a pedir só a senha ao entrar, e os códigos de recuperação deixam de valer.'
      : 'Para gerar novos códigos, confirme a sua senha e um código do app autenticador. Os códigos antigos deixam de valer.';
    const submit = card.querySelector('#totp-confirm-submit');
    submit.textContent = action === 'disable' ? 'Desativar' : 'Gerar novos códigos';
    submit.className = action === 'disable' ? 'danger-button' : 'primary-button';
    showStep('confirm', { focus: 'input[name="password"]' });
  }

  card.querySelector('#totp-disable').addEventListener('click', () => askConfirmation('disable'));
  card.querySelector('#recovery-regenerate').addEventListener('click', () => askConfirmation('regenerate'));

  confirmStep.addEventListener('submit', (event) => {
    event.preventDefault();
    submitting(confirmStep, async () => {
      const body = { password: confirmStep.elements.password.value, ...confirmFactor.values() };
      setStatus(confirmStep.querySelector('.form-status'), 'info', 'Conferindo...');
      try {
        if (confirmAction === 'disable') {
          const data = await api('POST', '/api/security/totp/disable', body);
          security = data.security;
          render();
          showStep('off', { focus: '#totp-start', message: 'App autenticador desativado. O Finance Chat volta a pedir só a senha ao entrar.' });
        } else {
          const data = await api('POST', '/api/security/recovery-codes', body);
          security = data.security;
          render();
          showCodes(data.recoveryCodes, 'Novos códigos de recuperação gerados. Os anteriores deixaram de valer.');
        }
        confirmStep.reset();
        confirmFactor.clear();
      } catch (error) {
        failure(confirmStep, error, confirmFactor);
      }
    });
  });

  return {
    async open() {
      setStatus(passwordStatus, 'info', '');
      passwordForm.reset();
      try {
        security = await api('GET', '/api/security');
      } catch (error) {
        setStatus(passwordStatus, 'error', error.message);
        return;
      }
      render();
      // A step in progress (setup or new codes on screen) is kept while the settings stay open.
      const current = steps.find((step) => !step.hidden)?.dataset.step;
      if (!['scan', 'codes'].includes(current)) showStep(security.totp.enabled ? 'on' : 'off');
    },
  };
}
