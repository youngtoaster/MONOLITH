// No production CLI, package, DAW project, credential, or Android pairing path.
#[cfg(not(all(windows, debug_assertions)))]
compile_error!("The standalone MONOLINK discovery proof requires debug Windows.");

#[cfg(all(windows, debug_assertions))]
fn main() {
    use monolith_lan_transport::windows::nearby_windows_qa as qa;
    if std::env::args_os().len() == 1 {
        let status = qa::preflight();
        let body = format!("{status}\r\n\r\nThis read-only check did not start discovery. For a supervised test, see START HERE and use ordinary PowerShell. Do not grant administrator, firewall, or protection exceptions.");
        let text: Vec<u16> = body.encode_utf16().chain([0]).collect();
        let title: Vec<u16> = "MONOLINK Nearby QA - preflight".encode_utf16().chain([0]).collect();
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONINFORMATION, MB_OK, MB_SETFOREGROUND};
        let shown = unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONINFORMATION | MB_SETFOREGROUND) };
        if shown == 0 { eprintln!("Read-only preflight: {status}"); std::process::exit(1); }
        return;
    }
    if let Err(error) = qa::run() {
        eprintln!("QA stopped: {}", qa::safe_failure_message(&error));
        std::process::exit(1);
    }
}
