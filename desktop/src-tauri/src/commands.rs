//! Commands called from the pages. Which page may call which command is decided by the
//! capabilities: the Finance Chat site only gets the "site" set (permissions/default.toml).

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;

use crate::settings::{self, Settings, SHORTCUTS};
use crate::{shortcut, windows, AppState};

/* ---------- Site (remote) and local pages ---------- */

#[tauri::command]
pub fn quick_ready(app: AppHandle) {
    app.state::<AppState>().set_quick_ready(true);
    crate::voice::resend_state(&app);
}

#[tauri::command]
pub fn quick_hide(app: AppHandle) {
    windows::hide_quick(&app);
}

#[tauri::command]
pub fn quick_resize(app: AppHandle, height: f64) {
    windows::resize_quick(&app, height);
}

/// Shows the main window; with an account id, the chat of that account opens there.
#[tauri::command]
pub fn open_main(app: AppHandle, account_id: Option<String>) {
    windows::hide_quick(&app);
    windows::show_main(&app);
    if let Some(account_id) = account_id.filter(|id| !id.is_empty() && id.len() <= 64) {
        let _ = app.emit_to(windows::MAIN, "desktop://open-account", json!({ "accountId": account_id }));
    }
}

/// The app settings are in the site: main window, Settings → App para computador.
#[tauri::command]
pub fn open_settings(app: AppHandle) {
    windows::hide_quick(&app);
    windows::open_app_settings(&app);
}

/// Whether the tray asked for the settings since the site last checked (read once).
#[tauri::command]
pub fn take_settings_request(app: AppHandle) -> bool {
    app.state::<AppState>().take_settings_request()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreferencesInput {
    shortcut: String,
    sounds: bool,
    autostart: bool,
}

/// Settings tab of the site: shortcut, sounds and autostart. The server address is not
/// among them: it only changes on the bundled connection page (change_server), so a
/// compromised page can never point the app (and its microphone) somewhere else.
#[tauri::command]
pub fn save_preferences(app: AppHandle, input: PreferencesInput) -> Result<SaveResult, String> {
    let current = app.state::<AppState>().settings.lock().map(|settings| settings.clone()).unwrap_or_default();
    let next = Settings { server_url: current.server_url.clone(), shortcut: input.shortcut, sounds: input.sounds };
    apply_settings(&app, current, next, input.autostart)
}

/// "Trocar o endereço" in the site: the main window goes back to the bundled connection page.
#[tauri::command]
pub fn change_server(window: WebviewWindow) -> Result<(), String> {
    if window.label() != windows::MAIN {
        return Err("Troque o endereço pela janela principal.".into());
    }
    window.navigate(windows::bundled_url("index.html?change=1")).map_err(|_| "Não foi possível abrir a tela de conexão.".to_string())
}

/// Sign-in by the browser (passkeys and password managers work there, not in the app window):
/// opens the authorization page of the configured server in the system browser. The site only
/// passes the id of its request; the address is always built from the configured origin.
#[tauri::command]
pub fn open_browser_login(app: AppHandle, id: String) -> Result<(), String> {
    let valid = !id.is_empty() && id.len() <= 64 && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if !valid {
        return Err("Pedido de entrada inválido.".into());
    }
    let origin = app
        .state::<AppState>()
        .settings
        .lock()
        .ok()
        .and_then(|settings| settings.server_url.clone())
        .ok_or_else(|| "Configure o endereço do Finance Chat primeiro.".to_string())?;
    open_in_system_browser(&format!("{origin}/?handoff={id}"))
}

/// Opens `url` in the default browser with the system's own opener. No shell is involved:
/// the address goes as a single argument.
fn open_in_system_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("rundll32");
        command.args(["url.dll,FileProtocolHandler", url]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(url);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    };
    let mut child = command.spawn().map_err(|_| "Não foi possível abrir o navegador.".to_string())?;
    // The opener exits right away; waiting in the background avoids a zombie process on Linux.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Microphone button of the quick window: start listening, or stop and transcribe.
#[tauri::command]
pub fn voice_toggle(app: AppHandle) {
    crate::voice::toggle(&app);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    version: String,
    shortcut: String,
    shortcut_label: String,
    shortcut_error: Option<String>,
    shortcut_paused: bool,
    voice_ready: bool,
}

/// A summary for the site: version, shortcut and whether voice is ready (no settings values beyond that).
#[tauri::command]
pub fn desktop_info(app: AppHandle) -> DesktopInfo {
    let state = app.state::<AppState>();
    let current = state.settings.lock().map(|settings| settings.clone()).unwrap_or_default();
    DesktopInfo {
        version: app.package_info().version.to_string(),
        shortcut_label: shortcut::label(&current.shortcut),
        shortcut: current.shortcut,
        shortcut_error: state.shortcut_error.lock().ok().and_then(|error| error.clone()),
        shortcut_paused: state.shortcut_paused(),
        voice_ready: crate::voice::ready(&app),
    }
}

/* ---------- Local pages only (loader, setup, settings) ---------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoaderTarget {
    server_url: Option<String>,
    /// Where the window goes once the server answers.
    url: Option<String>,
}

#[tauri::command]
pub fn loader_target(app: AppHandle, window: String) -> LoaderTarget {
    let server_url = app.state::<AppState>().settings.lock().ok().and_then(|settings| settings.server_url.clone());
    let path = if window == windows::QUICK { "/quick" } else { "/" };
    LoaderTarget { url: server_url.as_ref().map(|origin| format!("{origin}{path}")), server_url }
}

/// Checks that the address answers like a Finance Chat server (GET /health → {"ok":true}).
#[tauri::command]
pub async fn check_server(url: String) -> Result<String, String> {
    let origin = settings::normalize_server_url(&url)?;
    let client = reqwest::Client::builder().timeout(Duration::from_secs(8)).build().map_err(|error| error.to_string())?;
    let response = client
        .get(format!("{origin}/health"))
        .send()
        .await
        .map_err(|_| format!("Não foi possível conectar a {origin}. Verifique o endereço e a sua conexão."))?;
    let not_finance_chat = || format!("{origin} respondeu, mas não parece ser um servidor do Finance Chat.");
    if !response.status().is_success() {
        return Err(not_finance_chat());
    }
    let body = response.text().await.map_err(|_| not_finance_chat())?;
    let value: serde_json::Value = serde_json::from_str(&body).map_err(|_| not_finance_chat())?;
    if value.get("ok") != Some(&serde_json::Value::Bool(true)) {
        return Err(not_finance_chat());
    }
    Ok(origin)
}

#[derive(Serialize)]
pub struct Choice {
    value: String,
    label: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    server_url: Option<String>,
    shortcut: String,
    shortcuts: Vec<Choice>,
    shortcut_error: Option<String>,
    sounds: bool,
    autostart: bool,
    version: String,
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> SettingsView {
    let state = app.state::<AppState>();
    let current = state.settings.lock().map(|settings| settings.clone()).unwrap_or_default();
    SettingsView {
        shortcuts: SHORTCUTS.iter().map(|value| Choice { value: (*value).into(), label: shortcut::label(value) }).collect(),
        shortcut_error: state.shortcut_error.lock().ok().and_then(|error| error.clone()),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        version: app.package_info().version.to_string(),
        server_url: current.server_url,
        shortcut: current.shortcut,
        sounds: current.sounds,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsInput {
    server_url: String,
    shortcut: String,
    sounds: bool,
    autostart: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    /// The server changed: the app restarts so the new site gets its permissions.
    restarting: bool,
    shortcut_error: Option<String>,
}

#[tauri::command]
pub fn save_settings(app: AppHandle, input: SettingsInput) -> Result<SaveResult, String> {
    let server_url = settings::normalize_server_url(&input.server_url)?;
    let previous = app.state::<AppState>().settings.lock().map(|settings| settings.clone()).unwrap_or_default();
    let next = Settings { server_url: Some(server_url), shortcut: input.shortcut, sounds: input.sounds };
    apply_settings(&app, previous, next, input.autostart)
}

/// Saves and applies the settings: shortcut, autostart and, when the server changed, a restart
/// (the new site needs its permissions).
fn apply_settings(app: &AppHandle, previous: Settings, next: Settings, autostart_enabled: bool) -> Result<SaveResult, String> {
    if !SHORTCUTS.contains(&next.shortcut.as_str()) {
        return Err("Escolha um dos atalhos da lista.".into());
    }
    let state = app.state::<AppState>();
    settings::save(app, &next)?;
    if let Ok(mut current) = state.settings.lock() {
        *current = next.clone();
    }
    let autostart = app.autolaunch();
    let result = if autostart_enabled { autostart.enable() } else { autostart.disable() };
    if result.is_err() {
        return Err("As configurações foram salvas, mas não foi possível alterar o início automático.".into());
    }
    if next.shortcut != previous.shortcut {
        shortcut::apply(app);
    }
    let restarting = next.server_url != previous.server_url;
    if restarting {
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(400));
            app.restart();
        });
    }
    Ok(SaveResult { restarting, shortcut_error: state.shortcut_error.lock().ok().and_then(|error| error.clone()) })
}
