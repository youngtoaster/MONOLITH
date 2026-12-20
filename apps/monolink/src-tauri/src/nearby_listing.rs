//! Foreground listing bridge. It has no destination, pairing, trust, or dial command.
use serde::{Deserialize, Serialize};
use tauri::{
    plugin::{Builder, PluginHandle, TauriPlugin},
    AppHandle, Manager, WebviewWindow, Wry,
};

const REFUSED: &str = "Nearby discovery unavailable.";
const PREFIX: &str = "MONOLITH Studio ";
const LIMIT: std::time::Duration = std::time::Duration::from_millis(1300);

struct NearbyBridge(PluginHandle<Wry>);

fn opaque_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_digit() || (b'a'..=b'f').contains(&c)
            }
        })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Capability {
    available: bool,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Phase {
    Scanning,
    Stopped,
    Finished,
    Permission,
    Unavailable,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Row {
    candidate_id: String,
    label: String,
    ttl_ms: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Snapshot {
    scan_id: String,
    phase: Phase,
    rows: Vec<Row>,
}

impl Snapshot {
    fn checked(self, requested: &str) -> Result<Self, String> {
        let mut ids = std::collections::HashSet::with_capacity(8);
        if self.scan_id == requested
            && self.rows.len() <= 8
            && (self.phase == Phase::Scanning || self.rows.is_empty())
            && self.rows.iter().all(|row| {
                opaque_id(&row.candidate_id)
                    && ids.insert(&row.candidate_id)
                    && (1..=12_000).contains(&row.ttl_ms)
                    && row.label.strip_prefix(PREFIX).is_some_and(|suffix| {
                        (6..=8).contains(&suffix.len())
                            && suffix.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
                    })
            })
        {
            Ok(self)
        } else {
            Err(REFUSED.into())
        }
    }
}

async fn mobile<T: serde::de::DeserializeOwned>(
    app: &AppHandle,
    name: &str,
    body: impl Serialize,
) -> Result<T, String> {
    let bridge = app.try_state::<NearbyBridge>().ok_or_else(|| REFUSED.to_string())?;
    tokio::time::timeout(LIMIT, bridge.0.run_mobile_plugin_async(name, body))
        .await
        .map_err(|_| REFUSED.to_string())?
        .map_err(|_| REFUSED.to_string())
}

#[tauri::command]
async fn nearby_capability(window: WebviewWindow) -> Result<bool, String> {
    crate::lan_ipc::owner(&window)?;
    Ok(mobile::<Capability>(window.app_handle(), "capability", ())
        .await
        .is_ok_and(|v| v.available))
}

async fn snapshot(window: WebviewWindow, name: &str, scan_id: String) -> Result<Snapshot, String> {
    crate::lan_ipc::owner(&window)?;
    if !opaque_id(&scan_id) {
        return Err(REFUSED.into());
    }
    let frame: Snapshot = mobile(window.app_handle(), name, serde_json::json!({"scanId": &scan_id})).await?;
    frame.checked(&scan_id)
}

#[tauri::command]
async fn nearby_start(window: WebviewWindow, scan_id: String) -> Result<Snapshot, String> {
    snapshot(window, "startNearby", scan_id).await
}

#[tauri::command]
async fn nearby_poll(window: WebviewWindow, scan_id: String) -> Result<Snapshot, String> {
    snapshot(window, "pollNearby", scan_id).await
}

#[tauri::command]
async fn nearby_stop(window: WebviewWindow, scan_id: String) -> Result<(), String> {
    crate::lan_ipc::owner(&window)?;
    if !opaque_id(&scan_id) {
        return Err(REFUSED.into());
    }
    let _: serde_json::Value = mobile(window.app_handle(), "stopNearby", serde_json::json!({"scanId": scan_id})).await?;
    Ok(())
}

pub(crate) fn stop_owner(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _: Result<serde_json::Value, String> = mobile(&app, "stopForOwner", ()).await;
    });
}

pub(crate) fn init() -> TauriPlugin<Wry> {
    Builder::new("studio-nearby")
        .setup(|app, api| {
            let handle = api.register_android_plugin(
                "com.monolith.monolink",
                "MonoLinkNearbyPlugin",
            )?;
            app.manage(NearbyBridge(handle));
            Ok(())
        })
        .on_navigation(|webview, url| {
            if webview.label() == "main" {
                stop_owner(webview.app_handle());
            }
            crate::lan_ipc::bundled(url)
        })
        .invoke_handler(tauri::generate_handler![
            nearby_capability,
            nearby_start,
            nearby_poll,
            nearby_stop,
        ])
        .build()
}
