// CI-only CLAP. Each worker owns an independent gain and preset.
#[path = "../../src-tauri/src/plugins/clap_ffi.rs"]
mod clap;
use clap::*;
use std::ffi::{c_char, c_void, CStr};

#[no_mangle]
pub static clap_entry: ClapPluginEntry = ClapPluginEntry {
    clap_version: ClapVersion {
        major: 1,
        minor: 2,
        revision: 0,
    },
    init: Some(init),
    deinit: None,
    get_factory: Some(factory),
};
unsafe extern "C" fn init(_: *const c_char) -> bool {
    true
}
unsafe extern "C" fn factory(_: *const c_char) -> *const c_void {
    static FACTORY: ClapPluginFactory = ClapPluginFactory {
        get_plugin_count: None,
        get_plugin_descriptor: None,
        create_plugin: Some(create),
    };
    (&FACTORY as *const ClapPluginFactory).cast()
}

struct Fixture {
    kind: Box<[u8]>,
    gain: f64,
    sync: bool,
    fail_next_block: bool,
    fail_save: bool,
    no_state: bool,
    empty_save: bool,
    change_on_save: bool,
    refuse_after_save: bool,
    process_only: bool,
    stepped: bool,
}

unsafe extern "C" fn create(
    _: *const ClapPluginFactory,
    _: *const ClapHost,
    id: *const c_char,
) -> *const ClapPlugin {
    let id = CStr::from_ptr(id).to_bytes();
    if id == b"crash" {
        std::process::abort();
    }
    let state = Box::new(Fixture {
        kind: id.into(),
        gain: if id == b"stepped" { 0.0 } else { 0.5 },
        sync: id == b"sync",
        fail_next_block: id == b"dropout",
        fail_save: id == b"bad-save",
        no_state: matches!(id, b"no-state" | b"unreadable" | b"false-value" | b"unwritten-value"
            | b"missing-info" | b"no-count" | b"no-value" | b"readonly" | b"stateless"
            | b"late-control" | b"queued-unreadable"),
        empty_save: id == b"empty-save",
        change_on_save: id == b"changing-save",
        refuse_after_save: false,
        process_only: matches!(id, b"process-only" | b"queued-unreadable"),
        stepped: id == b"stepped",
    });
    Box::into_raw(Box::new(ClapPlugin {
        desc: std::ptr::null(),
        plugin_data: Box::into_raw(state).cast(),
        init: Some(ready),
        destroy: Some(destroy),
        activate: Some(activate),
        deactivate: None,
        start_processing: Some(ready),
        stop_processing: None,
        reset: None,
        process: Some(process),
        get_extension: Some(extension),
        on_main_thread: None,
    }))
}
unsafe extern "C" fn ready(_: *const ClapPlugin) -> bool {
    true
}
unsafe extern "C" fn activate(_: *const ClapPlugin, _: f64, _: u32, _: u32) -> bool {
    true
}
unsafe extern "C" fn destroy(p: *const ClapPlugin) {
    drop(Box::from_raw((*p).plugin_data.cast::<Fixture>()));
    drop(Box::from_raw(p.cast_mut()));
}

unsafe extern "C" fn extension(p: *const ClapPlugin, id: *const c_char) -> *const c_void {
    static PARAMS: ClapPluginParams = ClapPluginParams {
        count: Some(count),
        get_info: Some(info),
        get_value: Some(value),
        value_to_text: None,
        text_to_value: None,
        flush: Some(flush),
    };
    static STATE: ClapPluginState = ClapPluginState {
        save: Some(save),
        load: Some(load),
    };
    static NO_COUNT: ClapPluginParams = ClapPluginParams { count: None, ..PARAMS };
    static NO_VALUE: ClapPluginParams = ClapPluginParams { get_value: None, ..PARAMS };
    let fixture = &*(*p).plugin_data.cast::<Fixture>();
    match CStr::from_ptr(id).to_bytes() {
        b"clap.params" if fixture.kind.as_ref() == b"stateless" => std::ptr::null(),
        b"clap.params" if fixture.kind.as_ref() == b"no-count" => (&NO_COUNT as *const ClapPluginParams).cast(),
        b"clap.params" if matches!(fixture.kind.as_ref(), b"no-value" | b"readonly") => {
            (&NO_VALUE as *const ClapPluginParams).cast()
        }
        b"clap.params" => (&PARAMS as *const ClapPluginParams).cast(),
        b"clap.state" if !fixture.no_state => (&STATE as *const ClapPluginState).cast(),
        _ => std::ptr::null(),
    }
}

unsafe extern "C" fn count(p: *const ClapPlugin) -> u32 {
    if (*(*p).plugin_data.cast::<Fixture>()).kind.as_ref() == b"late-control" { 513 } else { 3 }
}
unsafe extern "C" fn info(p: *const ClapPlugin, index: u32, out: *mut ClapParamInfo) -> bool {
    let fixture = &*(*p).plugin_data.cast::<Fixture>();
    let kind = fixture.kind.as_ref();
    if index >= count(p) || (index == 0 && kind == b"missing-info" && fixture.gain == 1.625) {
        return false;
    }
    let mut result: ClapParamInfo = std::mem::zeroed();
    result.id = 7 + index;
    if index == 2 {
        // The lifetime smoke test observes the real worker, not just its slot.
        result.flags = CLAP_PARAM_IS_READONLY;
        result.max_value = u32::MAX as f64;
        *out = result;
        return true;
    }
    result.flags = if index == 1 || kind == b"readonly" || (kind == b"late-control" && index != 512) {
        1 << 3 // read-only meter
    } else if fixture.process_only {
        1 << 15 // requires a processing call
    } else if fixture.stepped {
        1
    } else {
        0
    };
    result.max_value = 2.0;
    result.default_value = if fixture.stepped { 0.0 } else { 0.5 };
    *out = result;
    true
}
unsafe extern "C" fn value(p: *const ClapPlugin, id: u32, out: *mut f64) -> bool {
    let fixture = &*(*p).plugin_data.cast::<Fixture>();
    if id == 9 {
        *out = std::process::id() as f64;
        return true;
    }
    if id == 7 {
        match fixture.kind.as_ref() {
            b"unreadable" if fixture.gain == 1.625 => return false,
            b"false-value" => { *out = 0.0625; return false; }
            b"unwritten-value" => return true,
            b"queued-unreadable" if fixture.gain == 0.5 => return false,
            b"read-after-save" if fixture.refuse_after_save => return false,
            _ => {}
        }
    }
    if !matches!(id, 7 | 8 | 519) {
        return false;
    }
    *out = fixture.gain;
    true
}
unsafe extern "C" fn flush(
    p: *const ClapPlugin,
    events: *const ClapInputEvents,
    _: *const ClapOutputEvents,
) {
    let fixture = &mut *(*p).plugin_data.cast::<Fixture>();
    for i in 0..(*events).size.unwrap()(events) {
        let header = (*events).get.unwrap()(events, i);
        if (*header).type_id == 5 && (*header).space_id == 0 {
            let event = &*header.cast::<ClapEventParamValue>();
            if matches!(event.param_id, 7 | 519) {
                fixture.gain = event.value;
            }
            // A write to the read-only meter is a host protocol error.
            if event.param_id == 8 {
                fixture.gain = 9.0;
            }
        }
    }
}
unsafe extern "C" fn save(p: *const ClapPlugin, s: *const ClapOStream) -> bool {
    let fixture = &mut *(*p).plugin_data.cast::<Fixture>();
    if fixture.kind.as_ref() == b"read-after-save" { fixture.refuse_after_save = true; }
    if fixture.empty_save { return true; }
    // Simulate a native editor gesture inside the serialization interval.
    if fixture.change_on_save {
        fixture.change_on_save = false;
        fixture.gain = 0.625;
    }
    let bytes = fixture.gain.to_le_bytes();
    let wrote = (*s).write.unwrap()(s, bytes.as_ptr().cast(), 8);
    wrote == 8 && !fixture.fail_save
}
unsafe extern "C" fn load(p: *const ClapPlugin, s: *const ClapIStream) -> bool {
    let mut bytes = [0; 8];
    if (*s).read.unwrap()(s, bytes.as_mut_ptr().cast(), 8) != 8 {
        return false;
    }
    (*(*p).plugin_data.cast::<Fixture>()).gain = f64::from_le_bytes(bytes);
    true
}
unsafe extern "C" fn process(p: *const ClapPlugin, block: *const ClapProcess) -> i32 {
    let b = &*block;
    flush(p, b.in_events, b.out_events);
    let fixture = &mut *(*p).plugin_data.cast::<Fixture>();
    let failed = std::mem::take(&mut fixture.fail_next_block);
    let gain = if failed {
        99.0 // Failed buffers must never be copied back into the track.
    } else if fixture.sync {
        let t = &*b.transport;
        if t.header.type_id == 9 && t.flags & 1 != 0 && t.flags & 4 == 0 {
            (t.tempo / 240.0) as f32
        } else {
            0.0
        }
    } else {
        fixture.gain as f32
    };
    for channel in 0..2 {
        let src = *(*b.audio_inputs).data32.add(channel);
        let dst = *(*b.audio_outputs).data32.add(channel);
        for i in 0..b.frames_count as usize {
            *dst.add(i) = *src.add(i) * gain;
        }
    }
    if failed {
        0
    } else {
        CLAP_PROCESS_CONTINUE
    }
}
