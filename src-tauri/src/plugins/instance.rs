//! Real-time & offline native VST3 / CLAP plugin host, parameter automation sync,
//! binary preset state serialization, and Win32 native GUI window manager.

use super::clap_ffi::{
    cptr_to_string, make_clap_host, ClapAudioBuffer, ClapEventHeader, ClapEventParamValue,
    ClapEventTransport, ClapHost, ClapIStream, ClapInputEvents, ClapOStream, ClapOutputEvents,
    ClapParamInfo, ClapPlugin, ClapPluginEntry, ClapPluginFactory, ClapPluginGui,
    ClapPluginParams, ClapPluginState, ClapProcess, ClapWindow, ClapWindowHandle,
    CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_VALUE, CLAP_EVENT_TRANSPORT,
    CLAP_PARAM_IS_READONLY, CLAP_PARAM_IS_STEPPED, CLAP_PARAM_REQUIRES_PROCESS,
    CLAP_PROCESS_CONTINUE, CLAP_PROCESS_CONTINUE_IF_NOT_QUIET, CLAP_PROCESS_SLEEP,
    CLAP_PROCESS_TAIL, CLAP_TRANSPORT_HAS_TEMPO,
};
use super::host::{
    dll_with_exit, dll_with_init, probe_module_direct, PluginFormat,
};
#[cfg(target_os = "windows")]
use super::host::{win_free_library, win_get_proc, win_load_library_isolated};
use super::vst3_ffi::{
    com_add_ref, com_query_interface, com_release, hex_to_uid, utf16_buf_to_string,
    AudioBusBuffers, BusInfo, ComponentConnection, ComponentHandlerObj, HostApplicationObj,
    IAudioProcessorVtbl, IComponentVtbl, IEditControllerVtbl, IPlugViewVtbl,
    IPluginFactory3Vtbl, IPluginFactoryVtbl, MemoryStreamObj, ParamID, ParameterChangesObj,
    ParameterInfo, PlugFrameObj, ProcessContext, ProcessData, ProcessSetup, ViewRect, DIR_INPUT,
    DIR_OUTPUT, IID_IAUDIO_PROCESSOR, IID_ICOMPONENT,
    IID_IEDIT_CONTROLLER, IID_IPLUGIN_FACTORY3, K_RESULT_OK, MEDIA_AUDIO, MEDIA_EVENT,
    PARAM_FLAG_IS_READ_ONLY, PROCESS_OFFLINE, PROCESS_REALTIME, SAMPLE_32, SPEAKER_MONO,
    SPEAKER_STEREO,
};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::{c_char, c_void, CString};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

const MAX_BLOCK_FRAMES: usize = 4096;
const DISPLAY_PARAMETER_LIMIT: u32 = 512;
// Keep the generic editor's small list, but never serialize a silently
// truncated preset. Bound verified reads from untrusted plug-in callbacks.
const CHECKED_PARAMETER_LIMIT: u32 = 16_384;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ExternalParamInfo {
    pub id: u32,
    pub title: String,
    pub units: String,
    pub value_normalized: f64,
    pub default_normalized: f64,
    pub display: String,
    pub step_count: i32,
    pub read_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ExternalPluginSpec {
    pub uid: String,
    pub path: String,
    pub format: PluginFormat,
    pub name: String,
    #[serde(default)]
    pub state_chunk_b64: String,
    #[serde(default)]
    pub param_overrides: HashMap<u32, f64>,
}

impl ExternalPluginSpec {
    pub fn same_plugin(&self, other: &Self) -> bool {
        self.uid == other.uid && self.path == other.path && self.format == other.format
    }
}

// =========================================================================
// Shared DLL Module Pool (keeps WaveShell / VST3 / CLAP factory loaded cleanly)
// =========================================================================

struct RawPtrSend(*mut c_void);
unsafe impl Send for RawPtrSend {}
unsafe impl Sync for RawPtrSend {}

#[cfg(target_os = "windows")]
struct LoadedModule {
    dll_key: String,
    format: PluginFormat,
    hmod: *mut c_void,
    exit_vst3: Option<unsafe extern "C" fn() -> bool>,
    deinit_clap: Option<unsafe extern "C" fn()>,
    vst3_factory: *mut c_void,
    vst3_host_app: *mut c_void,
    clap_factory: *const ClapPluginFactory,
}

#[cfg(target_os = "windows")]
unsafe impl Send for LoadedModule {}
#[cfg(target_os = "windows")]
unsafe impl Sync for LoadedModule {}

#[cfg(target_os = "windows")]
impl Drop for LoadedModule {
    fn drop(&mut self) {
        unsafe {
            match self.format {
                PluginFormat::Vst3 => {
                    if !self.vst3_factory.is_null() {
                        com_release(self.vst3_factory);
                    }
                    if !self.vst3_host_app.is_null() {
                        com_release(self.vst3_host_app);
                    }
                    dll_with_exit(&self.dll_key, |last| {
                        if last {
                            if let Some(exit) = self.exit_vst3 {
                                let _ = exit();
                            }
                        }
                        win_free_library(self.hmod);
                    });
                }
                PluginFormat::Clap => {
                    dll_with_exit(&self.dll_key, |last| {
                        if last {
                            if let Some(deinit) = self.deinit_clap {
                                deinit();
                            }
                        }
                        win_free_library(self.hmod);
                    });
                }
            }
        }
    }
}

#[cfg(target_os = "windows")]
static MODULE_POOL: OnceLock<Mutex<HashMap<String, Weak<LoadedModule>>>> = OnceLock::new();

#[cfg(target_os = "windows")]
fn acquire_module(path: &Path, format: &PluginFormat) -> Result<Arc<LoadedModule>, String> {
    let pool = MODULE_POOL.get_or_init(|| Mutex::new(HashMap::new()));
    let mut pool_guard = pool.lock().unwrap();
    let key = match format {
        PluginFormat::Vst3 => format!("vst3::{}", path.to_string_lossy().to_ascii_lowercase()),
        PluginFormat::Clap => format!("clap::{}", path.to_string_lossy().to_ascii_lowercase()),
    };
    if let Some(weak) = pool_guard.get(&key) {
        if let Some(strong) = weak.upgrade() {
            return Ok(strong);
        }
    }

    let hmod = win_load_library_isolated(path)?;
    let module = unsafe {
        match format {
            PluginFormat::Vst3 => {
                let init_fn = win_get_proc(hmod, c"InitDll")
                    .map(|p| std::mem::transmute::<*const c_void, unsafe extern "C" fn() -> bool>(p));
                let exit_fn = win_get_proc(hmod, c"ExitDll")
                    .map(|p| std::mem::transmute::<*const c_void, unsafe extern "C" fn() -> bool>(p));
                let factory_fn = win_get_proc(hmod, c"GetPluginFactory").map(|p| {
                    std::mem::transmute::<*const c_void, unsafe extern "system" fn() -> *mut c_void>(
                        p,
                    )
                });
                let Some(get_factory) = factory_fn else {
                    win_free_library(hmod);
                    return Err(format!("'{}' missing GetPluginFactory", path.display()));
                };
                let factory = match dll_with_init(&key, |first| {
                    if first {
                        if let Some(init) = init_fn {
                            if !init() { return Err(format!("{} rejected VST3 initialization", path.display())); }
                        }
                    }
                    let fac = get_factory();
                    if fac.is_null() {
                        if first {
                            if let Some(exit) = exit_fn {
                                let _ = exit();
                            }
                        }
                        return Err(format!(
                            "GetPluginFactory returned null for '{}'",
                            path.display()
                        ));
                    }
                    Ok(fac)
                }) {
                    Ok(f) => f,
                    Err(e) => {
                        win_free_library(hmod);
                        return Err(e);
                    }
                };
                let host_app = HostApplicationObj::new_raw();
                if let Some(f3) = com_query_interface(factory, &IID_IPLUGIN_FACTORY3) {
                    let v3 = &*(*(f3 as *mut *const IPluginFactory3Vtbl));
                    let _ = (v3.setHostContext)(f3, host_app);
                    com_release(f3);
                }
                Arc::new(LoadedModule {
                    dll_key: key.clone(),
                    format: PluginFormat::Vst3,
                    hmod,
                    exit_vst3: exit_fn,
                    deinit_clap: None,
                    vst3_factory: factory,
                    vst3_host_app: host_app,
                    clap_factory: std::ptr::null(),
                })
            }
            PluginFormat::Clap => {
                let entry_ptr = win_get_proc(hmod, c"clap_entry")
                    .ok_or_else(|| format!("'{}' missing clap_entry", path.display()))?;
                let entry = &*(entry_ptr as *const ClapPluginEntry);
                let c_path = CString::new(path.to_string_lossy().as_bytes()).unwrap_or_default();
                let fac_ptr = match dll_with_init(&key, |first| {
                    if first {
                        if let Some(init) = entry.init {
                            if !init(c_path.as_ptr()) {
                                return Err(format!(
                                    "clap_entry.init failed for '{}'",
                                    path.display()
                                ));
                            }
                        }
                    }
                    let fp = entry
                        .get_factory
                        .map(|f| f(c"clap.plugin-factory".as_ptr()))
                        .unwrap_or(std::ptr::null());
                    if fp.is_null() {
                        if first {
                            if let Some(deinit) = entry.deinit {
                                deinit();
                            }
                        }
                        return Err(format!("Missing clap.plugin-factory in '{}'", path.display()));
                    }
                    Ok(fp)
                }) {
                    Ok(fp) => fp,
                    Err(e) => {
                        win_free_library(hmod);
                        return Err(e);
                    }
                };
                Arc::new(LoadedModule {
                    dll_key: key.clone(),
                    format: PluginFormat::Clap,
                    hmod,
                    exit_vst3: None,
                    deinit_clap: entry.deinit,
                    vst3_factory: std::ptr::null_mut(),
                    vst3_host_app: std::ptr::null_mut(),
                    clap_factory: fac_ptr as *const ClapPluginFactory,
                })
            }
        }
    };

    pool_guard.insert(key, Arc::downgrade(&module));
    Ok(module)
}

fn decode_valid_state_chunk(b64: &str) -> Option<Vec<u8>> {
    decode_preset(b64).ok().flatten()
}

fn decode_preset(b64: &str) -> Result<Option<Vec<u8>>, base64::DecodeError> {
    let trimmed = b64.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let bytes = B64.decode(trimmed)?;
    // Ignore legacy placeholder tags saved by pre-2.7 versions.
    Ok((!bytes.starts_with(b"MONOLITH_STATE::")).then_some(bytes))
}

/// Live sessions may still open a damaged project for repair. An offline
/// instance must not silently substitute factory defaults in the mix.
fn restore_initial_preset(
    spec: &ExternalPluginSpec,
    offline: bool,
    apply: impl FnOnce(&[u8]) -> bool,
) -> Result<bool, String> {
    let bytes = match decode_preset(&spec.state_chunk_b64) {
        Ok(Some(bytes)) => bytes,
        Err(_) if offline => return Err("The saved plug-in preset is invalid.".into()),
        _ => return Ok(false),
    };
    if !apply(&bytes) && offline {
        return Err("The plug-in rejected its saved preset.".into());
    }
    Ok(true)
}

// =========================================================================
// Hosted Instance (VST3 & CLAP)
// =========================================================================

// VST3 orders the channels of a bus by ascending speaker bit.
fn speaker_mix(layout: u64, input: bool) -> Vec<(f32, f32)> {
    if layout.count_ones() == 1 {
        return vec![if input { (0.5, 0.5) } else { (1.0, 1.0) }];
    }
    let side = std::f32::consts::FRAC_1_SQRT_2;
    (0..64).filter(|bit| layout & (1u64 << bit) != 0).map(|bit| match bit {
        0 => (1.0, 0.0),
        1 => (0.0, 1.0),
        // Send stereo to front speakers. Leave additional input channels silent.
        _ if input => (0.0, 0.0),
        3 | 18 => (0.0, 0.0), // LFE
        4 | 6 | 9 | 12 | 15 => (side, 0.0),
        5 | 7 | 10 | 14 | 17 => (0.0, side),
        _ => (side, side),
    }).collect()
}

#[cfg(target_os = "windows")]
struct Vst3Runtime {
    _module: Arc<LoadedModule>,
    component: *mut c_void,
    processor: *mut c_void,
    controller: *mut c_void,
    controller_is_component: bool,
    connection: Option<ComponentConnection>,
    handler: *mut c_void,
    sample_size: i32,
    input_mix: Vec<(f32, f32)>,
    output_mix: Vec<(f32, f32)>,
    inputs64: Vec<Vec<f64>>,
    outputs64: Vec<Vec<f64>>,
    in_channels: usize,
    out_channels: usize,
    num_in_buses: usize,
    num_out_buses: usize,
    sample_rate: f64,
    offline: bool,
    param_changes: Box<ParameterChangesObj>,
    in_scratch: Vec<Vec<f32>>,
    out_scratch: Vec<Vec<f32>>,
    pending_edits: Arc<Mutex<Vec<(ParamID, f64)>>>,
    _restart_flags: Arc<AtomicI32>,
}

#[cfg(target_os = "windows")]
unsafe impl Send for Vst3Runtime {}
#[cfg(target_os = "windows")]
unsafe impl Sync for Vst3Runtime {}

#[cfg(target_os = "windows")]
impl Drop for Vst3Runtime {
    fn drop(&mut self) {
        unsafe {
            let p_vtbl = &*(*(self.processor as *mut *const IAudioProcessorVtbl));
            let _ = (p_vtbl.setProcessing)(self.processor, 0);
            let c_vtbl = &*(*(self.component as *mut *const IComponentVtbl));
            let _ = (c_vtbl.setActive)(self.component, 0);

            // Disconnect before either endpoint is terminated or its DLL unloaded.
            drop(self.connection.take());

            if !self.controller_is_component && !self.controller.is_null() {
                let e_vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
                let _ = (e_vtbl.setComponentHandler)(self.controller, std::ptr::null_mut());
                let _ = (e_vtbl.terminate)(self.controller);
                com_release(self.controller);
            } else if !self.controller.is_null() {
                let e_vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
                let _ = (e_vtbl.setComponentHandler)(self.controller, std::ptr::null_mut());
                com_release(self.controller);
            }

            com_release(self.processor);
            let _ = (c_vtbl.terminate)(self.component);
            com_release(self.component);
            com_release(self.handler);
        }
    }
}

#[cfg(target_os = "windows")]
impl Vst3Runtime {
    fn create(spec: &ExternalPluginSpec, sample_rate: f64, offline: bool) -> Result<Self, String> {
        let path = Path::new(&spec.path);
        let module = acquire_module(path, &PluginFormat::Vst3)?;

        let cid = if let Some(u) = hex_to_uid(&spec.uid) {
            u
        } else {
            let probed = probe_module_direct(path)?;
            let matched = probed
                .iter()
                .find(|p| p.name.eq_ignore_ascii_case(&spec.name))
                .or_else(|| probed.first())
                .ok_or_else(|| format!("No VST3 Audio Module Class inside '{}'", spec.path))?;
            hex_to_uid(&matched.uid)
                .ok_or_else(|| "Invalid probed VST3 UID".to_string())?
        };

        unsafe {
            let _ = windows_sys::Win32::System::Com::CoInitializeEx(
                std::ptr::null(),
                windows_sys::Win32::System::Com::COINIT_APARTMENTTHREADED as u32,
            );
            let f_vtbl = &*(*(module.vst3_factory as *mut *const IPluginFactoryVtbl));
            let mut comp_ptr: *mut c_void = std::ptr::null_mut();
            let res = (f_vtbl.createInstance)(
                module.vst3_factory,
                &cid,
                &IID_ICOMPONENT,
                &mut comp_ptr,
            );
            if res != K_RESULT_OK || comp_ptr.is_null() {
                return Err(format!(
                    "createInstance failed for '{}' (0x{:08X})",
                    spec.name, res as u32
                ));
            }

            let c_vtbl = &*(*(comp_ptr as *mut *const IComponentVtbl));
            let init_res = (c_vtbl.initialize)(comp_ptr, module.vst3_host_app);
            if init_res != K_RESULT_OK {
                com_release(comp_ptr);
                return Err(format!(
                    "IComponent::initialize failed for '{}' (0x{:08X})",
                    spec.name, init_res as u32
                ));
            }

            let Some(proc_ptr) = com_query_interface(comp_ptr, &IID_IAUDIO_PROCESSOR) else {
                let _ = (c_vtbl.terminate)(comp_ptr);
                com_release(comp_ptr);
                return Err(format!("'{}' does not expose IAudioProcessor", spec.name));
            };

            let raw_in_buses = (c_vtbl.getBusCount)(comp_ptr, MEDIA_AUDIO, DIR_INPUT).max(0) as usize;
            let raw_out_buses =
                (c_vtbl.getBusCount)(comp_ptr, MEDIA_AUDIO, DIR_OUTPUT).max(0) as usize;
            // Negotiate the main I/O and retain the plugin's auxiliary arrangements.
            // Only bus zero is activated, so trailing inactive buses need no process buffers.
            let p_vtbl = &*(*(proc_ptr as *mut *const IAudioProcessorVtbl));
            let arrangements = |direction, count| {
                (0..count)
                    .map(|index: usize| {
                        let mut arrangement = 0;
                        if (p_vtbl.getBusArrangement)(proc_ptr, direction, index as i32, &mut arrangement)
                            != K_RESULT_OK
                        {
                            let mut info = BusInfo::default();
                            let _ = (c_vtbl.getBusInfo)(comp_ptr, MEDIA_AUDIO, direction, index as i32, &mut info);
                            arrangement = if info.channel_count == 1 { SPEAKER_MONO } else { SPEAKER_STEREO };
                        }
                        arrangement
                    })
                    .collect::<Vec<_>>()
            };
            let mut in_arr = arrangements(DIR_INPUT, raw_in_buses);
            let mut out_arr = arrangements(DIR_OUTPUT, raw_out_buses);
            let _ = (p_vtbl.setBusArrangements)(
                proc_ptr, in_arr.as_mut_ptr(), raw_in_buses as i32,
                out_arr.as_mut_ptr(), raw_out_buses as i32,
            );
            let input_layout = arrangements(DIR_INPUT, raw_in_buses).first().copied().unwrap_or(0);
            let desired_in_ch = input_layout.count_ones() as usize;
            let output_layout = arrangements(DIR_OUTPUT, raw_out_buses).first().copied().unwrap_or(0);
            let desired_out_ch = output_layout.count_ones() as usize;
            let num_in_buses = usize::from(desired_in_ch > 0);
            let num_out_buses = usize::from(desired_out_ch > 0);
            let sample_size = if (p_vtbl.canProcessSampleSize)(proc_ptr, SAMPLE_32) == K_RESULT_OK { SAMPLE_32 } else { 1 };
            if desired_out_ch == 0 || (sample_size == 1 && (p_vtbl.canProcessSampleSize)(proc_ptr, 1) != K_RESULT_OK) {
                com_release(proc_ptr);
                let _ = (c_vtbl.terminate)(comp_ptr);
                com_release(comp_ptr);
                return Err(format!("'{}' requires an unsupported audio layout or sample format", spec.name));
            }

            for b in 0..raw_in_buses {
                let _ = (c_vtbl.activateBus)(
                    comp_ptr,
                    MEDIA_AUDIO,
                    DIR_INPUT,
                    b as i32,
                    if b == 0 { 1 } else { 0 },
                );
            }
            for b in 0..raw_out_buses {
                let _ = (c_vtbl.activateBus)(
                    comp_ptr,
                    MEDIA_AUDIO,
                    DIR_OUTPUT,
                    b as i32,
                    if b == 0 { 1 } else { 0 },
                );
            }
            let ev_in = (c_vtbl.getBusCount)(comp_ptr, MEDIA_EVENT, DIR_INPUT).max(0);
            if ev_in > 0 {
                let _ = (c_vtbl.activateBus)(comp_ptr, MEDIA_EVENT, DIR_INPUT, 0, 1);
            }

            let mut setup = ProcessSetup {
                process_mode: if offline {
                    PROCESS_OFFLINE
                } else {
                    PROCESS_REALTIME
                },
                symbolic_sample_size: sample_size,
                max_samples_per_block: MAX_BLOCK_FRAMES as i32,
                sample_rate: sample_rate.max(22050.0),
            };
            let setup_result = (p_vtbl.setupProcessing)(proc_ptr, &mut setup);
            let active_result = if setup_result == K_RESULT_OK {
                (c_vtbl.setActive)(comp_ptr, 1)
            } else {
                setup_result
            };
            if active_result != K_RESULT_OK {
                com_release(proc_ptr);
                let _ = (c_vtbl.terminate)(comp_ptr);
                com_release(comp_ptr);
                return Err(format!("'{}' rejected audio setup (0x{:08X})", spec.name, active_result as u32));
            }
            let _ = (p_vtbl.setProcessing)(proc_ptr, 1);

            // Acquire or create IEditController
            let mut controller_is_component = false;
            let mut ctrl_ptr = if let Some(ec) = com_query_interface(comp_ptr, &IID_IEDIT_CONTROLLER)
            {
                controller_is_component = true;
                ec
            } else {
                let mut ctrl_cid = [0u8; 16];
                if (c_vtbl.getControllerClassId)(comp_ptr, &mut ctrl_cid) == K_RESULT_OK
                    && ctrl_cid != [0u8; 16]
                {
                    let mut created: *mut c_void = std::ptr::null_mut();
                    if (f_vtbl.createInstance)(
                        module.vst3_factory,
                        &ctrl_cid,
                        &IID_IEDIT_CONTROLLER,
                        &mut created,
                    ) == K_RESULT_OK
                        && !created.is_null()
                    {
                        let e_vtbl = &*(*(created as *mut *const IEditControllerVtbl));
                        if (e_vtbl.initialize)(created, module.vst3_host_app) == K_RESULT_OK { created } else { com_release(created); std::ptr::null_mut() }
                    } else {
                        std::ptr::null_mut()
                    }
                } else {
                    std::ptr::null_mut()
                }
            };

            let pending_edits = Arc::new(Mutex::new(Vec::new()));
            let restart_flags = Arc::new(AtomicI32::new(0));
            let handler =
                ComponentHandlerObj::new_raw(pending_edits.clone(), restart_flags.clone());
            if !ctrl_ptr.is_null() {
                let e_vtbl = &*(*(ctrl_ptr as *mut *const IEditControllerVtbl));
                let _ = (e_vtbl.setComponentHandler)(ctrl_ptr, handler);
            } else {
                // Keep non-null marker safe by leaving ctrl_ptr null checks everywhere.
                ctrl_ptr = std::ptr::null_mut();
            }

            let connection = if !controller_is_component && !ctrl_ptr.is_null() {
                ComponentConnection::connect(comp_ptr, ctrl_ptr)
            } else {
                None
            };

            let me = Self {
                _module: module,
                component: comp_ptr,
                processor: proc_ptr,
                controller: ctrl_ptr,
                controller_is_component,
                connection,
                handler,
                sample_size,
                input_mix: speaker_mix(input_layout, true),
                output_mix: speaker_mix(output_layout, false),
                inputs64: vec![vec![0.0; MAX_BLOCK_FRAMES]; if sample_size == 1 { desired_in_ch } else { 0 }],
                outputs64: vec![vec![0.0; MAX_BLOCK_FRAMES]; if sample_size == 1 { desired_out_ch } else { 0 }],
                in_channels: desired_in_ch,
                out_channels: desired_out_ch,
                num_in_buses,
                num_out_buses,
                sample_rate: sample_rate.max(22050.0),
                offline,
                param_changes: ParameterChangesObj::new_boxed(),
                in_scratch: vec![vec![0.0_f32; MAX_BLOCK_FRAMES]; desired_in_ch],
                out_scratch: vec![vec![0.0_f32; MAX_BLOCK_FRAMES]; desired_out_ch],
                pending_edits,
                _restart_flags: restart_flags,
            };

            if !restore_initial_preset(spec, offline, |bytes| me.set_state_bytes(bytes))? {
                me.sync_component_to_controller();
            }

            for (&pid, &val) in &spec.param_overrides {
                me.set_parameter(pid, val);
            }

            Ok(me)
        }
    }

    fn sync_component_to_controller(&self) {
        if self.controller.is_null() {
            return;
        }
        unsafe {
            let stream = MemoryStreamObj::new_raw(Vec::new());
            let c_vtbl = &*(*(self.component as *mut *const IComponentVtbl));
            if (c_vtbl.getState)(self.component, stream as *mut c_void) == K_RESULT_OK {
                (*stream).cursor = 0;
                let e_vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
                let _ = (e_vtbl.setComponentState)(self.controller, stream as *mut c_void);
            }
            com_release(stream as *mut c_void);
        }
    }

    fn set_state_bytes(&self, bytes: &[u8]) -> bool {
        unsafe {
            let stream = MemoryStreamObj::new_raw(bytes.to_vec());
            let c_vtbl = &*(*(self.component as *mut *const IComponentVtbl));
            let accepted = (c_vtbl.setState)(self.component, stream as *mut c_void) == K_RESULT_OK;
            if !self.controller.is_null() {
                (*stream).cursor = 0;
                let e_vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
                let _ = (e_vtbl.setComponentState)(self.controller, stream as *mut c_void);
            }
            com_release(stream as *mut c_void);
            accepted
        }
    }

    fn get_state_bytes(&self) -> Result<Vec<u8>, String> {
        unsafe {
            let stream = MemoryStreamObj::new_raw(Vec::new());
            let c_vtbl = &*(*(self.component as *mut *const IComponentVtbl));
            let result = (c_vtbl.getState)(self.component, stream as *mut c_void);
            let out = vst3_preset(result, &(*stream).data);
            com_release(stream as *mut c_void);
            out
        }
    }

    fn list_parameters(&self) -> Vec<ExternalParamInfo> {
        if self.controller.is_null() {
            return Vec::new();
        }
        unsafe {
            let e_vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
            let count = (e_vtbl.getParameterCount)(self.controller).clamp(0, DISPLAY_PARAMETER_LIMIT as i32);
            let mut out = Vec::with_capacity(count as usize);
            for idx in 0..count {
                let mut info = ParameterInfo::default();
                if (e_vtbl.getParameterInfo)(self.controller, idx, &mut info) != K_RESULT_OK {
                    continue;
                }
                let val = (e_vtbl.getParamNormalized)(self.controller, info.id).clamp(0.0, 1.0);
                let mut disp_buf = [0u16; 128];
                let display = if (e_vtbl.getParamStringByValue)(
                    self.controller,
                    info.id,
                    val,
                    &mut disp_buf,
                ) == K_RESULT_OK
                {
                    utf16_buf_to_string(&disp_buf)
                } else {
                    format!("{:.2}", val)
                };
                out.push(ExternalParamInfo {
                    id: info.id,
                    title: utf16_buf_to_string(&info.title),
                    units: utf16_buf_to_string(&info.units),
                    value_normalized: val,
                    default_normalized: info.default_normalized_value.clamp(0.0, 1.0),
                    display,
                    step_count: info.step_count,
                    read_only: (info.flags & PARAM_FLAG_IS_READ_ONLY) != 0,
                });
            }
            out
        }
    }

    fn set_parameter(&self, id: u32, normalized: f64) {
        let clamped = normalized.clamp(0.0, 1.0);
        if !self.controller.is_null() {
            unsafe {
                let e_vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
                let _ = (e_vtbl.setParamNormalized)(self.controller, id, clamped);
            }
        }
        if let Ok(mut q) = self.pending_edits.lock() {
            if let Some(existing) = q.iter_mut().find(|(pid, _)| *pid == id) {
                existing.1 = clamped;
            } else {
                q.push((id, clamped));
            }
        }
    }

    fn checked_controls(&self) -> Result<HashMap<u32, f64>, String> {
        if self.controller.is_null() {
            return Ok(HashMap::new());
        }
        unsafe {
            let vtbl = &*(*(self.controller as *mut *const IEditControllerVtbl));
            let count = u32::try_from((vtbl.getParameterCount)(self.controller))
                .map_err(|_| "VST3 plug-in returned an invalid control count")?;
            read_checked_controls(count, |index| {
                let mut info = ParameterInfo { id: u32::MAX, ..ParameterInfo::default() };
                if (vtbl.getParameterInfo)(self.controller, index as i32, &mut info) != K_RESULT_OK
                    || info.id == u32::MAX
                {
                    return Err(format!("VST3 plug-in could not describe control #{index}"));
                }
                let value = (info.flags & PARAM_FLAG_IS_READ_ONLY == 0)
                    .then(|| (vtbl.getParamNormalized)(self.controller, info.id));
                Ok((info.id, value))
            })
        }
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        let total = l.len().min(r.len());
        let mut complete = true;
        let mut offset = 0usize;
        while offset < total {
            let n = (total - offset).min(MAX_BLOCK_FRAMES);
            complete &= self.process_chunk(&mut l[offset..offset + n], &mut r[offset..offset + n], bpm);
            offset += n;
        }
        complete
    }

    fn process_chunk(&mut self, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        let n = l.len().min(r.len());
        if n == 0 || n > MAX_BLOCK_FRAMES {
            return false;
        }
        for (buffer, &(left, right)) in self.in_scratch.iter_mut().zip(&self.input_mix) {
            for i in 0..n { buffer[i] = left * l[i] + right * r[i]; }
        }
        for channel in &mut self.out_scratch {
            channel[..n].fill(0.0);
        }

        self.param_changes.drain_pending(&self.pending_edits);

        let mut in_ptrs = [std::ptr::null_mut(); 64];
        let mut out_ptrs = [std::ptr::null_mut(); 64];
        if self.sample_size == SAMPLE_32 {
            for (ptr, ch) in in_ptrs.iter_mut().zip(&mut self.in_scratch) { *ptr = ch.as_mut_ptr(); }
            for (ptr, ch) in out_ptrs.iter_mut().zip(&mut self.out_scratch) { *ptr = ch.as_mut_ptr(); }
        } else {
            for (i, ch) in self.inputs64.iter_mut().enumerate() {
                for (dst, src) in ch[..n].iter_mut().zip(&self.in_scratch[i]) { *dst = f64::from(*src); }
                in_ptrs[i] = ch.as_mut_ptr().cast();
            }
            for (i, ch) in self.outputs64.iter_mut().enumerate() {
                ch[..n].fill(0.0);
                out_ptrs[i] = ch.as_mut_ptr().cast();
            }
        }
        let mut in_bus = AudioBusBuffers {
            num_channels: self.in_channels as i32,
            silence_flags: 0,
            channel_buffers_32: in_ptrs.as_mut_ptr(),
        };
        let mut out_bus = AudioBusBuffers {
            num_channels: self.out_channels as i32,
            silence_flags: 0,
            channel_buffers_32: out_ptrs.as_mut_ptr(),
        };

        let mut ctx = ProcessContext {
            state: (1 << 10) | (1 << 13), // kTempoValid | kTimeSigValid
            sample_rate: self.sample_rate,
            tempo: bpm.clamp(30.0, 300.0),
            time_sig_numerator: 4,
            time_sig_denominator: 4,
            ..Default::default()
        };

        let mut pdata = ProcessData {
            process_mode: if self.offline {
                PROCESS_OFFLINE
            } else {
                PROCESS_REALTIME
            },
            symbolic_sample_size: self.sample_size,
            num_samples: n as i32,
            num_inputs: self.num_in_buses as i32,
            num_outputs: self.num_out_buses as i32,
            inputs: if self.num_in_buses > 0 {
                &mut in_bus
            } else {
                std::ptr::null_mut()
            },
            outputs: if self.num_out_buses > 0 {
                &mut out_bus
            } else {
                std::ptr::null_mut()
            },
            input_parameter_changes: (&mut *self.param_changes as *mut ParameterChangesObj)
                as *mut c_void,
            output_parameter_changes: std::ptr::null_mut(),
            input_events: std::ptr::null_mut(),
            output_events: std::ptr::null_mut(),
            process_context: &mut ctx,
        };

        unsafe {
            let p_vtbl = &*(*(self.processor as *mut *const IAudioProcessorVtbl));
            let res = (p_vtbl.process)(self.processor, &mut pdata);
            if res == K_RESULT_OK && self.num_out_buses > 0 {
                l[..n].fill(0.0);
                r[..n].fill(0.0);
                for (ch, &(left, right)) in self.output_mix.iter().enumerate() {
                    for i in 0..n {
                        let value = if self.sample_size == SAMPLE_32 { self.out_scratch[ch][i] } else { self.outputs64[ch][i] as f32 };
                        l[i] += left * value;
                        r[i] += right * value;
                    }
                }
            }
            res == K_RESULT_OK
        }
    }
}

// =========================================================================
// CLAP Runtime Instance
// =========================================================================

struct ClapInEventsCtx {
    events: Vec<ClapEventParamValue>,
}

impl ClapInEventsCtx {
    // These pointers are borrowed only during process() or flush(). Both calls
    // happen serially on the same worker, while the backend mutex is held.
    fn interfaces(&mut self) -> (ClapInputEvents, ClapOutputEvents) {
        let input = ClapInputEvents {
            ctx: (self as *mut Self).cast(),
            size: Some(clap_in_events_size),
            get: Some(clap_in_events_get),
        };
        let output = ClapOutputEvents {
            ctx: std::ptr::null_mut(),
            try_push: Some(clap_out_events_push),
        };
        (input, output)
    }
}

unsafe extern "C" fn clap_in_events_size(list: *const ClapInputEvents) -> u32 {
    if list.is_null() || (*list).ctx.is_null() {
        return 0;
    }
    let ctx = &*((*list).ctx as *const ClapInEventsCtx);
    ctx.events.len() as u32
}

unsafe extern "C" fn clap_in_events_get(
    list: *const ClapInputEvents,
    index: u32,
) -> *const ClapEventHeader {
    if list.is_null() || (*list).ctx.is_null() {
        return std::ptr::null();
    }
    let ctx = &*((*list).ctx as *const ClapInEventsCtx);
    match ctx.events.get(index as usize) {
        Some(ev) => &ev.header as *const ClapEventHeader,
        None => std::ptr::null(),
    }
}

unsafe extern "C" fn clap_out_events_push(
    _list: *const ClapOutputEvents,
    _event: *const ClapEventHeader,
) -> bool {
    true
}

unsafe extern "C" fn clap_ostream_write(
    stream: *const ClapOStream,
    buffer: *const c_void,
    size: u64,
) -> i64 {
    if stream.is_null() || (*stream).ctx.is_null() || buffer.is_null() {
        return -1;
    }
    let out = &mut *((*stream).ctx as *mut Vec<u8>);
    let slice = std::slice::from_raw_parts(buffer as *const u8, size as usize);
    out.extend_from_slice(slice);
    size as i64
}

struct ClapReadCursor<'a> {
    data: &'a [u8],
    pos: usize,
}

unsafe extern "C" fn clap_istream_read(
    stream: *const ClapIStream,
    buffer: *mut c_void,
    size: u64,
) -> i64 {
    if stream.is_null() || (*stream).ctx.is_null() || buffer.is_null() {
        return -1;
    }
    let cur = &mut *((*stream).ctx as *mut ClapReadCursor<'_>);
    let avail = cur.data.len().saturating_sub(cur.pos);
    let n = (size as usize).min(avail);
    if n > 0 {
        std::ptr::copy_nonoverlapping(cur.data.as_ptr().add(cur.pos), buffer as *mut u8, n);
        cur.pos += n;
    }
    n as i64
}

#[cfg(target_os = "windows")]
struct ClapRuntime {
    _module: Arc<LoadedModule>,
    _host: Box<ClapHost>,
    plugin: *const ClapPlugin,
    in_scratch: Vec<Vec<f32>>,
    out_scratch: Vec<Vec<f32>>,
    pending_edits: ClapInEventsCtx,
    param_ranges: HashMap<u32, (f64, f64, u32)>,
}

#[cfg(target_os = "windows")]
unsafe impl Send for ClapRuntime {}
#[cfg(target_os = "windows")]
unsafe impl Sync for ClapRuntime {}

#[cfg(target_os = "windows")]
impl Drop for ClapRuntime {
    fn drop(&mut self) {
        unsafe {
            let p = &*self.plugin;
            if let Some(stop) = p.stop_processing {
                stop(self.plugin);
            }
            if let Some(deact) = p.deactivate {
                deact(self.plugin);
            }
            if let Some(destroy) = p.destroy {
                destroy(self.plugin);
            }
        }
    }
}

#[cfg(target_os = "windows")]
impl ClapRuntime {
    fn create(spec: &ExternalPluginSpec, sample_rate: f64, offline: bool) -> Result<Self, String> {
        let module = acquire_module(Path::new(&spec.path), &PluginFormat::Clap)?;
        let host = Box::new(make_clap_host());
        let c_uid = CString::new(spec.uid.as_bytes()).unwrap_or_default();

        unsafe {
            let fac = &*module.clap_factory;
            let create_fn = fac
                .create_plugin
                .ok_or_else(|| "Missing clap create_plugin".to_string())?;
            let plugin = create_fn(fac, &*host as *const ClapHost, c_uid.as_ptr());
            if plugin.is_null() {
                return Err(format!("CLAP create_plugin failed for '{}'", spec.name));
            }
            let p = &*plugin;
            if let Some(init) = p.init {
                if !init(plugin) {
                    if let Some(d) = p.destroy {
                        d(plugin);
                    }
                    return Err(format!("CLAP plugin.init failed for '{}'", spec.name));
                }
            }
            if let Some(act) = p.activate {
                if !act(plugin, sample_rate.max(22050.0), 1, MAX_BLOCK_FRAMES as u32) {
                    if let Some(destroy) = p.destroy { destroy(plugin); }
                    return Err(format!("{} rejected audio activation", spec.name));
                }
            }
            if let Some(start) = p.start_processing {
                if !start(plugin) {
                    if let Some(deactivate) = p.deactivate { deactivate(plugin); }
                    if let Some(destroy) = p.destroy { destroy(plugin); }
                    return Err(format!("{} rejected audio processing", spec.name));
                }
            }

            let mut ranges = HashMap::new();
            if let Some(get_ext) = p.get_extension {
                let params_ptr = get_ext(plugin, c"clap.params".as_ptr());
                if !params_ptr.is_null() {
                    let params = &*(params_ptr as *const ClapPluginParams);
                    // Presets may include controls past the generic editor's
                    // display limit; recall needs their actual plain ranges.
                    let cnt = params.count.map(|f| f(plugin)).unwrap_or(0).min(CHECKED_PARAMETER_LIMIT);
                    for i in 0..cnt {
                        if let Some(gi) = params.get_info {
                            let mut info: ClapParamInfo = std::mem::zeroed();
                            if gi(plugin, i, &mut info) {
                                ranges.insert(info.id, (info.min_value, info.max_value, info.flags));
                            }
                        }
                    }
                }
            }

            let mut me = Self {
                _module: module,
                _host: host,
                plugin,
                in_scratch: vec![vec![0.0_f32; MAX_BLOCK_FRAMES]; 2],
                out_scratch: vec![vec![0.0_f32; MAX_BLOCK_FRAMES]; 2],
                pending_edits: ClapInEventsCtx { events: Vec::with_capacity(ranges.len().min(DISPLAY_PARAMETER_LIMIT as usize)) },
                param_ranges: ranges,
            };

            restore_initial_preset(spec, offline, |bytes| me.set_state_bytes(bytes))?;
            for (&pid, &norm) in &spec.param_overrides {
                me.set_parameter(pid, norm);
            }
            Ok(me)
        }
    }

    fn set_state_bytes(&mut self, bytes: &[u8]) -> bool {
        unsafe {
            let p = &*self.plugin;
            if let Some(get_ext) = p.get_extension {
                let st_ptr = get_ext(self.plugin, c"clap.state".as_ptr());
                if !st_ptr.is_null() {
                    let st = &*(st_ptr as *const ClapPluginState);
                    if let Some(load) = st.load {
                        let mut cur = ClapReadCursor {
                            data: bytes,
                            pos: 0,
                        };
                        let stream = ClapIStream {
                            ctx: &mut cur as *mut ClapReadCursor as *mut c_void,
                            read: Some(clap_istream_read),
                        };
                        let accepted = load(self.plugin, &stream);
                        if accepted {
                            // A restored preset supersedes any gestures queued before it.
                            self.pending_edits.events.clear();
                        }
                        return accepted;
                    }
                }
            }
        }
        false
    }

    fn flush_before_save(&mut self) {
        // While stopped there may be no audio block between a knob change and
        // Save. The CLAP params extension can commit edits without advancing DSP.
        // Process-only edits stay queued and are included in the parameter snapshot.
        let must_process = |edit: &ClapEventParamValue| {
            self.param_ranges.get(&edit.param_id)
                .map_or(true, |&(_, _, flags)| flags & CLAP_PARAM_REQUIRES_PROCESS != 0)
        };
        if self.pending_edits.events.is_empty() || self.pending_edits.events.iter().any(must_process) {
            return;
        }
        unsafe {
            let Some(get_ext) = (*self.plugin).get_extension else { return; };
            let params = get_ext(self.plugin, c"clap.params".as_ptr()).cast::<ClapPluginParams>();
            let Some(flush) = params.as_ref().and_then(|p| p.flush) else { return; };
            let (input, output) = self.pending_edits.interfaces();
            flush(self.plugin, &input, &output);
            self.pending_edits.events.clear();
        }
    }

    fn get_state_bytes(&mut self) -> Result<Vec<u8>, String> {
        self.flush_before_save();
        let mut buf = Vec::new();
        unsafe {
            let p = &*self.plugin;
            if let Some(get_ext) = p.get_extension {
                let st_ptr = get_ext(self.plugin, c"clap.state".as_ptr());
                if !st_ptr.is_null() {
                    let st = &*(st_ptr as *const ClapPluginState);
                    if let Some(save) = st.save {
                        let stream = ClapOStream {
                            ctx: &mut buf as *mut Vec<u8> as *mut c_void,
                            write: Some(clap_ostream_write),
                        };
                        if !save(self.plugin, &stream) {
                            // Partial data is never a successful controls-only preset.
                            return Err("CLAP plug-in failed to save its preset".into());
                        }
                    }
                }
            }
        }
        // No state extension or a successful empty save is legitimate.
        Ok(buf)
    }

    fn list_parameters(&self) -> Vec<ExternalParamInfo> {
        unsafe {
            let p = &*self.plugin;
            let Some(get_ext) = p.get_extension else {
                return Vec::new();
            };
            let params_ptr = get_ext(self.plugin, c"clap.params".as_ptr());
            if params_ptr.is_null() {
                return Vec::new();
            }
            let params = &*(params_ptr as *const ClapPluginParams);
            let count = params.count.map(|f| f(self.plugin)).unwrap_or(0).min(DISPLAY_PARAMETER_LIMIT);
            let mut out = Vec::with_capacity(count as usize);
            for i in 0..count {
                let Some(gi) = params.get_info else {
                    break;
                };
                let mut info: ClapParamInfo = std::mem::zeroed();
                if !gi(self.plugin, i, &mut info) {
                    continue;
                }
                let mut raw_val = info.default_value;
                if let Some(edit) = self.pending_edits.events.iter().find(|e| e.param_id == info.id) {
                    raw_val = edit.value;
                } else if let Some(gv) = params.get_value {
                    let _ = gv(self.plugin, info.id, &mut raw_val);
                }
                let span = (info.max_value - info.min_value).abs().max(1e-9);
                let val_norm = ((raw_val - info.min_value) / span).clamp(0.0, 1.0);
                let def_norm = ((info.default_value - info.min_value) / span).clamp(0.0, 1.0);
                let mut txt = [0 as c_char; 128];
                let display = if let Some(v2t) = params.value_to_text {
                    if v2t(self.plugin, info.id, raw_val, txt.as_mut_ptr(), 128) {
                        txt[txt.len() - 1] = 0;
                        cptr_to_string(txt.as_ptr())
                    } else {
                        format!("{:.2}", raw_val)
                    }
                } else {
                    format!("{:.2}", raw_val)
                };
                info.name[info.name.len() - 1] = 0;
                out.push(ExternalParamInfo {
                    id: info.id,
                    title: cptr_to_string(info.name.as_ptr()),
                    units: String::new(),
                    value_normalized: val_norm,
                    default_normalized: def_norm,
                    display,
                    step_count: if info.flags & CLAP_PARAM_IS_STEPPED != 0 { span as i32 } else { 0 },
                    read_only: info.flags & CLAP_PARAM_IS_READONLY != 0,
                });
            }
            out
        }
    }

    fn checked_controls(&self) -> Result<HashMap<u32, f64>, String> {
        unsafe {
            let Some(extension) = (*self.plugin).get_extension else { return Ok(HashMap::new()); };
            let Some(params) = extension(self.plugin, c"clap.params".as_ptr())
                .cast::<ClapPluginParams>().as_ref() else { return Ok(HashMap::new()); };
            let count = params.count.ok_or("CLAP plug-in could not report its control count")?;
            let pending: HashMap<_, _> = self.pending_edits.events.iter()
                .map(|edit| (edit.param_id, edit.value)).collect();
            read_checked_controls(count(self.plugin), |index| {
                let get_info = params.get_info.ok_or("CLAP plug-in could not describe its controls")?;
                let mut info: ClapParamInfo = std::mem::zeroed();
                info.id = u32::MAX;
                if !get_info(self.plugin, index, &mut info) || info.id == u32::MAX {
                    return Err(format!("CLAP plug-in could not describe control #{index}"));
                }
                if info.flags & CLAP_PARAM_IS_READONLY != 0 {
                    return Ok((info.id, None));
                }
                let value = if let Some(&value) = pending.get(&info.id) {
                    // A queued host edit is what the next block will play,
                    // even if the plug-in requires processing to apply it.
                    value
                } else {
                    let get_value = params.get_value.ok_or("CLAP plug-in could not read its control values")?;
                    // A failed/unwritten SDK read is not the default value.
                    let mut raw = f64::NAN;
                    if !get_value(self.plugin, info.id, &mut raw) {
                        return Err(format!("CLAP plug-in could not read control {}", info.id));
                    }
                    raw
                };
                let span = info.max_value - info.min_value;
                if !span.is_finite() || !(info.min_value..=info.max_value).contains(&value) {
                    return Err(format!("CLAP plug-in returned an invalid value or range for control {}", info.id));
                }
                let normalized = if span == 0.0 { 0.0 } else { (value - info.min_value) / span };
                Ok((info.id, Some(normalized)))
            })
        }
    }

    fn set_parameter(&mut self, id: u32, normalized: f64) {
        if !normalized.is_finite() { return; }
        let clamped = normalized.clamp(0.0, 1.0);
        let value = if let Some(&(lo, hi, flags)) = self.param_ranges.get(&id) {
            if flags & CLAP_PARAM_IS_READONLY != 0 { return; }
            let plain = lo + clamped * (hi - lo);
            if flags & CLAP_PARAM_IS_STEPPED != 0 { plain.trunc() } else { plain }
        } else {
            clamped
        };
        if !value.is_finite() { return; }
        let events = &mut self.pending_edits.events;
        if let Some(edit) = events.iter_mut().find(|e| e.param_id == id) {
            edit.value = value;
            return;
        }
        events.push(ClapEventParamValue {
            header: ClapEventHeader {
                size: std::mem::size_of::<ClapEventParamValue>() as u32,
                time: 0,
                space_id: CLAP_CORE_EVENT_SPACE_ID,
                type_id: CLAP_EVENT_PARAM_VALUE,
                flags: 0,
            },
            param_id: id,
            cookie: std::ptr::null_mut(),
            note_id: -1,
            port_index: -1,
            channel: -1,
            key: -1,
            value,
        });
    }

    fn process(&mut self, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        let total = l.len().min(r.len());
        let mut complete = true;
        let mut offset = 0usize;
        while offset < total {
            let n = (total - offset).min(MAX_BLOCK_FRAMES);
            complete &= self.process_chunk(&mut l[offset..offset + n], &mut r[offset..offset + n], bpm);
            offset += n;
        }
        complete
    }

    fn process_chunk(&mut self, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        let n = l.len().min(r.len());
        if n == 0 || n > MAX_BLOCK_FRAMES {
            return false;
        }
        self.in_scratch[0][..n].copy_from_slice(&l[..n]);
        self.in_scratch[1][..n].copy_from_slice(&r[..n]);
        self.out_scratch[0][..n].fill(0.0);
        self.out_scratch[1][..n].fill(0.0);

        let (in_events, out_events) = self.pending_edits.interfaces();

        let mut in_ptrs = [
            self.in_scratch[0].as_mut_ptr(),
            self.in_scratch[1].as_mut_ptr(),
        ];
        let mut out_ptrs = [
            self.out_scratch[0].as_mut_ptr(),
            self.out_scratch[1].as_mut_ptr(),
        ];
        let in_buf = ClapAudioBuffer {
            data32: in_ptrs.as_mut_ptr(),
            data64: std::ptr::null_mut(),
            channel_count: 2,
            latency: 0,
            constant_mask: 0,
        };
        let mut out_buf = ClapAudioBuffer {
            data32: out_ptrs.as_mut_ptr(),
            data64: std::ptr::null_mut(),
            channel_count: 2,
            latency: 0,
            constant_mask: 0,
        };
        let transport = ClapEventTransport {
            header: ClapEventHeader {
                size: std::mem::size_of::<ClapEventTransport>() as u32,
                time: 0,
                space_id: CLAP_CORE_EVENT_SPACE_ID,
                type_id: CLAP_EVENT_TRANSPORT,
                flags: 0,
            },
            flags: CLAP_TRANSPORT_HAS_TEMPO,
            song_pos_beats: 0,
            song_pos_seconds: 0,
            tempo: bpm.clamp(30.0, 300.0),
            tempo_inc: 0.0,
            loop_start_beats: 0,
            loop_end_beats: 0,
            loop_start_seconds: 0,
            loop_end_seconds: 0,
            bar_start: 0,
            bar_number: 0,
            tsig_num: 4,
            tsig_denom: 4,
        };

        let proc_arg = ClapProcess {
            steady_time: -1,
            frames_count: n as u32,
            transport: &transport,
            audio_inputs: &in_buf,
            audio_outputs: &mut out_buf,
            audio_inputs_count: 1,
            audio_outputs_count: 1,
            in_events: &in_events,
            out_events: &out_events,
        };

        unsafe {
            let p = &*self.plugin;
            if let Some(proc_fn) = p.process {
                let status = proc_fn(self.plugin, &proc_arg);
                // CLAP_PROCESS_ERROR means both output buffers are undefined.
                // Keep the original stereo block and retry pending edits next time.
                if !matches!(status, CLAP_PROCESS_CONTINUE | CLAP_PROCESS_CONTINUE_IF_NOT_QUIET
                    | CLAP_PROCESS_TAIL | CLAP_PROCESS_SLEEP) {
                    return false;
                }
                self.pending_edits.events.clear();
                l[..n].copy_from_slice(&self.out_scratch[0][..n]);
                r[..n].copy_from_slice(&self.out_scratch[1][..n]);
                return true;
            }
            false
        }
    }
}

enum RuntimeBackend {
    #[cfg(target_os = "windows")]
    Worker(super::worker::Worker),
    #[cfg(target_os = "windows")]
    Vst3(Vst3Runtime),
    #[cfg(target_os = "windows")]
    Clap(ClapRuntime),
    #[cfg(not(target_os = "windows"))]
    Unsupported,
}

pub struct HostedExternalPlugin {
    pub spec: ExternalPluginSpec,
    backend: Mutex<RuntimeBackend>,
}

impl HostedExternalPlugin {
    fn snapshot_into(&self, spec: &mut ExternalPluginSpec) {
        if !self.spec.same_plugin(spec) {
            return;
        }
        let state = self.get_state_chunk_b64();
        if !state.is_empty() {
            spec.state_chunk_b64 = state;
            spec.param_overrides.clear();
        }
        spec.param_overrides.extend(
            self.list_parameters().into_iter()
                .filter(|parameter| !parameter.read_only && parameter.value_normalized.is_finite())
                .map(|parameter| (parameter.id, parameter.value_normalized)),
        );
    }

    pub fn instantiate(
        spec: ExternalPluginSpec,
        sample_rate: f64,
        offline: bool,
    ) -> Result<Self, String> {
        #[cfg(target_os = "windows")]
        {
            let worker = super::worker::Worker::start(&spec, sample_rate, offline)?;
            Ok(Self { spec, backend: Mutex::new(RuntimeBackend::Worker(worker)) })
        }
        #[cfg(not(target_os = "windows"))]
        Self::instantiate_local(spec, sample_rate, offline)
    }

    pub(super) fn instantiate_local(
        spec: ExternalPluginSpec,
        sample_rate: f64,
        offline: bool,
    ) -> Result<Self, String> {
        #[cfg(target_os = "windows")]
        {
            let backend = match spec.format {
                PluginFormat::Vst3 => RuntimeBackend::Vst3(Vst3Runtime::create(
                    &spec,
                    sample_rate,
                    offline,
                )?),
                PluginFormat::Clap => {
                    RuntimeBackend::Clap(ClapRuntime::create(&spec, sample_rate, offline)?)
                }
            };
            Ok(Self {
                spec,
                backend: Mutex::new(backend),
            })
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (spec, sample_rate, offline);
            Err("3rd-party VST3/CLAP hosting is currently supported on Windows".to_string())
        }
    }

    pub fn process_audio_rt(&self, l: &mut [f32], r: &mut [f32], bpm: f64) {
        if let Ok(mut guard) = self.backend.try_lock() {
            // Live playback keeps its existing dry fallback for a failed block.
            let _ = Self::process_locked(&mut guard, l, r, bpm);
        }
    }

    pub fn process_audio_blocking(&self, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        let Ok(mut guard) = self.backend.lock() else { return false };
        Self::process_locked(&mut guard, l, r, bpm)
    }

    fn process_locked(backend: &mut RuntimeBackend, l: &mut [f32], r: &mut [f32], bpm: f64) -> bool {
        match backend {
            #[cfg(target_os = "windows")]
            RuntimeBackend::Worker(w) => w.process(l, r, bpm),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => v.process(l, r, bpm),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Clap(c) => c.process(l, r, bpm),
            #[cfg(not(target_os = "windows"))]
            RuntimeBackend::Unsupported => false,
        }
    }

    pub fn list_parameters(&self) -> Vec<ExternalParamInfo> {
        let Ok(mut guard) = self.backend.lock() else { return Vec::new(); };
        match &mut *guard {
            #[cfg(target_os = "windows")]
            RuntimeBackend::Worker(w) => w.list_parameters().unwrap_or_default(),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => v.list_parameters(),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Clap(c) => c.list_parameters(),
            #[cfg(not(target_os = "windows"))]
            RuntimeBackend::Unsupported => Vec::new(),
        }
    }

    // Verified values for persistence/editor guards, never display fallbacks.
    pub fn checked_parameters(&self, finish_editing: bool) -> Result<HashMap<u32, f64>, String> {
        let mut guard = self.backend.lock().map_err(|_| "Plug-in host is unavailable")?;
        match &mut *guard {
            #[cfg(target_os = "windows")]
            RuntimeBackend::Worker(w) => w.checked_parameters(finish_editing),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => v.checked_controls(),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Clap(c) => c.checked_controls(),
            #[cfg(not(target_os = "windows"))]
            RuntimeBackend::Unsupported => {
                let _ = finish_editing;
                Err("Native plug-in host is unavailable".into())
            }
        }
    }

    pub fn set_parameter(&self, id: u32, normalized: f64) {
        if let Ok(mut guard) = self.backend.lock() {
            match &mut *guard {
                #[cfg(target_os = "windows")]
                RuntimeBackend::Worker(w) => w.set(id, normalized),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => v.set_parameter(id, normalized),
                #[cfg(target_os = "windows")]
                RuntimeBackend::Clap(c) => c.set_parameter(id, normalized),
                #[cfg(not(target_os = "windows"))]
                RuntimeBackend::Unsupported => {}
            }
        }
    }

    pub fn get_state_chunk_b64(&self) -> String {
        self.checked_state_chunk_b64().unwrap_or_default()
    }

    pub fn checked_state_chunk_b64(&self) -> Result<String, String> {
        let mut guard = self.backend.lock().map_err(|_| "Plug-in host is unavailable")?;
        let bytes = match &mut *guard {
            #[cfg(target_os = "windows")]
            RuntimeBackend::Worker(w) => return w.checked_state(),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => v.get_state_bytes()?,
            #[cfg(target_os = "windows")]
            RuntimeBackend::Clap(c) => c.get_state_bytes()?,
            #[cfg(not(target_os = "windows"))]
            RuntimeBackend::Unsupported => Vec::new(),
        };
        Ok(B64.encode(&bytes))
    }

    pub(super) fn capture_preset(&self, finish_editing: bool) -> Result<CapturedPreset, String> {
        // One request owns the worker while it reads the complete preset.
        // Audio keeps its nonblocking try_lock path. Native GUI gestures can
        // still race serialization, so verify the writable controls on both sides.
        #[cfg(target_os = "windows")]
        {
            let mut guard = self.backend.lock().map_err(|_| "Plug-in host is unavailable")?;
            if let RuntimeBackend::Worker(worker) = &mut *guard {
                return worker.capture_preset(finish_editing);
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = finish_editing;
        let before = self.checked_parameters(false)?;
        let state = self.checked_state_chunk_b64()?;
        let after = self.checked_parameters(false)?;
        if before != after {
            return Err("Plug-in controls changed during capture".into());
        }
        Ok((state, after))
    }

    pub fn set_state_chunk_b64(&self, b64: &str) -> bool {
        let Some(bytes) = decode_valid_state_chunk(b64) else {
            return false;
        };
        let Ok(mut guard) = self.backend.lock() else {
            return false;
        };
        match &mut *guard {
            #[cfg(target_os = "windows")]
            RuntimeBackend::Worker(w) => return w.restore(b64),
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => {
                v.set_state_bytes(&bytes)
            }
            #[cfg(target_os = "windows")]
            RuntimeBackend::Clap(c) => c.set_state_bytes(&bytes),
            #[cfg(not(target_os = "windows"))]
            RuntimeBackend::Unsupported => false,
        }
    }

    /// Returns raw controller/plugin handles for native Win32 editor attachment.
    #[cfg(target_os = "windows")]
    fn gui_handle_info(&self) -> Option<GuiTargetHandles> {
        let mut guard = self.backend.lock().ok()?;
        match &mut *guard {
            RuntimeBackend::Worker(_) => return None,
            #[cfg(target_os = "windows")]
            RuntimeBackend::Vst3(v) => {
                if v.controller.is_null() {
                    return None;
                }
                unsafe {
                    com_add_ref(v.controller);
                }
                Some(GuiTargetHandles::Vst3 {
                    controller: RawPtrSend(v.controller),
                })
            }
            RuntimeBackend::Clap(c) => Some(GuiTargetHandles::Clap {
                plugin: RawPtrSend(c.plugin as *mut c_void),
            }),
        }
    }
}

#[cfg(target_os = "windows")]
enum GuiTargetHandles {
    Vst3 { controller: RawPtrSend },
    Clap { plugin: RawPtrSend },
}

// =========================================================================
// Live Registry + Native Win32 Plugin Editor Thread
// =========================================================================

struct RegistryEntry {
    sample_rate: f64,
    instance: Arc<HostedExternalPlugin>,
}

struct Registry {
    slots: Mutex<HashMap<String, RegistryEntry>>,
    loading: Mutex<()>,
    gui_tx: Mutex<Option<std::sync::mpsc::Sender<GuiCmd>>>,
}

enum GuiCmd {
    Open {
        owner: usize,
        slot_id: String,
        title: String,
        plugin: Arc<HostedExternalPlugin>,
        reply: std::sync::mpsc::SyncSender<Result<(), String>>,
    },
    Close {
        slot_id: String,
    },
    Finish {
        slot_id: String,
        closed: std::sync::mpsc::Sender<()>,
    },
}

static REGISTRY: OnceLock<Registry> = OnceLock::new();

fn registry() -> &'static Registry {
    REGISTRY.get_or_init(|| Registry {
        slots: Mutex::new(HashMap::new()),
        loading: Mutex::new(()),
        gui_tx: Mutex::new(None),
    })
}

// Ask an isolated instance to read the vendor preset. Keep only state that
// the target can serialize back with the original Waves parameter blocks.
pub fn convert_waves_preset(spec: ExternalPluginSpec, preset: String) -> Result<Option<String>, String> {
    fn parameters(bytes: &[u8]) -> Option<Vec<Vec<String>>> {
        let text = String::from_utf8_lossy(bytes);
        let blocks: Vec<_> = text.split("<Parameters ").skip(1).filter_map(|block| {
            let (_, values) = block.split_once('>')?;
            let (values, _) = values.split_once("</Parameters>")?;
            Some(values.split_whitespace().map(str::to_owned).collect::<Vec<_>>())
        }).collect();
        (!blocks.is_empty()).then_some(blocks)
    }
    let source = decode_valid_state_chunk(&preset).ok_or("Missing Waves state")?;
    let Some(wanted) = parameters(&source) else { return Ok(None); };
    let host = HostedExternalPlugin::instantiate(spec, 48000.0, false)?;
    let current = B64.decode(host.get_state_chunk_b64()).unwrap_or_default();
    // The Waves subcomponent tag distinguishes mono/stereo and different processors.
    let Some(tag) = source.get(12..20) else { return Ok(None); };
    if !current.windows(tag.len()).any(|w| w == tag) { return Ok(None); }
    if !host.set_state_chunk_b64(&preset) { return Ok(None); }
    let saved = host.get_state_chunk_b64();
    let roundtrip = B64.decode(&saved).unwrap_or_default();
    Ok((parameters(&roundtrip).as_ref() == Some(&wanted)).then_some(saved))
}

// Only persist state a fresh hosted instance accepts and can serialize back.
pub fn verify_imported_native_state(
    spec: ExternalPluginSpec,
    preset: String,
) -> Result<Option<String>, String> {
    let source = decode_valid_state_chunk(&preset).ok_or("Missing native plug-in state")?;
    let host = HostedExternalPlugin::instantiate(spec, 48000.0, false)?;
    if !host.set_state_chunk_b64(&preset) {
        return Ok(None);
    }
    let saved = host.get_state_chunk_b64();
    let roundtrip = decode_valid_state_chunk(&saved);
    Ok((roundtrip.as_deref() == Some(source.as_slice())).then_some(saved))
}

pub fn acquire_slot_instance(
    slot_id: &str,
    spec: &ExternalPluginSpec,
    sample_rate: f64,
) -> Result<Arc<HostedExternalPlugin>, String> {
    let reg = registry();
    let _loading = reg.loading.lock().map_err(|_| "Plug-in loader unavailable")?;
    let previous = {
        let slots = reg.slots.lock().map_err(|_| "Plugin registry is unavailable")?;
        if let Some(entry) = slots.get(slot_id) {
            if entry.instance.spec.same_plugin(spec) && entry.sample_rate == sample_rate {
                return Ok(entry.instance.clone());
            }
        }
        slots.get(slot_id).map(|entry| entry.instance.clone())
    };
    let mut spec = spec.clone();
    if let Some(previous) = &previous {
        previous.snapshot_into(&mut spec);
    }
    let created = Arc::new(HostedExternalPlugin::instantiate(spec, sample_rate, false)?);
    let mut slots = reg.slots.lock().map_err(|_| "Plugin registry is unavailable")?;
    if let Some(entry) = slots.get(slot_id) {
        if entry.instance.spec.same_plugin(&created.spec) && entry.sample_rate == sample_rate {
            return Ok(entry.instance.clone());
        }
    }
    let replaced = slots.insert(slot_id.to_string(), RegistryEntry {
        sample_rate,
        instance: created.clone(),
    });
    drop(slots);
    drop(replaced);
    Ok(created)
}

pub fn retain_live_slots(active_slot_ids: &[String]) {
    let reg = registry();
    let mut removed = Vec::new();
    if let Ok(mut guard) = reg.slots.lock() {
        let drop_keys: Vec<String> = guard
            .keys()
            .filter(|k| !active_slot_ids.iter().any(|a| a == *k))
            .cloned()
            .collect();
        for k in drop_keys {
            guard.remove(&k);
            removed.push(k);
        }
    }
    for sid in removed {
        close_external_plugin_editor(&sid);
    }
}

pub fn get_live_slot_instance(slot_id: &str) -> Option<Arc<HostedExternalPlugin>> {
    let reg = registry();
    reg.slots
        .lock()
        .ok()
        .and_then(|g| g.get(slot_id).map(|e| e.instance.clone()))
}

/// Only an absent file *and* an absent registry entry prove we should not
/// dispatch an editor Open. A registered but stalled worker must stay guarded.
pub fn checked_editor_slot(
    slot_id: &str,
    probe_path: Option<&str>,
) -> Result<Option<Arc<HostedExternalPlugin>>, String> {
    let live = registry().slots.lock()
        .map_err(|_| "Plug-in registry is unavailable")?
        .get(slot_id).map(|entry| entry.instance.clone());
    if let Some(live) = live { return Ok(Some(live)); }
    if probe_path.is_some_and(|path| !path.is_empty() && matches!(Path::new(path).try_exists(), Ok(false))) {
        return Ok(None);
    }
    Err("The plug-in is no longer loaded".into())
}

pub fn list_slot_parameters(
    slot_id: &str,
    fallback_spec: Option<ExternalPluginSpec>,
    sample_rate: f64,
) -> Result<Vec<ExternalParamInfo>, String> {
    if let Some(inst) = get_live_slot_instance(slot_id) {
        return Ok(inst.list_parameters());
    }
    if let Some(spec) = fallback_spec {
        return Ok(acquire_slot_instance(slot_id, &spec, sample_rate)?.list_parameters());
    }
    Err("Plugin slot is not loaded in audio engine".to_string())
}

pub fn set_slot_parameter(slot_id: &str, param_id: u32, normalized: f64) -> Result<(), String> {
    let inst = get_live_slot_instance(slot_id)
        .ok_or_else(|| "Plugin slot is not active in audio engine".to_string())?;
    inst.set_parameter(param_id, normalized);
    Ok(())
}

// Going dry removes these workers, so finish editing before the final read.
pub fn capture_logic_plugin(
    slot_id: &str,
    spec: ExternalPluginSpec,
) -> Result<Option<ExternalPluginSpec>, String> {
    checked_live_snapshot(slot_id, spec, true)
}

// Saves and offline exports must distinguish a dormant insert from a failed
// live read. Never instantiate a worker just to check its state.
pub fn checked_live_snapshot(
    slot_id: &str,
    spec: ExternalPluginSpec,
    finish_editing: bool,
) -> Result<Option<ExternalPluginSpec>, String> {
    let live = registry().slots.lock()
        .map_err(|_| "Plug-in registry is unavailable")?
        .get(slot_id).map(|entry| entry.instance.clone());
    let Some(live) = live else { return Ok(None); };
    if !live.spec.same_plugin(&spec) {
        return Err("The insert was replaced during capture".into());
    }
    // Ordinary saves leave the user's editor open. A mode switch closes it
    // first because the very next graph will release this worker entirely.
    let (state, controls) = live.capture_preset(finish_editing)?;
    if !get_live_slot_instance(slot_id).is_some_and(|now| Arc::ptr_eq(&now, &live)) {
        return Err("The insert changed while reading its preset".into());
    }
    verified_preset(spec, controls, state).map(Some)
}

pub(super) type CapturedPreset = (String, HashMap<u32, f64>);

fn vst3_preset(result: i32, bytes: &[u8]) -> Result<Vec<u8>, String> {
    match result {
        K_RESULT_OK => Ok(bytes.to_vec()),
        // A controls-only processor may not implement serialization.
        super::vst3_ffi::K_NOT_IMPLEMENTED if bytes.is_empty() => Ok(Vec::new()),
        _ => Err("VST3 plug-in failed to save its preset".into()),
    }
}

fn read_checked_controls(
    count: u32,
    mut read: impl FnMut(u32) -> Result<(u32, Option<f64>), String>,
) -> Result<HashMap<u32, f64>, String> {
    if count > CHECKED_PARAMETER_LIMIT {
        return Err(format!("The plug-in exposes too many controls to verify ({count})"));
    }
    let mut ids = HashSet::new();
    let mut values = HashMap::new();
    for index in 0..count {
        let (id, value) = read(index)?;
        if !ids.insert(id) {
            return Err(format!("The plug-in returned duplicate control {id}"));
        }
        if let Some(value) = value {
            if !(0.0..=1.0).contains(&value) {
                return Err(format!("The plug-in returned an invalid value for control {id}"));
            }
            values.insert(id, value);
        }
    }
    Ok(values)
}

fn verified_preset(
    mut spec: ExternalPluginSpec,
    values: HashMap<u32, f64>,
    state: String,
) -> Result<ExternalPluginSpec, String> {
    if state.is_empty() && !spec.state_chunk_b64.is_empty() {
        return Err("The plug-in did not return its preset".into());
    }
    if state.is_empty() && values.is_empty() && !spec.param_overrides.is_empty() {
        return Err("The plug-in did not return its controls".into());
    }
    spec.state_chunk_b64 = state;
    spec.param_overrides = values;
    Ok(spec)
}

pub fn get_slot_state_b64(slot_id: &str) -> Result<String, String> {
    let inst = get_live_slot_instance(slot_id)
        .ok_or_else(|| "Plugin slot is not active in audio engine".to_string())?;
    Ok(inst.get_state_chunk_b64())
}

pub fn set_slot_state_b64(slot_id: &str, b64: &str) -> Result<bool, String> {
    let inst = get_live_slot_instance(slot_id)
        .ok_or_else(|| "Plugin slot is not active in audio engine".to_string())?;
    Ok(inst.set_state_chunk_b64(b64))
}

pub fn open_external_plugin_editor(
    slot_id: &str,
    title: &str,
    fallback_spec: Option<ExternalPluginSpec>,
    sample_rate: f64,
    owner: usize,
) -> Result<(), String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (slot_id, title, fallback_spec, sample_rate);
        return Err("Native plugin GUI hosting is only available on Windows".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        let plugin = if let Some(inst) = get_live_slot_instance(slot_id) {
            inst
        } else if let Some(spec) = fallback_spec {
            acquire_slot_instance(slot_id, &spec, sample_rate)?
        } else {
            return Err("Plugin slot is not active yet — press Play or insert onto a track".to_string());
        };

        let mut guard = plugin.backend.lock().map_err(|_| "Plug-in host is unavailable")?;
        if let RuntimeBackend::Worker(w) = &mut *guard { return w.open(title, owner); }
        Err("Expected isolated plug-in host".into())
    }
}

#[cfg(target_os = "windows")]
pub(super) fn open_local_editor(slot_id: &str, title: &str, plugin: Arc<HostedExternalPlugin>, owner: usize) -> Result<(), String> {
        let tx = ensure_gui_thread();
        // A successful send must mean the opener actually received it.
        // A buffered send can win after recv_timeout has already expired.
        let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel(0);
        tx.send(GuiCmd::Open {
            slot_id: slot_id.to_string(),
            title: title.to_string(),
            owner,
            plugin,
            reply: reply_tx,
        })
        .map_err(|_| "Plugin GUI thread stopped".to_string())?;
        reply_rx
            .recv_timeout(std::time::Duration::from_secs(6))
            .map_err(|_| "Timed out opening native plugin editor window".to_string())?
}

pub fn close_external_plugin_editor(slot_id: &str) {
    #[cfg(target_os = "windows")]
    if let Some(p) = get_live_slot_instance(slot_id) {
        if let Ok(mut guard) = p.backend.lock() {
            if let RuntimeBackend::Worker(w) = &mut *guard { w.close(); }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = slot_id;
}

// Called on the GUI thread. A late successful creation belongs to nobody
// once its opener has timed out. Never tear down a pre-existing editor
// when an attempt to bring that same window forward loses its receiver.
fn report_editor_open<T>(
    windows: &mut HashMap<String, T>,
    slot_id: &str,
    created: bool,
    reply: std::sync::mpsc::SyncSender<Result<(), String>>,
    outcome: Result<(), String>,
) {
    if let Err(std::sync::mpsc::SendError(Ok(()))) = reply.send(outcome) {
        if created { drop(windows.remove(slot_id)); }
    }
}

// A close request alone is not a barrier. The GUI thread confirms removal
// after the vendor's view teardown has had a chance to commit its final edits.
fn finish_editor_on(
    tx: &std::sync::mpsc::Sender<GuiCmd>,
    slot_id: &str,
) -> Result<(), String> {
    let (closed, rx) = std::sync::mpsc::channel();
    tx.send(GuiCmd::Finish { slot_id: slot_id.to_string(), closed })
        .map_err(|_| "Plug-in GUI thread stopped")?;
    rx.recv_timeout(std::time::Duration::from_secs(6))
        .map_err(|_| "Could not verify that the plug-in editor closed".to_string())
}

#[cfg(target_os = "windows")]
pub(super) fn finish_local_editor(slot_id: &str) -> Result<(), String> {
    let tx = registry().gui_tx.lock().map_err(|_| "Plug-in GUI thread is unavailable")?.clone();
    if let Some(tx) = tx { finish_editor_on(&tx, slot_id)?; }
    Ok(())
}

pub(super) fn close_local_editor(slot_id: &str) {
    #[cfg(target_os = "windows")]
    {
        let reg = registry();
        if let Ok(guard) = reg.gui_tx.lock() {
            if let Some(ref tx) = *guard {
                let _ = tx.send(GuiCmd::Close {
                    slot_id: slot_id.to_string(),
                });
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = slot_id;
    }
}

#[cfg(target_os = "windows")]
fn ensure_gui_thread() -> std::sync::mpsc::Sender<GuiCmd> {
    let reg = registry();
    let mut guard = reg.gui_tx.lock().unwrap();
    if let Some(ref tx) = *guard {
        return tx.clone();
    }
    let (tx, rx) = std::sync::mpsc::channel::<GuiCmd>();
    std::thread::Builder::new()
        .name("monolith-plugin-gui".to_string())
        .spawn(move || run_win32_gui_loop(rx))
        .expect("Failed to start plugin GUI thread");
    *guard = Some(tx.clone());
    tx
}

#[cfg(target_os = "windows")]
struct ActiveEditorWindow {
    hwnd: *mut c_void,
    _plugin: Arc<HostedExternalPlugin>,
    kind: EditorWindowKind,
    closed_flag: Arc<AtomicBool>,
}

#[cfg(target_os = "windows")]
enum EditorWindowKind {
    Vst3 {
        view: *mut c_void,
        controller: *mut c_void,
        frame: *mut c_void,
    },
    Clap {
        plugin: *const ClapPlugin,
        gui: *const ClapPluginGui,
    },
}

#[cfg(target_os = "windows")]
impl Drop for ActiveEditorWindow {
    fn drop(&mut self) {
        use windows_sys::Win32::UI::WindowsAndMessaging::DestroyWindow;
        unsafe {
            match self.kind {
                EditorWindowKind::Vst3 {
                    view,
                    controller,
                    frame,
                } => {
                    let v_vtbl = &*(*(view as *mut *const IPlugViewVtbl));
                    let _ = (v_vtbl.removed)(view);
                    let _ = (v_vtbl.setFrame)(view, std::ptr::null_mut());
                    com_release(view);
                    com_release(frame);
                    com_release(controller);
                }
                EditorWindowKind::Clap { plugin, gui } => {
                    let g = &*gui;
                    if let Some(hide) = g.hide {
                        let _ = hide(plugin);
                    }
                    if let Some(destroy) = g.destroy {
                        destroy(plugin);
                    }
                }
            }
            if !self.hwnd.is_null() {
                let _ = DestroyWindow(self.hwnd);
            }
        }
    }
}

#[cfg(target_os = "windows")]
unsafe extern "system" fn plugin_host_wnd_proc(
    hwnd: *mut c_void,
    msg: u32,
    wparam: usize,
    lparam: isize,
) -> isize {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DefWindowProcW, GetWindowLongPtrW, SetWindowLongPtrW, GWLP_USERDATA, WM_CLOSE, WM_NCDESTROY,
    };
    match msg {
        WM_CLOSE => {
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const AtomicBool;
            if !ptr.is_null() {
                (&*ptr).store(true, Ordering::SeqCst);
            }
            0
        }
        WM_NCDESTROY => {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            DefWindowProcW(hwnd, msg, wparam, lparam)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

#[cfg(target_os = "windows")]
fn run_win32_gui_loop(rx: std::sync::mpsc::Receiver<GuiCmd>) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Gdi::GetStockObject;
    use windows_sys::Win32::Graphics::Gdi::BLACK_BRUSH;
    use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AdjustWindowRectEx, CreateWindowExW, DispatchMessageW, PeekMessageW, RegisterClassW,
        SetForegroundWindow, SetWindowLongPtrW, ShowWindow, TranslateMessage, CW_USEDEFAULT,
        GWLP_USERDATA, MSG, PM_REMOVE, SW_SHOW, WNDCLASSW, WS_CAPTION, WS_CLIPCHILDREN,
        WS_MINIMIZEBOX, WS_OVERLAPPED, WS_SYSMENU, WS_THICKFRAME,
    };

    unsafe {
        let _ = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let hinst = GetModuleHandleW(std::ptr::null());
        let cls_name: Vec<u16> = "MonolithPluginHostWnd\0".encode_utf16().collect();
        let wc = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(plugin_host_wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinst,
            hIcon: std::ptr::null_mut(),
            hCursor: std::ptr::null_mut(),
            hbrBackground: GetStockObject(BLACK_BRUSH as i32) as *mut c_void,
            lpszMenuName: std::ptr::null(),
            lpszClassName: cls_name.as_ptr(),
        };
        let _ = RegisterClassW(&wc);

        let mut open_windows: HashMap<String, ActiveEditorWindow> = HashMap::new();
        let mut msg: MSG = std::mem::zeroed();

        loop {
            while let Ok(cmd) = rx.try_recv() {
                match cmd {
                    GuiCmd::Open {
                        slot_id,
                        title,
                        plugin,
                        owner,
                        reply,
                    } => {
                        if let Some(existing) = open_windows.get(&slot_id) {
                            if windows_sys::Win32::UI::WindowsAndMessaging::IsIconic(existing.hwnd) != 0 {
                                ShowWindow(existing.hwnd, windows_sys::Win32::UI::WindowsAndMessaging::SW_RESTORE);
                            }
                            let _ = SetForegroundWindow(existing.hwnd);
                            report_editor_open(&mut open_windows, &slot_id, false, reply, Ok(()));
                            continue;
                        }
                        let res = open_single_editor_window(
                            &slot_id,
                            &title,
                            plugin,
                            owner,
                            hinst,
                            &cls_name,
                            &mut open_windows,
                        );
                        report_editor_open(&mut open_windows, &slot_id, true, reply, res);
                    }
                    GuiCmd::Close { slot_id } => {
                        open_windows.remove(&slot_id);
                    }
                    GuiCmd::Finish { slot_id, closed } => {
                        drop(open_windows.remove(&slot_id));
                        let _ = closed.send(());
                    }
                }
            }

            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }

            let closed_ids: Vec<String> = open_windows
                .iter()
                .filter(|(_, w)| w.closed_flag.load(Ordering::Relaxed))
                .map(|(k, _)| k.clone())
                .collect();
            for cid in closed_ids {
                open_windows.remove(&cid);
            }

            // Sleep slightly longer when no editors are open to keep idle CPU at ~0%
            std::thread::sleep(std::time::Duration::from_millis(if open_windows.is_empty() {
                35
            } else {
                8
            }));
        }

        #[allow(unreachable_code)]
        CoUninitialize();
        let _ = (AdjustWindowRectEx, CreateWindowExW, SetWindowLongPtrW, GWLP_USERDATA, CW_USEDEFAULT, WS_CLIPCHILDREN, WS_THICKFRAME, WS_CAPTION, WS_SYSMENU, WS_MINIMIZEBOX, WS_OVERLAPPED, RECT { left: 0, top: 0, right: 0, bottom: 0 }, std::ffi::OsStr::new("").encode_wide());
    }
}

#[cfg(windows)]
unsafe fn editor_origin(owner: usize, width: i32, height: i32) -> (i32, i32) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowRect, CW_USEDEFAULT};
    let mut rect = std::mem::zeroed();
    if GetWindowRect(owner as *mut c_void, &mut rect) == 0 {
        return (CW_USEDEFAULT, CW_USEDEFAULT);
    }
    (rect.left + ((rect.right - rect.left - width) / 2).max(0),
     rect.top + ((rect.bottom - rect.top - height) / 2).max(0))
}

#[cfg(target_os = "windows")]
unsafe fn open_single_editor_window(
    slot_id: &str,
    title: &str,
    plugin: Arc<HostedExternalPlugin>,
    owner: usize,
    hinst: *mut c_void,
    cls_name: &[u16],
    open_windows: &mut HashMap<String, ActiveEditorWindow>,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AdjustWindowRectEx, CreateWindowExW, DestroyWindow, SetForegroundWindow, SetWindowLongPtrW,
        ShowWindow, CW_USEDEFAULT, GWLP_USERDATA, SW_SHOW, WS_CAPTION, WS_CLIPCHILDREN,
        WS_MINIMIZEBOX, WS_OVERLAPPED, WS_SYSMENU, WS_THICKFRAME,
    };

    let handles = plugin
        .gui_handle_info()
        .ok_or_else(|| "Plugin does not expose a native GUI controller".to_string())?;

    match handles {
        GuiTargetHandles::Vst3 { controller } => {
            let ctrl = controller.0;
            let e_vtbl = &*(*(ctrl as *mut *const IEditControllerVtbl));
            let view = (e_vtbl.createView)(ctrl, c"editor".as_ptr());
            if view.is_null() {
                com_release(ctrl);
                return Err("Plugin reported no native editor view".to_string());
            }
            let v_vtbl = &*(*(view as *mut *const IPlugViewVtbl));
            if (v_vtbl.isPlatformTypeSupported)(view, c"HWND".as_ptr()) != K_RESULT_OK {
                com_release(view);
                com_release(ctrl);
                return Err("Plugin GUI does not support Windows HWND embedding".to_string());
            }

            let mut vr = ViewRect::default();
            let _ = (v_vtbl.getSize)(view, &mut vr);
            let width = if vr.width() > 64 { vr.width() } else { 780 };
            let height = if vr.height() > 64 { vr.height() } else { 520 };
            let resizable = (v_vtbl.canResize)(view) == K_RESULT_OK;

            let mut style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN;
            if resizable {
                style |= WS_THICKFRAME;
            }
            let mut rc = RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            let _ = AdjustWindowRectEx(&mut rc, style, 0, 0);
            let wtitle: Vec<u16> = std::ffi::OsStr::new(&format!("{} — Monolith", title))
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();

            let (x, y) = editor_origin(owner, rc.right - rc.left, rc.bottom - rc.top);
            let hwnd = CreateWindowExW(
                0,
                cls_name.as_ptr(),
                wtitle.as_ptr(),
                style,
                x,
                y,
                rc.right - rc.left,
                rc.bottom - rc.top,
                owner as *mut c_void,
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                com_release(view);
                com_release(ctrl);
                return Err("Failed to create Win32 plugin host window".to_string());
            }

            let closed_flag = Arc::new(AtomicBool::new(false));
            SetWindowLongPtrW(
                hwnd,
                GWLP_USERDATA,
                Arc::as_ptr(&closed_flag) as isize,
            );

            let frame = PlugFrameObj::new_raw(hwnd as isize);
            let _ = (v_vtbl.setFrame)(view, frame);
            let att = (v_vtbl.attached)(view, hwnd, c"HWND".as_ptr());
            if att != K_RESULT_OK {
                let _ = (v_vtbl.setFrame)(view, std::ptr::null_mut());
                com_release(frame);
                com_release(view);
                com_release(ctrl);
                let _ = DestroyWindow(hwnd);
                return Err(format!("IPlugView::attached failed (0x{:08X})", att as u32));
            }

            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = SetForegroundWindow(hwnd);
            open_windows.insert(
                slot_id.to_string(),
                ActiveEditorWindow {
                    hwnd,
                    _plugin: plugin,
                    kind: EditorWindowKind::Vst3 {
                        view,
                        controller: ctrl,
                        frame,
                    },
                    closed_flag,
                },
            );
            Ok(())
        }
        GuiTargetHandles::Clap { plugin: p_raw } => {
            let p_ptr = p_raw.0 as *const ClapPlugin;
            let p = &*p_ptr;
            let get_ext = p
                .get_extension
                .ok_or_else(|| "CLAP plugin exposes no extensions".to_string())?;
            let gui_ptr = get_ext(p_ptr, c"clap.gui".as_ptr()) as *const ClapPluginGui;
            if gui_ptr.is_null() {
                return Err("CLAP plugin does not expose clap.gui".to_string());
            }
            let g = &*gui_ptr;
            let api = c"win32".as_ptr();
            if let Some(sup) = g.is_api_supported {
                if !sup(p_ptr, api, false) {
                    return Err("CLAP GUI does not support embedded win32".to_string());
                }
            }
            if let Some(create) = g.create {
                if !create(p_ptr, api, false) {
                    return Err("CLAP gui.create failed".to_string());
                }
            }
            let (mut w, mut h) = (780u32, 520u32);
            if let Some(gs) = g.get_size {
                let _ = gs(p_ptr, &mut w, &mut h);
            }
            let style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN;
            let mut rc = RECT {
                left: 0,
                top: 0,
                right: w.max(120) as i32,
                bottom: h.max(120) as i32,
            };
            let _ = AdjustWindowRectEx(&mut rc, style, 0, 0);
            let wtitle: Vec<u16> = std::ffi::OsStr::new(&format!("{} — Monolith", title))
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let (x, y) = editor_origin(owner, rc.right - rc.left, rc.bottom - rc.top);
            let hwnd = CreateWindowExW(
                0,
                cls_name.as_ptr(),
                wtitle.as_ptr(),
                style,
                x,
                y,
                rc.right - rc.left,
                rc.bottom - rc.top,
                owner as *mut c_void,
                std::ptr::null_mut(),
                hinst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                if let Some(d) = g.destroy {
                    d(p_ptr);
                }
                return Err("Failed to create CLAP Win32 host window".to_string());
            }
            let closed_flag = Arc::new(AtomicBool::new(false));
            SetWindowLongPtrW(
                hwnd,
                GWLP_USERDATA,
                Arc::as_ptr(&closed_flag) as isize,
            );
            let cw = ClapWindow {
                api,
                handle: ClapWindowHandle { win32: hwnd },
            };
            if let Some(sp) = g.set_parent {
                if !sp(p_ptr, &cw) {
                    if let Some(d) = g.destroy {
                        d(p_ptr);
                    }
                    let _ = DestroyWindow(hwnd);
                    return Err("CLAP gui.set_parent failed".to_string());
                }
            }
            if let Some(show) = g.show {
                let _ = show(p_ptr);
            }
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = SetForegroundWindow(hwnd);
            open_windows.insert(
                slot_id.to_string(),
                ActiveEditorWindow {
                    hwnd,
                    _plugin: plugin,
                    kind: EditorWindowKind::Clap {
                        plugin: p_ptr,
                        gui: gui_ptr,
                    },
                    closed_flag,
                },
            );
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_probe_reports_only_definite_absence_before_open() {
        let slot = "monolith-test:unavailable-probe";
        let here = std::env::current_exe().unwrap();
        let missing = here.with_file_name(format!("absent-{}.clap", std::process::id()));
        assert!(checked_editor_slot(slot, missing.to_str()).unwrap().is_none());
        assert!(checked_editor_slot(slot, here.to_str()).is_err());
        assert!(checked_editor_slot(slot, here.parent().unwrap().to_str()).is_err());
        assert!(checked_editor_slot(slot, None).is_err());
        assert!(checked_editor_slot(slot, Some("")).is_err());
        assert!(checked_editor_slot(slot, Some("bad\0path")).is_err());
        assert!(get_live_slot_instance(slot).is_none());
    }

    #[test]
    fn checked_project_snapshots_distinguish_absent_incomplete_and_live_presets() {
        let spec = ExternalPluginSpec {
            name: "Gain".into(), uid: "missing".into(), path: "not-installed.clap".into(),
            format: PluginFormat::Clap, state_chunk_b64: "b2xk".into(),
            param_overrides: HashMap::from([(7, 0.75)]),
        };
        use super::super::vst3_ffi::{K_NOT_IMPLEMENTED, K_RESULT_FALSE};
        assert_eq!(vst3_preset(K_RESULT_OK, &[3, 5]).unwrap(), [3, 5]);
        assert!(vst3_preset(K_RESULT_OK, &[]).unwrap().is_empty());
        assert!(vst3_preset(K_NOT_IMPLEMENTED, &[]).unwrap().is_empty());
        assert!(vst3_preset(K_NOT_IMPLEMENTED, &[3]).is_err());
        assert!(vst3_preset(K_RESULT_FALSE, &[3]).is_err());
        assert!(vst3_preset(K_RESULT_FALSE, &[]).is_err());
        let slot = "monolith-test:never-loaded";
        assert_eq!(checked_live_snapshot(slot, spec.clone(), false).unwrap(), None);
        assert!(get_live_slot_instance(slot).is_none());
        let values = read_checked_controls(2, |i| Ok(if i == 0 { (7, Some(0.1875)) } else { (8, None) })).unwrap();
        assert!(verified_preset(spec.clone(), values.clone(), String::new()).is_err());
        let controls_only = ExternalPluginSpec { state_chunk_b64: String::new(), ..spec.clone() };
        assert!(verified_preset(controls_only, HashMap::new(), String::new()).is_err());
        let next = verified_preset(spec, values, "bmV3".into()).unwrap();
        assert_eq!(next.state_chunk_b64, "bmV3");
        assert_eq!(next.param_overrides, HashMap::from([(7, 0.1875)]));
    }

    #[test]
    fn checked_control_enumeration_does_not_accept_invalid_partial_or_duplicate_values() {
        for invalid in [f64::NAN, f64::INFINITY, -0.1, 1.1] {
            assert!(read_checked_controls(1, |_| Ok((7, Some(invalid)))).is_err());
        }
        assert!(read_checked_controls(2, |_| Ok((7, None))).is_err());
        assert!(read_checked_controls(2, |i| {
            if i == 0 { Ok((7, Some(0.25))) } else { Err("could not describe second control".into()) }
        }).is_err());
        assert!(read_checked_controls(0, |_| panic!("no controls")).unwrap().is_empty());
        assert!(read_checked_controls(CHECKED_PARAMETER_LIMIT + 1, |_| panic!("count must be bounded")).is_err());
        let values = read_checked_controls(DISPLAY_PARAMETER_LIMIT + 1, |i| Ok((i, Some(0.75)))).unwrap();
        assert_eq!(values[&DISPLAY_PARAMETER_LIMIT], 0.75);
    }

    #[test]
    fn five_channel_reverb_accepts_stereo_and_returns_center_and_surrounds() {
        let side = std::f32::consts::FRAC_1_SQRT_2;
        assert_eq!(speaker_mix(0x37, true), [(1.,0.),(0.,1.),(0.,0.),(0.,0.),(0.,0.)]);
        assert_eq!(speaker_mix(0x37, false), [(1.,0.),(0.,1.),(side,side),(side,0.),(0.,side)]);
    }

    #[test]
    fn instantiates_and_processes_waveshell_plugin_if_present() {
        let candidate = Path::new(r"C:\Program Files\Common Files\VST3\WaveShell1-VST3 17.2_x64.vst3");
        if !candidate.exists() {
            return;
        }
        let discovered = probe_module_direct(candidate).expect("probe WaveShell");
        let target = discovered
            .into_iter()
            .find(|p| !p.name.to_ascii_lowercase().contains("ara"))
            .expect("Expected at least one Waves FX inside WaveShell");

        let spec = ExternalPluginSpec {
            uid: target.uid.clone(),
            path: target.path.clone(),
            format: target.format.clone(),
            name: target.name.clone(),
            state_chunk_b64: String::new(),
            param_overrides: HashMap::new(),
        };
        let inst = HostedExternalPlugin::instantiate_local(spec, 48000.0, true)
            .expect("WaveShell plugin instantiation failed");

        let params = inst.list_parameters();
        let mut l = vec![0.15_f32; 512];
        let mut r = vec![-0.15_f32; 512];
        inst.process_audio_blocking(&mut l, &mut r, 120.0);
        assert!(l.iter().all(|s| s.is_finite()));
        assert!(r.iter().all(|s| s.is_finite()));

        if let Some(first_p) = params.iter().find(|p| !p.read_only) {
            inst.set_parameter(first_p.id, 0.42);
            inst.process_audio_blocking(&mut l, &mut r, 120.0);
            assert!(l.iter().all(|s| s.is_finite()));
        }

        let b64 = inst.get_state_chunk_b64();
        let _ = inst.set_state_chunk_b64(&b64);
    }
}

#[cfg(test)]
mod editor_completion {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn timed_out_open_removes_only_a_new_window_and_fast_success_survives() {
        let mut windows = HashMap::from([("existing".to_string(), 1), ("new".to_string(), 2)]);
        for (slot, created) in [("existing", false), ("new", true)] {
            let (tx, rx) = mpsc::sync_channel(0);
            drop(rx);
            report_editor_open(&mut windows, slot, created, tx, Ok(()));
        }
        assert_eq!(windows.get("existing"), Some(&1));
        assert!(!windows.contains_key("new"));

        windows.insert("fast".into(), 3);
        let (tx, rx) = mpsc::sync_channel(0);
        let opened = std::thread::spawn(move || rx.recv().unwrap());
        report_editor_open(&mut windows, "fast", true, tx, Ok(()));
        assert_eq!(opened.join().unwrap(), Ok(()));
        assert_eq!(windows.get("fast"), Some(&3));
    }

    #[test]
    fn queued_close_is_not_completion_and_disconnected_editor_fails_closed() {
        let (tx, rx) = mpsc::channel();
        let (done, result) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            done.send(finish_editor_on(&tx, "target")).unwrap();
            done.send(finish_editor_on(&tx, "again")).unwrap();
        });
        let GuiCmd::Finish { slot_id, closed } = rx.recv().unwrap() else { panic!() };
        assert_eq!(slot_id, "target");
        assert_eq!(result.try_recv(), Err(mpsc::TryRecvError::Empty));
        closed.send(()).unwrap();
        assert_eq!(result.recv().unwrap(), Ok(()));
        let GuiCmd::Finish { closed, .. } = rx.recv().unwrap() else { panic!() };
        drop(closed);
        assert!(result.recv().unwrap().is_err());
        worker.join().unwrap();
    }
}
