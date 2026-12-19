//! QA-only Tauri IPC surface. The worker's reviewed capability remains false.
use monolith_lan_transport::{
    lifecycle::StudioLink,
    product_wire,
    registry::{IpcPoll, LeaseBook, Selection},
};
use serde::Serialize;
#[cfg(windows)]
use std::time::Duration;
use std::{
    io,
    sync::{Arc, Mutex, MutexGuard},
};
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, State, WebviewWindow, Wry,
};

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
        if !self.link.capability() || !state.foreground {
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
#[cfg(all(feature = "monolink-windows-physical-qa", windows, debug_assertions))]
const HOST_QA_IDENTIFIER: &str = "com.monolith.daw.lanqa";

impl Registry {
    fn for_app(_identifier: &str) -> Self {
        #[cfg(all(feature = "monolink-windows-physical-qa", windows, debug_assertions))]
        let link = if _identifier == HOST_QA_IDENTIFIER {
            StudioLink::new_physical_qa(product_wire::allowed)
        } else {
            StudioLink::new(product_wire::allowed)
        };
        #[cfg(not(all(feature = "monolink-windows-physical-qa", windows, debug_assertions)))]
        let link = StudioLink::new(product_wire::allowed);
        Self(Arc::new(Inner {
            link,
            gate: Mutex::new(Gate {
                foreground: cfg!(not(target_os = "android")),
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
fn owner(window: &WebviewWindow) -> Result<String, String> {
    if window.label() != "main" {
        return Err(REFUSED.into());
    }
    let url = window.url().map_err(|_| REFUSED.to_string())?;
    match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None)
            if url.username().is_empty() && url.password().is_none() =>
        {
            Ok(format!(
                "{}://{}/main",
                url.scheme(),
                url.host_str().unwrap_or_default()
            ))
        }
        _ => Err(REFUSED.into()),
    }
}

#[cfg(all(feature = "monolink-windows-physical-qa", windows, debug_assertions))]
pub(crate) fn physical_host_capability(window: &WebviewWindow) -> bool {
    owner(window).is_ok()
        && window.app_handle().config().identifier == HOST_QA_IDENTIFIER
        && window.try_state::<Registry>().is_some_and(|state| state.0.lock().is_ok())
}

#[cfg(all(test, feature = "monolink-windows-physical-qa", windows, debug_assertions))]
#[test]
fn physical_host_gate_only_applies_to_the_separate_debug_app_id() {
    assert!(!Registry::for_app("com.monolith.daw").0.link.capability());
    assert!(!Registry::for_app("com.monolith.monolink.lanqa").0.link.capability());
    assert!(Registry::for_app(HOST_QA_IDENTIFIER).0.link.capability());
}

#[tauri::command]
fn get_lan_native_capability(window: WebviewWindow, registry: State<'_, Registry>) -> bool {
    owner(&window).is_ok() && registry.0.lock().is_ok()
}

#[tauri::command]
async fn lan_list_private_interfaces(
    window: WebviewWindow,
    registry: State<'_, Registry>,
) -> Result<Vec<Selection>, String> {
    let origin = owner(&window)?;
    let shared = registry.0.clone();
    drop(shared.lock()?);
    #[cfg(windows)]
    {
        let list =
            tauri::async_runtime::spawn_blocking(monolith_lan_transport::windows::interfaces)
                .await
                .map_err(|_| REFUSED.to_string())?
                .map_err(show_error)?;
        return shared
            .lock()?
            .leases
            .give_selections(
                &origin,
                list.into_iter()
                    .map(|native| (native.id(), native.label, native.address, native.prefix)),
            )
            .map_err(show_error);
    }
    #[cfg(not(windows))]
    {
        let _ = origin;
        Err(NOT_AVAILABLE.into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HostStart {
    run_id: String,
    pairing_code: String,
    expires_in_seconds: u64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GuestStart {
    run_id: String,
}

#[tauri::command]
async fn lan_start_host(
    window: WebviewWindow,
    registry: State<'_, Registry>,
    selection_id: String,
) -> Result<HostStart, String> {
    let origin = owner(&window)?;
    let shared = registry.0.clone();
    #[cfg(windows)]
    {
        let (run_id, native_run, launch) = {
            let mut state = shared.lock()?;
            let selector = state
                .leases
                .take_selection(&origin, &selection_id)
                .map_err(show_error)?;
            let launch = shared
                .link
                .start_windows_host(selector)
                .map_err(show_error)?;
            let native_run = launch.run_id;
            let id = state
                .leases
                .publish_run(&origin, native_run)
                .map_err(show_error)?;
            (id, native_run, launch)
        };
        let secret =
            tauri::async_runtime::spawn_blocking(move || launch.into_offer(Duration::from_secs(3)))
                .await
                .map_err(|_| REFUSED.to_string())?
                .map_err(show_error)?;
        // The same main bundled origin must still own the ready run.
        if owner(&window).as_deref() != Ok(origin.as_str()) {
            let _ = shared.link.stop(native_run);
            return Err(REFUSED.into());
        }
        let mut state = shared.lock()?;
        let raw = state
            .leases
            .native_run(&origin, &run_id)
            .map_err(show_error)?;
        if shared
            .link
            .poll(raw, 0)
            .map_err(show_error)?
            .terminal
            .is_some()
        {
            return Err(REFUSED.into());
        }
        return Ok(HostStart {
            run_id,
            pairing_code: secret.expose(),
            expires_in_seconds: 90,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (origin, selection_id);
        drop(shared.lock()?);
        Err(NOT_AVAILABLE.into())
    }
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
    #[cfg(target_os = "android")]
    {
        let app = window.app_handle().clone();
        let mut state = shared.lock()?;
        let raw = shared
            .link
            .start_android_guest(pairing_code, device_name, move |private_peer| {
                let snapshot = tauri::async_runtime::block_on(crate::android::probe_lan_wifi(
                    &app,
                    private_peer,
                ))
                .map_err(|_| io::ErrorKind::PermissionDenied)?;
                let value =
                    serde_json::to_value(snapshot).map_err(|_| io::ErrorKind::InvalidData)?;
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
        return Ok(GuestStart { run_id: id });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (origin, pairing_code, device_name);
        drop(shared.lock()?);
        Err(NOT_AVAILABLE.into())
    }
}

#[tauri::command]
fn lan_approve_peer(
    window: WebviewWindow,
    registry: State<'_, Registry>,
    run_id: String,
    peer_id: String,
) -> Result<(), String> {
    let origin = owner(&window)?;
    let mut state = registry.0.lock()?;
    let (run, peer) = state
        .leases
        .approve_reference(&origin, &run_id, &peer_id)
        .map_err(show_error)?;
    registry
        .0
        .link
        .approve(run, peer)
        .inspect_err(|_| {
            let _ = registry.0.link.stop(run);
            state.leases.revoke();
        })
        .map_err(show_error)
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

/// Native-only proof harness for a future explicit Inspect action in the
/// separately identified debug host. Not a Tauri command; no renderer,
/// product menu, capability grant or network operation references this.
#[cfg(all(windows, debug_assertions, feature = "monolink-windows-discovery-dryrun-qa"))]
#[allow(dead_code)]
pub(crate) fn inspect_private_qa_host_discovery_plan(
    window: &WebviewWindow,
    opaque_run: &str,
    explicitly_inspected: bool,
    temporary_project_generation: Option<std::num::NonZeroU64>,
) -> Result<monolith_lan_transport::WindowsDiscoveryPlan, String> {
    let origin = owner(window)?;
    let app = window.app_handle();
    let profile = &app.config().identifier;
    if profile != HOST_QA_IDENTIFIER || !explicitly_inspected {
        return Err(REFUSED.into());
    }
    let registry = window.try_state::<Registry>().ok_or_else(|| NOT_AVAILABLE.to_string())?;
    let native_run = registry.0.lock()?.leases.native_run(&origin, opaque_run).map_err(show_error)?;
    let plan = registry.0.link.inspect_existing_windows_host_plan(
        native_run, profile, explicitly_inspected, temporary_project_generation,
    ).map_err(show_error)?;
    if owner(window).as_deref() != Ok(origin.as_str())
        || registry.0.lock()?.leases.native_run(&origin, opaque_run).map_err(show_error)? != native_run {
        return Err(REFUSED.into());
    }
    Ok(plan)
}

pub(crate) fn init() -> TauriPlugin<Wry> {
    Builder::new("studio-link")
        .setup(|app, _api| {
            let registry = Registry::for_app(&app.config().identifier);
            #[cfg(target_os = "android")]
            bind_android_activity(&registry.0);
            app.manage(registry);
            Ok(())
        })
        .on_navigation(|webview, _| {
            if webview.label() == "main" {
                if let Some(registry) = webview.app_handle().try_state::<Registry>() {
                    registry.0.remove_owner();
                }
            }
            true
        })
        .invoke_handler(tauri::generate_handler![
            // Qualify to avoid colliding with the unrelated app-level gate.
            self::get_lan_native_capability,
            lan_list_private_interfaces,
            lan_start_host,
            lan_connect,
            lan_approve_peer,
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

#[cfg(target_os = "android")]
struct ActivityState {
    foreground: bool,
    current: Option<std::sync::Weak<Inner>>,
}
#[cfg(target_os = "android")]
static ACTIVITY: Mutex<ActivityState> = Mutex::new(ActivityState {
    foreground: false,
    current: None,
});
#[cfg(target_os = "android")]
fn bind_android_activity(current: &Arc<Inner>) {
    if let Ok(mut activity) = ACTIVITY.lock() {
        if let Ok(mut gate) = current.gate.lock() {
            gate.foreground = activity.foreground;
        }
        activity.current = Some(Arc::downgrade(current));
    }
}
#[cfg(target_os = "android")]
pub(crate) fn android_foreground(foreground: bool) {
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
