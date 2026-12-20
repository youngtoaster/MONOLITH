#![windows_subsystem = "windows"]
#[cfg(not(all(windows, debug_assertions, feature = "monolink-windows-in-app-qa")))]
compile_error!("The MONOLINK Windows GUI tester requires the private Windows debug feature");
mod monolink_listing_qa;

fn main() {
    let context = tauri::generate_context!();
    assert_eq!(context.config().identifier, "com.monolith.monolink.guiqa");
    let result = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            monolink_listing_qa::monolink_listing_capability,
            monolink_listing_qa::monolink_listing_start,
            monolink_listing_qa::monolink_listing_status,
            monolink_listing_qa::monolink_listing_stop
        ])
        .on_window_event(|_, event| {
            if matches!(event, tauri::WindowEvent::Focused(false) | tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed) {
                monolink_listing_qa::stop_all();
            }
        })
        .build(context);
    let Ok(app) = result else { std::process::exit(1) };
    app.run(|_, event| {
        if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
            monolink_listing_qa::stop_all();
        }
    });
}
