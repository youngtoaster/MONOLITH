// CI-only CLAP with a predictable stereo gain and an intentionally failing variant.
#[path = "../../src-tauri/src/plugins/clap_ffi.rs"]
mod clap;
use clap::*;
use std::ffi::{c_char, c_void, CStr};

#[no_mangle]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: ClapVersion { major: 1, minor: 2, revision: 0 },
    init: Some(init), deinit: None, get_factory: Some(factory),
};
unsafe extern "C" fn init(_: *const c_char) -> bool { true }
unsafe extern "C" fn factory(_: *const c_char) -> *const c_void {
    static FACTORY: ClapPluginFactory = ClapPluginFactory {
        get_plugin_count: None, get_plugin_descriptor: None, create_plugin: Some(create),
    };
    (&FACTORY as *const ClapPluginFactory).cast()
}
unsafe extern "C" fn create(_: *const ClapPluginFactory, _: *const ClapHost, id: *const c_char) -> *const ClapPlugin {
    if CStr::from_ptr(id).to_bytes() == b"crash" { std::process::abort(); }
    Box::into_raw(Box::new(ClapPlugin {
        desc: std::ptr::null(), plugin_data: std::ptr::null_mut(), init: Some(ready),
        destroy: Some(destroy), activate: Some(activate), deactivate: None,
        start_processing: Some(ready), stop_processing: None, reset: None,
        process: Some(process), get_extension: None, on_main_thread: None,
    }))
}
unsafe extern "C" fn ready(_: *const ClapPlugin) -> bool { true }
unsafe extern "C" fn activate(_: *const ClapPlugin, _: f64, _: u32, _: u32) -> bool { true }
unsafe extern "C" fn destroy(p: *const ClapPlugin) { drop(Box::from_raw(p.cast_mut())); }
unsafe extern "C" fn process(_: *const ClapPlugin, block: *const ClapProcess) -> i32 {
    let b = &*block;
    for channel in 0..2 {
        let src = *(*b.audio_inputs).data32.add(channel);
        let dst = *(*b.audio_outputs).data32.add(channel);
        for i in 0..b.frames_count as usize { *dst.add(i) = *src.add(i) * 0.5; }
    }
    CLAP_PROCESS_CONTINUE
}
