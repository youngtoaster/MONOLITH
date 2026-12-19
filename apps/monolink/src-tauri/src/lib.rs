#![cfg(target_os = "android")]

#[cfg(all(feature = "monolink-physical-qa", not(debug_assertions)))]
compile_error!("MonoLink physical pairing is restricted to debug tester packages.");

#[cfg(all(feature = "monolink-nearby-qa", not(debug_assertions)))]
compile_error!("MonoLink nearby listing is restricted to debug tester packages.");
#[cfg(all(feature = "monolink-nearby-qa", feature = "monolink-physical-qa"))]
compile_error!("MonoLink nearby listing and physical pairing are separate tester packages.");

mod android;
mod lan_ipc;
#[cfg(feature = "monolink-nearby-qa")]
mod nearby_qa;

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
    let builder = tauri::Builder::default()
        .plugin(android::init())
        .plugin(lan_ipc::init());
    #[cfg(feature = "monolink-nearby-qa")]
    let builder = builder.plugin(nearby_qa::init());
    let app = builder.build(tauri::generate_context!())
        .expect("MonoLink bootstrap failed");
    app.run(|app, event| {
        if matches!(
            event,
            tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
        ) {
            #[cfg(feature = "monolink-nearby-qa")]
            nearby_qa::stop_owner(app);
            lan_ipc::app_close(app);
        }
    });
}
