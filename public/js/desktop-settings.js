/**
 * Settings → App para computador → "Este app": the settings of the desktop app
 * this page runs in (global shortcut, sound cues, autostart). Shown only inside
 * the app. The server address is changed on the app's own connection page
 * (change_server), never from here.
 */
import { invoke, isDesktop } from './desktop-bridge.js';

function setStatus(element, kind, text) {
  element.hidden = !text;
  element.className = `form-status ${kind}`;
  element.textContent = text || '';
}

export function createDesktopSettings(section) {
  const form = section.querySelector('#desktop-app-form');
  const status = section.querySelector('#desktop-app-status');
  const shortcutError = section.querySelector('#desktop-shortcut-error');
  const intro = section.querySelector('#desktop-app-intro');
  const defaultIntro = intro.textContent;

  function renderShortcutError(error) {
    shortcutError.hidden = !error;
    shortcutError.textContent = error || '';
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    setStatus(status, 'info', 'Salvando...');
    try {
      const result = await invoke('save_preferences', {
        input: { shortcut: form.elements.shortcut.value, sounds: form.elements.sounds.checked, autostart: form.elements.autostart.checked },
      });
      renderShortcutError(result.shortcutError);
      setStatus(status, result.shortcutError ? 'error' : 'success', result.shortcutError ? 'Salvo, mas o atalho escolhido não pôde ser registrado (veja acima).' : 'Configurações do app salvas.');
    } catch (error) {
      setStatus(status, 'error', String(error?.message ?? error));
    } finally {
      button.disabled = false;
    }
  });

  section.querySelector('#desktop-change-server').addEventListener('click', async () => {
    try {
      await invoke('change_server');
    } catch (error) {
      setStatus(status, 'error', String(error?.message ?? error));
    }
  });

  return {
    async open() {
      section.hidden = !isDesktop();
      if (section.hidden) return;
      setStatus(status, 'info', '');
      let current;
      try {
        current = await invoke('get_settings');
      } catch {
        // An app version from before these settings moved here: they are still in the tray menu.
        intro.textContent = 'Esta versão do app guarda as configurações numa janela própria: clique com o botão direito no ícone da bandeja e escolha “Configurações do app…”. Atualize o app para ajustá-las por aqui.';
        form.hidden = true;
        return;
      }
      intro.textContent = `${defaultIntro} Versão ${current.version}.`;
      form.hidden = false;
      form.elements['desktop-server'].value = current.serverUrl || '';
      const select = form.elements.shortcut;
      select.replaceChildren(...current.shortcuts.map((item) => Object.assign(document.createElement('option'), { value: item.value, textContent: item.label })));
      select.value = current.shortcut;
      form.elements.sounds.checked = current.sounds;
      form.elements.autostart.checked = current.autostart;
      renderShortcutError(current.shortcutError);
    },
  };
}
