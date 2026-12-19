#![cfg(target_os = "android")]

#[cfg(all(feature = "monolink-physical-qa", not(debug_assertions)))]
compile_error!("MonoLink physical pairing is restricted to debug tester packages.");

mod android;
mod lan_ipc;

#[no_mangle]
pub extern "system" fn Java_com_monolith_monolink_MainActivity_nativeStudioLinkForeground(
    _env: *mut std::ffi::c_void,
    _activity: *mut std::ffi::c_void,
    foreground: u8,
    physical_qa_identity: u8,
) {
    lan_ipc::android_foreground(foreground != 0, physical_qa_identity != 0);
}

#[tauri::mobile_entry_point]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(android::init())
        .plugin(lan_ipc::init())
        .build(tauri::generate_context!())
        .expect("MonoLink bootstrap failed");
    app.run(|app, event| {
        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            lan_ipc::app_close(app);
        }
    });
}
