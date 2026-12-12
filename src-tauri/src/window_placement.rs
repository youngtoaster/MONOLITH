use crate::workspace::app_settings_dir;
use serde::{Deserialize, Serialize};
use std::{fs, mem::size_of};
use tauri::{Manager, WindowEvent};
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowPlacement, SetWindowPlacement, SW_SHOWMAXIMIZED, SW_SHOWNORMAL, WINDOWPLACEMENT,
};

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Placement {
    // Windows workspace coordinates, including negative coordinates on secondary displays.
    bounds: [i32; 4],
    maximized: bool,
}

impl Placement {
    fn valid(&self) -> bool {
        let [left, top, right, bottom] = self.bounds;
        right.checked_sub(left).is_some_and(|w| w > 0)
            && bottom.checked_sub(top).is_some_and(|h| h > 0)
    }

    fn read(hwnd: HWND) -> Option<Self> {
        let p = native_placement(hwnd)?;
        let r = p.rcNormalPosition;
        let placement = Self {
            bounds: [r.left, r.top, r.right, r.bottom],
            maximized: p.showCmd == SW_SHOWMAXIMIZED as u32
                || p.flags & windows_sys::Win32::UI::WindowsAndMessaging::WPF_RESTORETOMAXIMIZED != 0,
        };
        placement.valid().then_some(placement)
    }

    fn restore(self, hwnd: HWND) {
        if !self.valid() {
            return;
        }
        if let Some(mut p) = native_placement(hwnd) {
            let [left, top, right, bottom] = self.bounds;
            p.rcNormalPosition = windows_sys::Win32::Foundation::RECT { left, top, right, bottom };
            p.flags = 0;
            p.showCmd = if self.maximized { SW_SHOWMAXIMIZED } else { SW_SHOWNORMAL } as u32;
            // Use the same workspace coordinate convention as GetWindowPlacement.
            unsafe { SetWindowPlacement(hwnd, &p) };
        }
    }
}

fn native_placement(hwnd: HWND) -> Option<WINDOWPLACEMENT> {
    let mut placement: WINDOWPLACEMENT = unsafe { std::mem::zeroed() };
    placement.length = size_of::<WINDOWPLACEMENT>() as u32;
    (unsafe { GetWindowPlacement(hwnd, &mut placement) } != 0).then_some(placement)
}

pub fn install(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else { return };
    let Ok(handle) = window.hwnd() else { return };
    let hwnd_value = handle.0 as usize;
    let path = app_settings_dir().join("window-placement.json");
    if let Some(saved) = fs::read(&path).ok().and_then(|data| serde_json::from_slice::<Placement>(&data).ok()) {
        saved.restore(hwnd_value as HWND);
    }
    // Capture on close request while the HWND is live, before the save/discard prompt.
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            if let Some(saved) = Placement::read(hwnd_value as HWND) {
                if let Ok(bytes) = serde_json::to_vec(&saved) {
                    let _ = fs::create_dir_all(app_settings_dir());
                    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
                    if fs::write(&tmp, bytes).is_ok() {
                        let _ = fs::rename(tmp, &path);
                    }
                }
            }
        }
    });
}
