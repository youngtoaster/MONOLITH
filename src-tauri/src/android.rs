use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{plugin::{Builder, PluginHandle, TauriPlugin}, AppHandle, Manager, Runtime};

static MICROPHONE_REQUESTED: AtomicBool = AtomicBool::new(false);

pub(crate) fn capture_requested() -> bool { MICROPHONE_REQUESTED.load(Ordering::Acquire) }
pub(crate) fn set_capture_requested(active: bool) { MICROPHONE_REQUESTED.store(active, Ordering::Release); }

struct AndroidBridge<R: Runtime>(PluginHandle<R>);

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("monolith-android").setup(|app, api| {
        let handle = api.register_android_plugin("com.monolith.daw", "MonolithAndroidPlugin")?;
        app.manage(AndroidBridge(handle));
        Ok(())
    }).build()
}

async fn invoke<T: serde::de::DeserializeOwned>(
    app: &AppHandle, name: &str, payload: impl serde::Serialize,
) -> Result<T, String> {
    app.state::<AndroidBridge<tauri::Wry>>().0.run_mobile_plugin_async(name, payload)
        .await.map_err(|error| error.to_string())
}

pub(crate) async fn open_external(app: &AppHandle, url: &str) -> Result<(), String> {
    let url = url.trim();
    if !(url.starts_with("https://") || url.starts_with("http://"))
        || url.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '<' | '>'))
    {
        return Err("Only valid HTTP or HTTPS links can open in the browser.".into());
    }
    invoke(app, "openExternal", serde_json::json!({"url":url})).await
}

#[derive(Deserialize)]
struct Paths { paths: Vec<String> }

pub(crate) async fn pick_documents(
    app: &AppHandle, title: &str, kind: &str, multiple: bool,
) -> Result<Vec<String>, String> {
    let paths: Paths = invoke(app, "pickDocuments",
        serde_json::json!({"title":title,"kind":kind,"multiple":multiple})).await?;
    Ok(paths.paths)
}

#[derive(Deserialize)]
struct Confirmed { accepted: bool }

pub(crate) async fn message(
    app: &AppHandle, title: &str, message: &str, confirm: bool,
) -> Result<bool, String> {
    let answer: Confirmed = invoke(app, "message",
        serde_json::json!({"title":title,"message":message,"confirm":confirm})).await?;
    Ok(answer.accepted)
}

#[derive(Deserialize)]
struct Microphone { granted: bool }

pub(crate) async fn request_microphone(app: &AppHandle) -> Result<(), String> {
    let permission: Microphone = invoke(app, "requestMicrophone", ()).await?;
    if !permission.granted {
        return Err("MONOLITH needs Android microphone permission to record. Enable it in the app settings and try again.".into());
    }
    Ok(())
}

pub(crate) async fn install_update(
    app: &AppHandle, version: String, digest: String, size: u64,
) -> Result<(), String> {
    invoke(app, "installUpdate", serde_json::json!({
        "version": version, "digest": digest, "size": size
    })).await
}
