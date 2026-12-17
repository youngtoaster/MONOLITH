//! Minimal pure-Rust Windows COM / VST3 FFI bindings (x86_64 Win64 ABI).
//!
//! Designed so MSVC/C++-compiled `.vst3` bundles (including Waves `WaveShell1-VST3`)
//! and single-file VST3 DLLs work without requiring an external C++ SDK build on MinGW.

#![allow(non_snake_case, non_camel_case_types, dead_code)]

use std::ffi::c_void;
use std::sync::atomic::{AtomicI32, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

pub type TResult = i32;
pub type TUID = [u8; 16];
pub type ParamID = u32;
pub type UnitID = i32;
pub type SpeakerArrangement = u64;

pub const K_RESULT_OK: TResult = 0;
pub const K_RESULT_TRUE: TResult = 0;
pub const K_RESULT_FALSE: TResult = 1;
pub const K_NO_INTERFACE: TResult = 0x80004002u32 as i32;
pub const K_NOT_IMPLEMENTED: TResult = 0x80004001u32 as i32;
pub const K_INVALID_ARGUMENT: TResult = 0x80070057u32 as i32;

pub const MEDIA_AUDIO: i32 = 0;
pub const MEDIA_EVENT: i32 = 1;
pub const DIR_INPUT: i32 = 0;
pub const DIR_OUTPUT: i32 = 1;

pub const PROCESS_REALTIME: i32 = 0;
pub const PROCESS_PREFETCH: i32 = 1;
pub const PROCESS_OFFLINE: i32 = 2;

pub const SAMPLE_32: i32 = 0;
pub const SPEAKER_STEREO: SpeakerArrangement = 0x3; // kSpeakerL | kSpeakerR
pub const SPEAKER_MONO: SpeakerArrangement = 1 << 19; // kSpeakerM

/// VST3 `INLINE_UID` with `COM_COMPATIBLE = 1` byte ordering on Windows.
pub const fn vst3_uid(l1: u32, l2: u32, l3: u32, l4: u32) -> TUID {
    [
        (l1 & 0xFF) as u8,
        ((l1 >> 8) & 0xFF) as u8,
        ((l1 >> 16) & 0xFF) as u8,
        ((l1 >> 24) & 0xFF) as u8,
        ((l2 >> 16) & 0xFF) as u8,
        ((l2 >> 24) & 0xFF) as u8,
        (l2 & 0xFF) as u8,
        ((l2 >> 8) & 0xFF) as u8,
        ((l3 >> 24) & 0xFF) as u8,
        ((l3 >> 16) & 0xFF) as u8,
        ((l3 >> 8) & 0xFF) as u8,
        (l3 & 0xFF) as u8,
        ((l4 >> 24) & 0xFF) as u8,
        ((l4 >> 16) & 0xFF) as u8,
        ((l4 >> 8) & 0xFF) as u8,
        (l4 & 0xFF) as u8,
    ]
}

pub const IID_FUNKNOWN: TUID = vst3_uid(0x00000000, 0x00000000, 0xC0000000, 0x00000046);
pub const IID_IPLUGIN_FACTORY: TUID = vst3_uid(0x7A4D811C, 0x52114A1F, 0xAED9D2EE, 0x0B43BF9F);
pub const IID_IPLUGIN_FACTORY2: TUID = vst3_uid(0x0007B650, 0xF24B4C0B, 0xA464EDB9, 0xF00B2ABB);
pub const IID_IPLUGIN_FACTORY3: TUID = vst3_uid(0x4555A2AB, 0xC1234E57, 0x9B122910, 0x36878931);
pub const IID_IHOST_APPLICATION: TUID = vst3_uid(0x58E595CC, 0xDB2D4969, 0x8B6AAF8C, 0x36A664E5);
pub const IID_IPLUGIN_BASE: TUID = vst3_uid(0x22888DDB, 0x156E45AE, 0x8358B348, 0x08190625);
pub const IID_ICOMPONENT: TUID = vst3_uid(0xE831FF31, 0xF2D54301, 0x928EBBEE, 0x25697802);
pub const IID_IAUDIO_PROCESSOR: TUID = vst3_uid(0x42043F99, 0xB7DA453C, 0xA569E79D, 0x9AAEC33D);
pub const IID_IEDIT_CONTROLLER: TUID = vst3_uid(0xDCD7BBE3, 0x7742448D, 0xA874AACC, 0x979C759E);
pub const IID_ICOMPONENT_HANDLER: TUID = vst3_uid(0x93A0BEA3, 0x0BD045DB, 0x8E890B0C, 0xC1E46AC6);
pub const IID_ICONNECTION_POINT: TUID = vst3_uid(0x70A4156F, 0x6E6E4026, 0x989148BF, 0xAA60D8D1);
pub const IID_IPLUG_VIEW: TUID = vst3_uid(0x5BC32507, 0xD06049EA, 0xA6151B52, 0x2B755B29);
pub const IID_IPLUG_FRAME: TUID = vst3_uid(0x367FAF01, 0xAFA94693, 0x8D4DA2A0, 0xED0882A3);
pub const IID_IBSTREAM: TUID = vst3_uid(0xC3BF6EA2, 0x30994752, 0x9B6BF990, 0x1EE33E9B);
pub const IID_IPARAMETER_CHANGES: TUID = vst3_uid(0xA4779663, 0x0BB64A56, 0xB44384A8, 0x466FEB9D);
pub const IID_IPARAM_VALUE_QUEUE: TUID = vst3_uid(0x01263A18, 0xED074F6F, 0x98C9D356, 0x4686F9BA);

pub fn uid_to_hex(uid: &TUID) -> String {
    let mut s = String::with_capacity(32);
    for b in uid {
        s.push_str(&format!("{:02X}", b));
    }
    s
}

pub fn hex_to_uid(hex: &str) -> Option<TUID> {
    let clean = hex.trim();
    if clean.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for (i, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&clean[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

pub fn cstr_buf_to_string(buf: &[u8]) -> String {
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).trim().to_string()
}

pub fn utf16_buf_to_string(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end]).trim().to_string()
}

pub fn write_utf16_str(dst: &mut [u16], text: &str) {
    dst.fill(0);
    for (i, ch) in text.encode_utf16().take(dst.len().saturating_sub(1)).enumerate() {
        dst[i] = ch;
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct FUnknownVtbl {
    pub queryInterface: unsafe extern "system" fn(
        this: *mut c_void,
        iid: *const TUID,
        obj: *mut *mut c_void,
    ) -> TResult,
    pub addRef: unsafe extern "system" fn(this: *mut c_void) -> u32,
    pub release: unsafe extern "system" fn(this: *mut c_void) -> u32,
}

#[repr(C)]
pub struct ComObject {
    pub vtbl: *const FUnknownVtbl,
}

pub unsafe fn com_add_ref(ptr: *mut c_void) -> u32 {
    if ptr.is_null() {
        return 0;
    }
    let vtbl = (*(ptr as *mut ComObject)).vtbl;
    ((*vtbl).addRef)(ptr)
}

pub unsafe fn com_release(ptr: *mut c_void) -> u32 {
    if ptr.is_null() {
        return 0;
    }
    let vtbl = (*(ptr as *mut ComObject)).vtbl;
    ((*vtbl).release)(ptr)
}

pub unsafe fn com_query_interface(ptr: *mut c_void, iid: &TUID) -> Option<*mut c_void> {
    if ptr.is_null() {
        return None;
    }
    let vtbl = (*(ptr as *mut ComObject)).vtbl;
    let mut out: *mut c_void = std::ptr::null_mut();
    let res = ((*vtbl).queryInterface)(ptr, iid as *const TUID, &mut out);
    if res == K_RESULT_OK && !out.is_null() {
        Some(out)
    } else {
        None
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PFactoryInfo {
    pub vendor: [u8; 64],
    pub url: [u8; 256],
    pub email: [u8; 128],
    pub flags: i32,
}

impl Default for PFactoryInfo {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PClassInfo {
    pub cid: TUID,
    pub cardinality: i32,
    pub category: [u8; 32],
    pub name: [u8; 64],
}

impl Default for PClassInfo {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PClassInfo2 {
    pub cid: TUID,
    pub cardinality: i32,
    pub category: [u8; 32],
    pub name: [u8; 64],
    pub class_flags: u32,
    pub sub_categories: [u8; 128],
    pub vendor: [u8; 64],
    pub version: [u8; 64],
    pub sdk_version: [u8; 64],
}

impl Default for PClassInfo2 {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct PClassInfoW {
    pub cid: TUID,
    pub cardinality: i32,
    pub category: [u8; 32],
    pub name: [u16; 64],
    pub class_flags: u32,
    pub sub_categories: [u8; 128],
    pub vendor: [u16; 64],
    pub version: [u16; 64],
    pub sdk_version: [u16; 64],
}

impl Default for PClassInfoW {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[repr(C)]
pub struct IPluginFactoryVtbl {
    pub base: FUnknownVtbl,
    pub getFactoryInfo:
        unsafe extern "system" fn(this: *mut c_void, info: *mut PFactoryInfo) -> TResult,
    pub countClasses: unsafe extern "system" fn(this: *mut c_void) -> i32,
    pub getClassInfo: unsafe extern "system" fn(
        this: *mut c_void,
        index: i32,
        info: *mut PClassInfo,
    ) -> TResult,
    pub createInstance: unsafe extern "system" fn(
        this: *mut c_void,
        cid: *const TUID,
        iid: *const TUID,
        obj: *mut *mut c_void,
    ) -> TResult,
}

#[repr(C)]
pub struct IPluginFactory2Vtbl {
    pub base: IPluginFactoryVtbl,
    pub getClassInfo2: unsafe extern "system" fn(
        this: *mut c_void,
        index: i32,
        info: *mut PClassInfo2,
    ) -> TResult,
}

#[repr(C)]
pub struct IPluginFactory3Vtbl {
    pub base: IPluginFactory2Vtbl,
    pub getClassInfoUnicode: unsafe extern "system" fn(
        this: *mut c_void,
        index: i32,
        info: *mut PClassInfoW,
    ) -> TResult,
    pub setHostContext:
        unsafe extern "system" fn(this: *mut c_void, context: *mut c_void) -> TResult,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct BusInfo {
    pub media_type: i32,
    pub direction: i32,
    pub channel_count: i32,
    pub name: [u16; 128],
    pub bus_type: i32,
    pub flags: u32,
}

impl Default for BusInfo {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct RoutingInfo {
    pub media_type: i32,
    pub bus_index: i32,
    pub channel: i32,
}

#[repr(C)]
pub struct IComponentVtbl {
    pub base: FUnknownVtbl,
    pub initialize:
        unsafe extern "system" fn(this: *mut c_void, context: *mut c_void) -> TResult,
    pub terminate: unsafe extern "system" fn(this: *mut c_void) -> TResult,
    pub getControllerClassId:
        unsafe extern "system" fn(this: *mut c_void, class_id: *mut TUID) -> TResult,
    pub setIoMode: unsafe extern "system" fn(this: *mut c_void, mode: i32) -> TResult,
    pub getBusCount:
        unsafe extern "system" fn(this: *mut c_void, media_type: i32, dir: i32) -> i32,
    pub getBusInfo: unsafe extern "system" fn(
        this: *mut c_void,
        media_type: i32,
        dir: i32,
        index: i32,
        bus: *mut BusInfo,
    ) -> TResult,
    pub getRoutingInfo: unsafe extern "system" fn(
        this: *mut c_void,
        in_info: *mut RoutingInfo,
        out_info: *mut RoutingInfo,
    ) -> TResult,
    pub activateBus: unsafe extern "system" fn(
        this: *mut c_void,
        media_type: i32,
        dir: i32,
        index: i32,
        state: u8,
    ) -> TResult,
    pub setActive: unsafe extern "system" fn(this: *mut c_void, state: u8) -> TResult,
    pub setState: unsafe extern "system" fn(this: *mut c_void, state: *mut c_void) -> TResult,
    pub getState: unsafe extern "system" fn(this: *mut c_void, state: *mut c_void) -> TResult,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct ProcessSetup {
    pub process_mode: i32,
    pub symbolic_sample_size: i32,
    pub max_samples_per_block: i32,
    pub sample_rate: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct AudioBusBuffers {
    pub num_channels: i32,
    pub silence_flags: u64,
    pub channel_buffers_32: *mut *mut f32,
}

impl Default for AudioBusBuffers {
    fn default() -> Self {
        Self {
            num_channels: 0,
            silence_flags: 0,
            channel_buffers_32: std::ptr::null_mut(),
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Chord {
    pub key_note: u8,
    pub chord_note: u8,
    pub chord_mask: i16,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct FrameRate {
    pub frames_per_second: u32,
    pub flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct ProcessContext {
    pub state: u32,
    pub sample_rate: f64,
    pub project_time_samples: i64,
    pub system_time: i64,
    pub continuous_time_samples: i64,
    pub project_time_music: f64,
    pub bar_position_music: f64,
    pub cycle_start_music: f64,
    pub cycle_end_music: f64,
    pub tempo: f64,
    pub time_sig_numerator: i32,
    pub time_sig_denominator: i32,
    pub chord: Chord,
    pub smpte_offset_subframes: i32,
    pub frame_rate: FrameRate,
    pub samples_to_next_clock: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ProcessData {
    pub process_mode: i32,
    pub symbolic_sample_size: i32,
    pub num_samples: i32,
    pub num_inputs: i32,
    pub num_outputs: i32,
    pub inputs: *mut AudioBusBuffers,
    pub outputs: *mut AudioBusBuffers,
    pub input_parameter_changes: *mut c_void,
    pub output_parameter_changes: *mut c_void,
    pub input_events: *mut c_void,
    pub output_events: *mut c_void,
    pub process_context: *mut ProcessContext,
}

#[repr(C)]
pub struct IAudioProcessorVtbl {
    pub base: FUnknownVtbl,
    pub setBusArrangements: unsafe extern "system" fn(
        this: *mut c_void,
        inputs: *mut SpeakerArrangement,
        num_ins: i32,
        outputs: *mut SpeakerArrangement,
        num_outs: i32,
    ) -> TResult,
    pub getBusArrangement: unsafe extern "system" fn(
        this: *mut c_void,
        dir: i32,
        index: i32,
        arr: *mut SpeakerArrangement,
    ) -> TResult,
    pub canProcessSampleSize:
        unsafe extern "system" fn(this: *mut c_void, symbolic_sample_size: i32) -> TResult,
    pub getLatencySamples: unsafe extern "system" fn(this: *mut c_void) -> u32,
    pub setupProcessing:
        unsafe extern "system" fn(this: *mut c_void, setup: *mut ProcessSetup) -> TResult,
    pub setProcessing: unsafe extern "system" fn(this: *mut c_void, state: u8) -> TResult,
    pub process: unsafe extern "system" fn(this: *mut c_void, data: *mut ProcessData) -> TResult,
    pub getTailSamples: unsafe extern "system" fn(this: *mut c_void) -> u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct ParameterInfo {
    pub id: ParamID,
    pub title: [u16; 128],
    pub short_title: [u16; 128],
    pub units: [u16; 128],
    pub step_count: i32,
    pub default_normalized_value: f64,
    pub unit_id: UnitID,
    pub flags: i32,
}

impl Default for ParameterInfo {
    fn default() -> Self {
        unsafe { std::mem::zeroed() }
    }
}

pub const PARAM_FLAG_CAN_AUTOMATE: i32 = 1 << 0;
pub const PARAM_FLAG_IS_READ_ONLY: i32 = 1 << 1;
pub const PARAM_FLAG_IS_BYPASS: i32 = 1 << 16;

#[repr(C)]
pub struct IEditControllerVtbl {
    pub base: FUnknownVtbl,
    pub initialize:
        unsafe extern "system" fn(this: *mut c_void, context: *mut c_void) -> TResult,
    pub terminate: unsafe extern "system" fn(this: *mut c_void) -> TResult,
    pub setComponentState:
        unsafe extern "system" fn(this: *mut c_void, state: *mut c_void) -> TResult,
    pub setState: unsafe extern "system" fn(this: *mut c_void, state: *mut c_void) -> TResult,
    pub getState: unsafe extern "system" fn(this: *mut c_void, state: *mut c_void) -> TResult,
    pub getParameterCount: unsafe extern "system" fn(this: *mut c_void) -> i32,
    pub getParameterInfo: unsafe extern "system" fn(
        this: *mut c_void,
        param_index: i32,
        info: *mut ParameterInfo,
    ) -> TResult,
    pub getParamStringByValue: unsafe extern "system" fn(
        this: *mut c_void,
        id: ParamID,
        value_normalized: f64,
        string: *mut [u16; 128],
    ) -> TResult,
    pub getParamValueByString: unsafe extern "system" fn(
        this: *mut c_void,
        id: ParamID,
        string: *const u16,
        value_normalized: *mut f64,
    ) -> TResult,
    pub normalizedParamToPlain: unsafe extern "system" fn(
        this: *mut c_void,
        id: ParamID,
        value_normalized: f64,
    ) -> f64,
    pub plainParamToNormalized:
        unsafe extern "system" fn(this: *mut c_void, id: ParamID, plain_value: f64) -> f64,
    pub getParamNormalized: unsafe extern "system" fn(this: *mut c_void, id: ParamID) -> f64,
    pub setParamNormalized:
        unsafe extern "system" fn(this: *mut c_void, id: ParamID, value: f64) -> TResult,
    pub setComponentHandler:
        unsafe extern "system" fn(this: *mut c_void, handler: *mut c_void) -> TResult,
    pub createView:
        unsafe extern "system" fn(this: *mut c_void, name: *const i8) -> *mut c_void,
}

#[repr(C)]
pub struct IConnectionPointVtbl {
    pub base: FUnknownVtbl,
    pub connect: unsafe extern "system" fn(this: *mut c_void, other: *mut c_void) -> TResult,
    pub disconnect: unsafe extern "system" fn(this: *mut c_void, other: *mut c_void) -> TResult,
    pub notify: unsafe extern "system" fn(this: *mut c_void, message: *mut c_void) -> TResult,
}

/// Own the two QueryInterface references until both sides are disconnected.
/// Combined processor/controllers do not need this optional messaging link.
pub(super) struct ComponentConnection {
    component: *mut c_void,
    controller: *mut c_void,
}

impl ComponentConnection {
    /// Both arguments must be live VST3 interfaces on the plug-in's control thread.
    pub(super) unsafe fn connect(component: *mut c_void, controller: *mut c_void) -> Option<Self> {
        let component = com_query_interface(component, &IID_ICONNECTION_POINT)?;
        let Some(controller) = com_query_interface(controller, &IID_ICONNECTION_POINT) else {
            com_release(component);
            return None;
        };
        let processor_vt = &**(component as *const *const IConnectionPointVtbl);
        let editor_vt = &**(controller as *const *const IConnectionPointVtbl);
        if component != controller && (processor_vt.connect)(component, controller) == K_RESULT_OK {
            if (editor_vt.connect)(controller, component) == K_RESULT_OK {
                return Some(Self { component, controller });
            }
            (processor_vt.disconnect)(component, controller);
        }
        com_release(component);
        com_release(controller);
        None
    }
}

impl Drop for ComponentConnection {
    fn drop(&mut self) {
        unsafe {
            let processor_vt = &**(self.component as *const *const IConnectionPointVtbl);
            let editor_vt = &**(self.controller as *const *const IConnectionPointVtbl);
            (processor_vt.disconnect)(self.component, self.controller);
            (editor_vt.disconnect)(self.controller, self.component);
            com_release(self.component);
            com_release(self.controller);
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct ViewRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl ViewRect {
    pub fn width(&self) -> i32 {
        (self.right - self.left).max(1)
    }
    pub fn height(&self) -> i32 {
        (self.bottom - self.top).max(1)
    }
}

#[repr(C)]
pub struct IPlugViewVtbl {
    pub base: FUnknownVtbl,
    pub isPlatformTypeSupported:
        unsafe extern "system" fn(this: *mut c_void, platform_type: *const i8) -> TResult,
    pub attached: unsafe extern "system" fn(
        this: *mut c_void,
        parent: *mut c_void,
        platform_type: *const i8,
    ) -> TResult,
    pub removed: unsafe extern "system" fn(this: *mut c_void) -> TResult,
    pub onWheel: unsafe extern "system" fn(this: *mut c_void, distance: f32) -> TResult,
    pub onKeyDown: unsafe extern "system" fn(
        this: *mut c_void,
        key: u16,
        key_code: i16,
        modifiers: i16,
    ) -> TResult,
    pub onKeyUp: unsafe extern "system" fn(
        this: *mut c_void,
        key: u16,
        key_code: i16,
        modifiers: i16,
    ) -> TResult,
    pub getSize: unsafe extern "system" fn(this: *mut c_void, size: *mut ViewRect) -> TResult,
    pub onSize: unsafe extern "system" fn(this: *mut c_void, new_size: *mut ViewRect) -> TResult,
    pub onFocus: unsafe extern "system" fn(this: *mut c_void, state: u8) -> TResult,
    pub setFrame: unsafe extern "system" fn(this: *mut c_void, frame: *mut c_void) -> TResult,
    pub canResize: unsafe extern "system" fn(this: *mut c_void) -> TResult,
    pub checkSizeConstraint:
        unsafe extern "system" fn(this: *mut c_void, rect: *mut ViewRect) -> TResult,
}

// =========================================================================
// Host-implemented COM Objects (IHostApplication, IBStream, IComponentHandler,
// IParameterChanges / IParamValueQueue, IPlugFrame)
// =========================================================================

#[repr(C)]
pub struct IHostApplicationVtbl {
    pub base: FUnknownVtbl,
    pub getName: unsafe extern "system" fn(this: *mut c_void, name: *mut [u16; 128]) -> TResult,
    pub createInstance: unsafe extern "system" fn(
        this: *mut c_void,
        cid: *const TUID,
        iid: *const TUID,
        obj: *mut *mut c_void,
    ) -> TResult,
}

#[repr(C)]
pub struct HostApplicationObj {
    pub vtbl: *const IHostApplicationVtbl,
    pub ref_count: AtomicU32,
}

static HOST_APP_VTBL: IHostApplicationVtbl = IHostApplicationVtbl {
    base: FUnknownVtbl {
        queryInterface: host_app_qi,
        addRef: host_app_add_ref,
        release: host_app_release,
    },
    getName: host_app_get_name,
    createInstance: host_app_create_instance,
};

unsafe extern "system" fn host_app_qi(
    this: *mut c_void,
    iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let id = *iid;
    if id == IID_FUNKNOWN || id == IID_IHOST_APPLICATION {
        *obj = this;
        host_app_add_ref(this);
        return K_RESULT_OK;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}

unsafe extern "system" fn host_app_add_ref(this: *mut c_void) -> u32 {
    let me = &*(this as *mut HostApplicationObj);
    me.ref_count.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn host_app_release(this: *mut c_void) -> u32 {
    let me = &*(this as *mut HostApplicationObj);
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev <= 1 {
        drop(Box::from_raw(this as *mut HostApplicationObj));
        0
    } else {
        prev - 1
    }
}

unsafe extern "system" fn host_app_get_name(
    _this: *mut c_void,
    name: *mut [u16; 128],
) -> TResult {
    if name.is_null() {
        return K_INVALID_ARGUMENT;
    }
    write_utf16_str(&mut *name, "Monolith DAW");
    K_RESULT_OK
}

unsafe extern "system" fn host_app_create_instance(
    _this: *mut c_void,
    _cid: *const TUID,
    _iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if !obj.is_null() {
        *obj = std::ptr::null_mut();
    }
    K_NOT_IMPLEMENTED
}

impl HostApplicationObj {
    pub fn new_raw() -> *mut c_void {
        Box::into_raw(Box::new(Self {
            vtbl: &HOST_APP_VTBL,
            ref_count: AtomicU32::new(1),
        })) as *mut c_void
    }
}

// --- MemoryStream implementing IBStream ---

#[repr(C)]
pub struct IBStreamVtbl {
    pub base: FUnknownVtbl,
    pub read: unsafe extern "system" fn(
        this: *mut c_void,
        buffer: *mut c_void,
        num_bytes: i32,
        num_bytes_read: *mut i32,
    ) -> TResult,
    pub write: unsafe extern "system" fn(
        this: *mut c_void,
        buffer: *mut c_void,
        num_bytes: i32,
        num_bytes_written: *mut i32,
    ) -> TResult,
    pub seek: unsafe extern "system" fn(
        this: *mut c_void,
        pos: i64,
        mode: i32,
        result: *mut i64,
    ) -> TResult,
    pub tell: unsafe extern "system" fn(this: *mut c_void, pos: *mut i64) -> TResult,
}

#[repr(C)]
pub struct MemoryStreamObj {
    pub vtbl: *const IBStreamVtbl,
    pub ref_count: AtomicU32,
    pub data: Vec<u8>,
    pub cursor: usize,
}

static MEMORY_STREAM_VTBL: IBStreamVtbl = IBStreamVtbl {
    base: FUnknownVtbl {
        queryInterface: mem_stream_qi,
        addRef: mem_stream_add_ref,
        release: mem_stream_release,
    },
    read: mem_stream_read,
    write: mem_stream_write,
    seek: mem_stream_seek,
    tell: mem_stream_tell,
};

unsafe extern "system" fn mem_stream_qi(
    this: *mut c_void,
    iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let id = *iid;
    if id == IID_FUNKNOWN || id == IID_IBSTREAM {
        *obj = this;
        mem_stream_add_ref(this);
        return K_RESULT_OK;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}

unsafe extern "system" fn mem_stream_add_ref(this: *mut c_void) -> u32 {
    let me = &*(this as *mut MemoryStreamObj);
    me.ref_count.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn mem_stream_release(this: *mut c_void) -> u32 {
    let me = &*(this as *mut MemoryStreamObj);
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev <= 1 {
        drop(Box::from_raw(this as *mut MemoryStreamObj));
        0
    } else {
        prev - 1
    }
}

unsafe extern "system" fn mem_stream_read(
    this: *mut c_void,
    buffer: *mut c_void,
    num_bytes: i32,
    num_bytes_read: *mut i32,
) -> TResult {
    let me = &mut *(this as *mut MemoryStreamObj);
    if num_bytes < 0 || buffer.is_null() {
        if !num_bytes_read.is_null() {
            *num_bytes_read = 0;
        }
        return K_INVALID_ARGUMENT;
    }
    let avail = me.data.len().saturating_sub(me.cursor);
    let to_read = (num_bytes as usize).min(avail);
    if to_read > 0 {
        std::ptr::copy_nonoverlapping(
            me.data.as_ptr().add(me.cursor),
            buffer as *mut u8,
            to_read,
        );
        me.cursor += to_read;
    }
    if !num_bytes_read.is_null() {
        *num_bytes_read = to_read as i32;
    }
    K_RESULT_OK
}

unsafe extern "system" fn mem_stream_write(
    this: *mut c_void,
    buffer: *mut c_void,
    num_bytes: i32,
    num_bytes_written: *mut i32,
) -> TResult {
    let me = &mut *(this as *mut MemoryStreamObj);
    if num_bytes < 0 || buffer.is_null() {
        if !num_bytes_written.is_null() {
            *num_bytes_written = 0;
        }
        return K_INVALID_ARGUMENT;
    }
    let n = num_bytes as usize;
    let end = me.cursor + n;
    if me.data.len() < end {
        me.data.resize(end, 0);
    }
    if n > 0 {
        std::ptr::copy_nonoverlapping(
            buffer as *const u8,
            me.data.as_mut_ptr().add(me.cursor),
            n,
        );
        me.cursor = end;
    }
    if !num_bytes_written.is_null() {
        *num_bytes_written = n as i32;
    }
    K_RESULT_OK
}

unsafe extern "system" fn mem_stream_seek(
    this: *mut c_void,
    pos: i64,
    mode: i32,
    result: *mut i64,
) -> TResult {
    let me = &mut *(this as *mut MemoryStreamObj);
    let base: i64 = match mode {
        0 => 0,                 // kIBSeekSet
        1 => me.cursor as i64,  // kIBSeekCur
        2 => me.data.len() as i64, // kIBSeekEnd
        _ => return K_INVALID_ARGUMENT,
    };
    let next = (base + pos).max(0) as usize;
    me.cursor = next.min(me.data.len());
    if !result.is_null() {
        *result = me.cursor as i64;
    }
    K_RESULT_OK
}

unsafe extern "system" fn mem_stream_tell(this: *mut c_void, pos: *mut i64) -> TResult {
    let me = &*(this as *mut MemoryStreamObj);
    if !pos.is_null() {
        *pos = me.cursor as i64;
    }
    K_RESULT_OK
}

impl MemoryStreamObj {
    pub fn new_raw(initial: Vec<u8>) -> *mut MemoryStreamObj {
        Box::into_raw(Box::new(Self {
            vtbl: &MEMORY_STREAM_VTBL,
            ref_count: AtomicU32::new(1),
            data: initial,
            cursor: 0,
        }))
    }
}

// --- IComponentHandler for receiving knob/edit gestures from plugin GUI ---

#[repr(C)]
pub struct IComponentHandlerVtbl {
    pub base: FUnknownVtbl,
    pub beginEdit: unsafe extern "system" fn(this: *mut c_void, id: ParamID) -> TResult,
    pub performEdit: unsafe extern "system" fn(
        this: *mut c_void,
        id: ParamID,
        value_normalized: f64,
    ) -> TResult,
    pub endEdit: unsafe extern "system" fn(this: *mut c_void, id: ParamID) -> TResult,
    pub restartComponent: unsafe extern "system" fn(this: *mut c_void, flags: i32) -> TResult,
}

#[repr(C)]
pub struct ComponentHandlerObj {
    pub vtbl: *const IComponentHandlerVtbl,
    pub ref_count: AtomicU32,
    pub pending_edits: Arc<Mutex<Vec<(ParamID, f64)>>>,
    pub restart_flags: Arc<AtomicI32>,
}

static COMP_HANDLER_VTBL: IComponentHandlerVtbl = IComponentHandlerVtbl {
    base: FUnknownVtbl {
        queryInterface: comp_handler_qi,
        addRef: comp_handler_add_ref,
        release: comp_handler_release,
    },
    beginEdit: comp_handler_begin_edit,
    performEdit: comp_handler_perform_edit,
    endEdit: comp_handler_end_edit,
    restartComponent: comp_handler_restart,
};

unsafe extern "system" fn comp_handler_qi(
    this: *mut c_void,
    iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let id = *iid;
    if id == IID_FUNKNOWN || id == IID_ICOMPONENT_HANDLER {
        *obj = this;
        comp_handler_add_ref(this);
        return K_RESULT_OK;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}

unsafe extern "system" fn comp_handler_add_ref(this: *mut c_void) -> u32 {
    let me = &*(this as *mut ComponentHandlerObj);
    me.ref_count.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn comp_handler_release(this: *mut c_void) -> u32 {
    let me = &*(this as *mut ComponentHandlerObj);
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev <= 1 {
        drop(Box::from_raw(this as *mut ComponentHandlerObj));
        0
    } else {
        prev - 1
    }
}

unsafe extern "system" fn comp_handler_begin_edit(_this: *mut c_void, _id: ParamID) -> TResult {
    K_RESULT_OK
}

unsafe extern "system" fn comp_handler_perform_edit(
    this: *mut c_void,
    id: ParamID,
    value_normalized: f64,
) -> TResult {
    if !value_normalized.is_finite() {
        return K_INVALID_ARGUMENT;
    }
    let me = &*(this as *mut ComponentHandlerObj);
    // performEdit is a VST3 UI-thread callback. Never acknowledge a dropped edit
    // when the processor is draining the previous block, especially on mouse-up.
    // The audio-thread consumer still only tries the lock, never waits for it.
    let Ok(mut q) = me.pending_edits.lock() else {
        return K_RESULT_FALSE;
    };
    let value = value_normalized.clamp(0.0, 1.0);
    if let Some(existing) = q.iter_mut().find(|(pid, _)| *pid == id) {
        existing.1 = value;
    } else {
        q.push((id, value));
    }
    K_RESULT_OK
}

unsafe extern "system" fn comp_handler_end_edit(_this: *mut c_void, _id: ParamID) -> TResult {
    K_RESULT_OK
}

unsafe extern "system" fn comp_handler_restart(this: *mut c_void, flags: i32) -> TResult {
    let me = &*(this as *mut ComponentHandlerObj);
    me.restart_flags.fetch_or(flags, Ordering::Relaxed);
    K_RESULT_OK
}

impl ComponentHandlerObj {
    pub fn new_raw(
        pending_edits: Arc<Mutex<Vec<(ParamID, f64)>>>,
        restart_flags: Arc<AtomicI32>,
    ) -> *mut c_void {
        Box::into_raw(Box::new(Self {
            vtbl: &COMP_HANDLER_VTBL,
            ref_count: AtomicU32::new(1),
            pending_edits,
            restart_flags,
        })) as *mut c_void
    }
}

// --- IParameterChanges + IParamValueQueue (zero-alloc reuse per audio block) ---

#[repr(C)]
pub struct IParamValueQueueVtbl {
    pub base: FUnknownVtbl,
    pub getParameterId: unsafe extern "system" fn(this: *mut c_void) -> ParamID,
    pub getPointCount: unsafe extern "system" fn(this: *mut c_void) -> i32,
    pub getPoint: unsafe extern "system" fn(
        this: *mut c_void,
        index: i32,
        sample_offset: *mut i32,
        value: *mut f64,
    ) -> TResult,
    pub addPoint: unsafe extern "system" fn(
        this: *mut c_void,
        sample_offset: i32,
        value: f64,
        index: *mut i32,
    ) -> TResult,
}

#[repr(C)]
pub struct ParamValueQueueObj {
    pub vtbl: *const IParamValueQueueVtbl,
    pub ref_count: AtomicU32,
    pub id: ParamID,
    pub value: f64,
    pub has_point: bool,
}

static PARAM_QUEUE_VTBL: IParamValueQueueVtbl = IParamValueQueueVtbl {
    base: FUnknownVtbl {
        queryInterface: param_q_qi,
        addRef: param_q_add_ref,
        release: param_q_release,
    },
    getParameterId: param_q_get_id,
    getPointCount: param_q_count,
    getPoint: param_q_get_point,
    addPoint: param_q_add_point,
};

unsafe extern "system" fn param_q_qi(
    this: *mut c_void,
    iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let id = *iid;
    if id == IID_FUNKNOWN || id == IID_IPARAM_VALUE_QUEUE {
        *obj = this;
        param_q_add_ref(this);
        return K_RESULT_OK;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}

unsafe extern "system" fn param_q_add_ref(this: *mut c_void) -> u32 {
    let me = &*(this as *mut ParamValueQueueObj);
    me.ref_count.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn param_q_release(this: *mut c_void) -> u32 {
    let me = &*(this as *mut ParamValueQueueObj);
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    prev.saturating_sub(1)
}

unsafe extern "system" fn param_q_get_id(this: *mut c_void) -> ParamID {
    (*(this as *const ParamValueQueueObj)).id
}

unsafe extern "system" fn param_q_count(this: *mut c_void) -> i32 {
    if (*(this as *const ParamValueQueueObj)).has_point {
        1
    } else {
        0
    }
}

unsafe extern "system" fn param_q_get_point(
    this: *mut c_void,
    index: i32,
    sample_offset: *mut i32,
    value: *mut f64,
) -> TResult {
    let me = &*(this as *const ParamValueQueueObj);
    if index != 0 || !me.has_point {
        return K_INVALID_ARGUMENT;
    }
    if !sample_offset.is_null() {
        *sample_offset = 0;
    }
    if !value.is_null() {
        *value = me.value;
    }
    K_RESULT_OK
}

unsafe extern "system" fn param_q_add_point(
    this: *mut c_void,
    _sample_offset: i32,
    value: f64,
    index: *mut i32,
) -> TResult {
    let me = &mut *(this as *mut ParamValueQueueObj);
    me.value = value;
    me.has_point = true;
    if !index.is_null() {
        *index = 0;
    }
    K_RESULT_OK
}

#[repr(C)]
pub struct IParameterChangesVtbl {
    pub base: FUnknownVtbl,
    pub getParameterCount: unsafe extern "system" fn(this: *mut c_void) -> i32,
    pub getParameterData:
        unsafe extern "system" fn(this: *mut c_void, index: i32) -> *mut c_void,
    pub addParameterData: unsafe extern "system" fn(
        this: *mut c_void,
        id: *const ParamID,
        index: *mut i32,
    ) -> *mut c_void,
}

#[repr(C)]
pub struct ParameterChangesObj {
    pub vtbl: *const IParameterChangesVtbl,
    pub ref_count: AtomicU32,
    pub queues: Vec<Box<ParamValueQueueObj>>,
    pub active_len: usize,
}

static PARAM_CHANGES_VTBL: IParameterChangesVtbl = IParameterChangesVtbl {
    base: FUnknownVtbl {
        queryInterface: param_changes_qi,
        addRef: param_changes_add_ref,
        release: param_changes_release,
    },
    getParameterCount: param_changes_count,
    getParameterData: param_changes_get,
    addParameterData: param_changes_add,
};

unsafe extern "system" fn param_changes_qi(
    this: *mut c_void,
    iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let id = *iid;
    if id == IID_FUNKNOWN || id == IID_IPARAMETER_CHANGES {
        *obj = this;
        param_changes_add_ref(this);
        return K_RESULT_OK;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}

unsafe extern "system" fn param_changes_add_ref(this: *mut c_void) -> u32 {
    let me = &*(this as *mut ParameterChangesObj);
    me.ref_count.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn param_changes_release(this: *mut c_void) -> u32 {
    let me = &*(this as *mut ParameterChangesObj);
    me.ref_count.fetch_sub(1, Ordering::AcqRel).saturating_sub(1)
}

unsafe extern "system" fn param_changes_count(this: *mut c_void) -> i32 {
    (*(this as *const ParameterChangesObj)).active_len as i32
}

unsafe extern "system" fn param_changes_get(this: *mut c_void, index: i32) -> *mut c_void {
    let me = &mut *(this as *mut ParameterChangesObj);
    if index < 0 || (index as usize) >= me.active_len {
        return std::ptr::null_mut();
    }
    &mut *me.queues[index as usize] as *mut ParamValueQueueObj as *mut c_void
}

unsafe extern "system" fn param_changes_add(
    this: *mut c_void,
    id: *const ParamID,
    index: *mut i32,
) -> *mut c_void {
    if id.is_null() {
        return std::ptr::null_mut();
    }
    let me = &mut *(this as *mut ParameterChangesObj);
    let pid = *id;
    let idx = me.active_len;
    if idx >= me.queues.len() {
        me.queues.push(Box::new(ParamValueQueueObj {
            vtbl: &PARAM_QUEUE_VTBL,
            ref_count: AtomicU32::new(1),
            id: pid,
            value: 0.0,
            has_point: false,
        }));
    } else {
        me.queues[idx].id = pid;
        me.queues[idx].has_point = false;
    }
    me.active_len += 1;
    if !index.is_null() {
        *index = idx as i32;
    }
    &mut *me.queues[idx] as *mut ParamValueQueueObj as *mut c_void
}

impl ParameterChangesObj {
    pub fn new_boxed() -> Box<Self> {
        let mut queues = Vec::with_capacity(64);
        for _ in 0..64 {
            queues.push(Box::new(ParamValueQueueObj {
                vtbl: &PARAM_QUEUE_VTBL,
                ref_count: AtomicU32::new(1),
                id: 0,
                value: 0.0,
                has_point: false,
            }));
        }
        Box::new(Self {
            vtbl: &PARAM_CHANGES_VTBL,
            ref_count: AtomicU32::new(1),
            queues,
            active_len: 0,
        })
    }

    pub(super) fn drain_pending(&mut self, pending: &Mutex<Vec<(ParamID, f64)>>) {
        if let Ok(mut edits) = pending.try_lock() {
            self.set_updates(&edits);
            edits.clear();
        } else {
            self.active_len = 0;
        }
    }

    pub fn set_updates(&mut self, updates: &[(ParamID, f64)]) {
        self.active_len = 0;
        for &(pid, val) in updates {
            let idx = self.active_len;
            if idx >= self.queues.len() {
                self.queues.push(Box::new(ParamValueQueueObj {
                    vtbl: &PARAM_QUEUE_VTBL,
                    ref_count: AtomicU32::new(1),
                    id: pid,
                    value: val,
                    has_point: true,
                }));
            } else {
                self.queues[idx].id = pid;
                self.queues[idx].value = val;
                self.queues[idx].has_point = true;
            }
            self.active_len += 1;
        }
    }
}

// --- IPlugFrame for plugin-requested HWND resize ---

#[repr(C)]
pub struct IPlugFrameVtbl {
    pub base: FUnknownVtbl,
    pub resizeView: unsafe extern "system" fn(
        this: *mut c_void,
        view: *mut c_void,
        new_size: *mut ViewRect,
    ) -> TResult,
}

#[repr(C)]
pub struct PlugFrameObj {
    pub vtbl: *const IPlugFrameVtbl,
    pub ref_count: AtomicU32,
    pub hwnd_raw: isize,
}

static PLUG_FRAME_VTBL: IPlugFrameVtbl = IPlugFrameVtbl {
    base: FUnknownVtbl {
        queryInterface: plug_frame_qi,
        addRef: plug_frame_add_ref,
        release: plug_frame_release,
    },
    resizeView: plug_frame_resize_view,
};

unsafe extern "system" fn plug_frame_qi(
    this: *mut c_void,
    iid: *const TUID,
    obj: *mut *mut c_void,
) -> TResult {
    if obj.is_null() || iid.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let id = *iid;
    if id == IID_FUNKNOWN || id == IID_IPLUG_FRAME {
        *obj = this;
        plug_frame_add_ref(this);
        return K_RESULT_OK;
    }
    *obj = std::ptr::null_mut();
    K_NO_INTERFACE
}

unsafe extern "system" fn plug_frame_add_ref(this: *mut c_void) -> u32 {
    let me = &*(this as *mut PlugFrameObj);
    me.ref_count.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn plug_frame_release(this: *mut c_void) -> u32 {
    let me = &*(this as *mut PlugFrameObj);
    let prev = me.ref_count.fetch_sub(1, Ordering::AcqRel);
    if prev <= 1 {
        drop(Box::from_raw(this as *mut PlugFrameObj));
        0
    } else {
        prev - 1
    }
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn plug_frame_resize_view(
    this: *mut c_void,
    _view: *mut c_void,
    new_size: *mut ViewRect,
) -> TResult {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AdjustWindowRectEx, GetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, GWL_STYLE, SWP_NOMOVE,
        SWP_NOZORDER,
    };
    if new_size.is_null() {
        return K_INVALID_ARGUMENT;
    }
    let me = &*(this as *mut PlugFrameObj);
    let hwnd = me.hwnd_raw as *mut c_void;
    if hwnd.is_null() {
        return K_RESULT_FALSE;
    }
    let vr = *new_size;
    let mut rc = RECT {
        left: 0,
        top: 0,
        right: vr.width(),
        bottom: vr.height(),
    };
    let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
    let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
    let _ = AdjustWindowRectEx(&mut rc, style, 0, ex_style);
    let _ = SetWindowPos(
        hwnd,
        std::ptr::null_mut(),
        0,
        0,
        rc.right - rc.left,
        rc.bottom - rc.top,
        SWP_NOMOVE | SWP_NOZORDER,
    );
    K_RESULT_OK
}

#[cfg(not(target_os = "windows"))]
unsafe extern "system" fn plug_frame_resize_view(
    _this: *mut c_void,
    _view: *mut c_void,
    _new_size: *mut ViewRect,
) -> TResult {
    K_NOT_IMPLEMENTED
}

impl PlugFrameObj {
    pub fn new_raw(hwnd_raw: isize) -> *mut c_void {
        Box::into_raw(Box::new(Self {
            vtbl: &PLUG_FRAME_VTBL,
            ref_count: AtomicU32::new(1),
            hwnd_raw,
        })) as *mut c_void
    }
}

#[cfg(test)]
mod tests;
