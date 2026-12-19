//! Guest-only Android IPC. Production permits only the unavailable capability probe.
use monolith_lan_transport::{
    lifecycle::StudioLink,
    product_wire,
    registry::{IpcPoll, LeaseBook},
};
use serde::Serialize;
use std::{
    io,
    sync::{Arc, Mutex, MutexGuard},
};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, State, WebviewWindow, Wry,
};

// Both a debug-only compile opt-in and the OS-installed tester identity are required.
const MONOLINK_PHYSICAL_QA: bool = cfg!(feature = "monolink-physical-qa");
const NOT_AVAILABLE: &str = "Studio Link native pairing is not available in this build.";
const REFUSED: &str = "Studio Link request refused. Reopen the pairing window to start again.";

struct Gate {
    foreground: bool,
    leases: LeaseBook,
}
struct Inner {
    link: StudioLink,
    gate: Mutex<Gate>,
}
struct Registry(Arc<Inner>);

impl Inner {
    fn lock(&self) -> Result<MutexGuard<'_, Gate>, String> {
        let state = self.gate.lock().map_err(|_| REFUSED.to_string())?;
        if !MONOLINK_PHYSICAL_QA || !self.link.capability() || !state.foreground {
            return Err(NOT_AVAILABLE.into());
        }
        Ok(state)
    }
    fn remove_owner(&self) {
        if let Ok(mut gate) = self.gate.lock() {
            gate.leases.revoke();
            self.link.stop_active();
        }
    }
    fn shutdown(&self, permanent: bool) {
        if let Ok(mut gate) = self.gate.lock() {
            gate.foreground = false;
            gate.leases.revoke();
        }
        if permanent {
            self.link.app_closing();
        } else {
            self.link.stop_active();
        }
    }
}
impl Default for Registry {
    fn default() -> Self {
        #[cfg(feature = "monolink-physical-qa")]
        let link = StudioLink::new_physical_qa(product_wire::allowed);
        #[cfg(not(feature = "monolink-physical-qa"))]
        let link = StudioLink::new(product_wire::allowed);
        Self(Arc::new(Inner {
            link,
            gate: Mutex::new(Gate {
                foreground: false,
                leases: LeaseBook::default(),
            }),
        }))
    }
}
fn show_error(_: io::Error) -> String {
    REFUSED.into()
}

/// ACL removes all remote access; this second check also rejects detached
/// editors, dev/test WebViews, reused navigated origins and nonbundled apps.
pub(crate) fn owner(window: &WebviewWindow) -> Result<String, String> {
    if window.label() != "main" {
        return Err(REFUSED.into());
    }
    let url = window.url().map_err(|_| REFUSED.to_string())?;
    if bundled(&url) {
        Ok(format!(
            "{}://{}/main",
            url.scheme(),
            url.host_str().unwrap_or_default()
        ))
    } else {
        Err(REFUSED.into())
    }
}

pub(crate) fn bundled(url: &tauri::Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && matches!(
            (url.scheme(), url.host_str(), url.port()),
            ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None)
        )
}

#[tauri::command]
fn get_lan_native_capability(window: WebviewWindow, registry: State<'_, Registry>) -> bool {
    owner(&window).is_ok() && registry.0.lock().is_ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GuestStart {
    run_id: String,
}

#[tauri::command]
fn lan_connect(
    window: WebviewWindow,
    registry: State<'_, Registry>,
    pairing_code: String,
    device_name: String,
) -> Result<GuestStart, String> {
    let origin = owner(&window)?;
    let shared = &registry.0;
    let app = window.app_handle().clone();
    let mut state = shared.lock()?;
    let raw = shared
        .link
        .start_android_guest(pairing_code, device_name, move |private_peer| {
            let snapshot =
                tauri::async_runtime::block_on(crate::android::probe_lan_wifi(&app, private_peer))
                    .map_err(|_| io::ErrorKind::PermissionDenied)?;
            let value = serde_json::to_value(snapshot).map_err(|_| io::ErrorKind::InvalidData)?;
            serde_json::from_value(value).map_err(|_| io::ErrorKind::InvalidData.into())
        })
        .map_err(show_error)?;
    let id = state
        .leases
        .publish_run(&origin, raw)
        .inspect_err(|_| {
            let _ = shared.link.stop(raw);
        })
        .map_err(show_error)?;
    Ok(GuestStart { run_id: id })
}

#[tauri::command]
fn lan_poll(
    window: WebviewWindow,
    registry: State<'_, Registry>,
    run_id: String,
    after_seq: u64,
) -> Result<IpcPoll, String> {
    let origin = owner(&window)?;
    let mut state = registry.0.lock()?;
    let native_run = state
        .leases
        .native_run(&origin, &run_id)
        .map_err(show_error)?;
    let batch = match registry.0.link.poll(native_run, after_seq) {
        Ok(batch) => batch,
        Err(error) => {
            state.leases.revoke();
            return Err(show_error(error));
        }
    };
    state
        .leases
        .map_poll(&origin, &run_id, batch)
        .inspect_err(|_| {
            state.leases.revoke();
            let _ = registry.0.link.stop(native_run);
        })
        .map_err(show_error)
}

#[tauri::command]
fn lan_send(
    window: WebviewWindow,
    registry: State<'_, Registry>,
    run_id: String,
    lease_id: String,
    payload: serde_json::Value,
) -> Result<(), String> {
    let origin = owner(&window)?;
    let mut state = registry.0.lock()?;
    let run = state
        .leases
        .send_reference(&origin, &run_id, &lease_id)
        .map_err(show_error)?;
    registry.0.link.send(run, payload).map_err(show_error)
}

#[tauri::command]
fn lan_stop(
    window: WebviewWindow,
    registry: State<'_, Registry>,
    run_id: String,
) -> Result<(), String> {
    let origin = owner(&window)?;
    let mut state = registry.0.lock()?;
    let run = state
        .leases
        .native_run(&origin, &run_id)
        .map_err(show_error)?;
    state.leases.revoke();
    registry.0.link.stop(run).map_err(show_error)
}

pub(crate) fn init() -> TauriPlugin<Wry> {
    Builder::new("studio-link")
        .setup(|app, _api| {
            let registry = Registry::default();
            bind_android_activity(&registry.0);
            app.manage(registry);
            Ok(())
        })
        .on_navigation(|webview, url| {
            if webview.label() == "main" {
                if let Some(registry) = webview.app_handle().try_state::<Registry>() {
                    registry.0.remove_owner();
                }
            }
            bundled(url)
        })
        .invoke_handler(tauri::generate_handler![
            get_lan_native_capability,
            lan_connect,
            lan_poll,
            lan_send,
            lan_stop,
        ])
        .build()
}
pub(crate) fn app_close(app: &tauri::AppHandle) {
    if let Some(registry) = app.try_state::<Registry>() {
        registry.0.shutdown(true);
    }
}

struct ActivityState {
    foreground: bool,
    current: Option<std::sync::Weak<Inner>>,
}
static ACTIVITY: Mutex<ActivityState> = Mutex::new(ActivityState {
    foreground: false,
    current: None,
});
fn bind_android_activity(current: &Arc<Inner>) {
    if let Ok(mut activity) = ACTIVITY.lock() {
        if let Ok(mut gate) = current.gate.lock() {
            gate.foreground = activity.foreground;
        }
        activity.current = Some(Arc::downgrade(current));
    }
}
pub(crate) fn android_foreground(foreground: bool, physical_qa_identity: bool) {
    let foreground = foreground && physical_qa_identity && MONOLINK_PHYSICAL_QA;
    if let Ok(mut state) = ACTIVITY.lock() {
        state.foreground = foreground;
        if let Some(current) = state.current.as_ref().and_then(std::sync::Weak::upgrade) {
            if foreground {
                if let Ok(mut gate) = current.gate.lock() {
                    gate.foreground = true;
                }
            } else {
                current.shutdown(false);
            }
        }
    }
}
