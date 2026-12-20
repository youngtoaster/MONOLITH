//! Window-scoped commands for the private debug listing proof only.
use tauri::WebviewWindow;

#[cfg(all(windows,debug_assertions,feature="monolink-windows-in-app-qa"))]
mod gated {
    use super::*;
    use monolith_lan_transport::windows::in_app_listing::Session;
    use std::sync::{Mutex,atomic::{AtomicU64,Ordering}};
    static STOP_EPOCH: AtomicU64=AtomicU64::new(0);
    static ACTIVE: Mutex<Option<Session>>=Mutex::new(None);
    pub fn trusted(window:&WebviewWindow)->bool {
        window.label()=="main" && window.url().ok().is_some_and(|url| {
            url.username().is_empty() && url.password().is_none() && url.port().is_none()
             && matches!((url.scheme(),url.host_str()),("tauri",Some("localhost"))|("http"|"https",Some("tauri.localhost")))
        })
    }
    fn foreground(window:&WebviewWindow)->bool {
        trusted(window) && window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false)
    }
    pub fn start(window:WebviewWindow)->Result<(),String> {
        let epoch=STOP_EPOCH.load(Ordering::Acquire);
        if !foreground(&window) { return Err("Open the main MONOLITH window first.".into()); }
        {
            let slot=ACTIVE.lock().map_err(|_|"Discovery unavailable.".to_string())?;
            if slot.as_ref().is_some_and(|s|!s.finished()) { return Err("Discovery is still running or stopping.".into()); }
        }
        // Query native window state outside ACTIVE to avoid a lock cycle with focus events.
        let session=Session::start(move||STOP_EPOCH.load(Ordering::Acquire)==epoch && foreground(&window))
            .map_err(str::to_string)?;
        let mut slot=ACTIVE.lock().map_err(|_|"Discovery unavailable.".to_string())?;
        if STOP_EPOCH.load(Ordering::Acquire)!=epoch || slot.as_ref().is_some_and(|s|!s.finished()) {
            session.stop();
            return Err("Discovery was stopped.".into());
        }
        *slot=Some(session);
        Ok(())
    }
    pub fn status(window:&WebviewWindow)->Option<serde_json::Value> {
        if !trusted(window) { return None; }
        let slot=ACTIVE.lock().ok()?;
        serde_json::to_value(slot.as_ref()?.snapshot()).ok()
    }
    pub fn stop() {
        STOP_EPOCH.fetch_add(1,Ordering::AcqRel);
        if let Ok(slot)=ACTIVE.lock() { if let Some(session)=slot.as_ref(){ session.stop(); } }
    }
}

#[tauri::command]
pub async fn monolink_listing_capability(window:WebviewWindow)->bool {
    #[cfg(all(windows,debug_assertions,feature="monolink-windows-in-app-qa"))]
    { gated::trusted(&window) }
    #[cfg(not(all(windows,debug_assertions,feature="monolink-windows-in-app-qa")))]
    { let _=window; false }
}
#[tauri::command]
pub async fn monolink_listing_start(window:WebviewWindow)->Result<(),String> {
    #[cfg(all(windows,debug_assertions,feature="monolink-windows-in-app-qa"))]
    { gated::start(window) }
    #[cfg(not(all(windows,debug_assertions,feature="monolink-windows-in-app-qa")))]
    { let _=window; Err("Discovery unavailable in this build.".into()) }
}
#[tauri::command]
pub async fn monolink_listing_status(window:WebviewWindow)->Option<serde_json::Value> {
    #[cfg(all(windows,debug_assertions,feature="monolink-windows-in-app-qa"))]
    { gated::status(&window) }
    #[cfg(not(all(windows,debug_assertions,feature="monolink-windows-in-app-qa")))]
    { let _=window; None }
}
#[tauri::command]
pub async fn monolink_listing_stop(window:WebviewWindow) {
    #[cfg(all(windows,debug_assertions,feature="monolink-windows-in-app-qa"))]
    if gated::trusted(&window) { gated::stop(); }
    let _=window;
}
pub fn stop_all() {
    #[cfg(all(windows,debug_assertions,feature="monolink-windows-in-app-qa"))]
    gated::stop();
}
