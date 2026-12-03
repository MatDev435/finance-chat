import { api } from './api.js';

const SAVED = {
  system: 'Pronto! O Finance Chat acompanha o tema do seu aparelho.',
  light: 'Pronto! Tema claro aplicado.',
  dark: 'Pronto! Tema escuro aplicado.',
};

/**
 * Settings → Appearance. A choice applies at once (window.FinanceChatTheme, from
 * /theme.js) and is saved for the account, so other devices follow it after login.
 */
export function createAppearance({ section, onSaved }) {
  const radios = [...section.querySelectorAll('input[name="theme"]')];
  const status = section.querySelector('#theme-status');
  let saving = Promise.resolve();

  function setStatus(kind, text) {
    status.hidden = !text;
    status.className = `form-status ${kind}`;
    status.textContent = text || '';
  }

  function check(preference) {
    for (const radio of radios) radio.checked = radio.value === preference;
  }

  section.addEventListener('change', (event) => {
    const preference = event.target.closest('input[name="theme"]')?.value;
    if (!preference) return;
    window.FinanceChatTheme?.set(preference);
    // Saves run in order, so a quick sequence of choices ends with the last one on the server.
    saving = saving.then(async () => {
      try {
        const { settings } = await api('PUT', '/api/settings', { theme: preference });
        setStatus('success', SAVED[settings.theme]);
        onSaved?.(settings);
      } catch (error) {
        setStatus('error', `O tema foi aplicado neste aparelho, mas não foi salvo na sua conta. ${error.message}`);
      }
    });
  });

  return {
    open(preference) {
      setStatus('info', '');
      check(preference ?? window.FinanceChatTheme?.preference ?? 'system');
    },
  };
}
