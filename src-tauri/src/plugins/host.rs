//! Real Windows VST3 & CLAP discovery and shell expansion (`WaveShell`, multi-FX bundles).
//!
//! Supports single-file `.vst3` DLLs (like `WaveShell1-VST3 17.2_x64.vst3`), standard
//! `.vst3\Contents\x86_64-win\*.vst3` bundles, and `.clap` libraries. New/changed binaries
//! are probed in an isolated `--probe-plugin` worker process and cached by `(mtime, size)`
//! in `%APPDATA%\com.monolith.daw\plugin_cache.json`.

use super::clap_ffi::{cptr_to_string, ClapPluginEntry, ClapPluginFactory};
use super::vst3_ffi::{
    com_query_interface, com_release, cstr_buf_to_string, uid_to_hex, utf16_buf_to_string,
    HostApplicationObj, IPluginFactory2Vtbl, IPluginFactory3Vtbl, IPluginFactoryVtbl, PClassInfo,
    PClassInfo2, PClassInfoW, PFactoryInfo, IID_IPLUGIN_FACTORY2, IID_IPLUGIN_FACTORY3,
    K_RESULT_OK,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::{c_void, CStr};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

pub fn dll_lifecycle_lock() -> &'static Mutex<HashMap<String, usize>> {
    static LOCK: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn dll_with_init<R, F: FnOnce(bool) -> Result<R, String>>(
    key: &str,
    f: F,
) -> Result<R, String> {
    let mut guard = dll_lifecycle_lock().lock().unwrap();
    let count = guard.get(key).copied().unwrap_or(0);
    let res = f(count == 0)?;
    guard.insert(key.to_string(), count + 1);
    Ok(res)
}

pub fn dll_with_exit<F: FnOnce(bool)>(key: &str, f: F) {
    let mut guard = dll_lifecycle_lock().lock().unwrap();
    if let Some(count) = guard.get_mut(key) {
        if *count > 1 {
            *count -= 1;
            f(false);
            return;
        }
        guard.remove(key);
        f(true);
    } else {
        f(false);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PluginFormat {
    Vst3,
    Clap,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiscoveredPlugin {
    pub id: String,
    pub uid: String,
    pub name: String,
    pub vendor: String,
    pub format: PluginFormat,
    pub category: String,
    pub sub_categories: String,
    pub path: String,
    pub sandboxed: bool,
    pub has_native_gui: bool,
    pub version: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedModuleEntry {
    path: String,
    modified_secs: u64,
    size_bytes: u64,
    plugins: Vec<DiscoveredPlugin>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct PluginScanCache {
    version: u32,
    modules: HashMap<String, CachedModuleEntry>,
}

const CACHE_SCHEMA_VERSION: u32 = 2;

pub fn map_vst3_category(sub_categories: &str, name: &str) -> String {
    let lower = format!("{} {}", sub_categories, name).to_ascii_lowercase();
    if lower.contains("instrument") || lower.contains("synth") || lower.contains("sampler") {
        "Synth".to_string()
    } else if lower.contains("eq") || lower.contains("filter") {
        "EQ".to_string()
    } else if lower.contains("reverb")
        || lower.contains("delay")
        || lower.contains("modulation")
        || lower.contains("chorus")
    {
        "Reverb/Delay".to_string()
    } else if lower.contains("distortion")
        || lower.contains("saturat")
        || lower.contains("tape")
        || lower.contains("tube")
    {
        "Saturation".to_string()
    } else if lower.contains("master") || lower.contains("limiter") || lower.contains("analyzer") {
        "Mastering".to_string()
    } else {
        "Dynamics".to_string()
    }
}

fn slug_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    out.trim_matches('_').to_string()
}

fn file_signature(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let modified_secs = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Some((modified_secs, meta.len()))
}

fn cache_file_path() -> Option<PathBuf> {
    if let Ok(appdata) = std::env::var("APPDATA") {
        return Some(
            PathBuf::from(appdata)
                .join("com.monolith.daw")
                .join("plugin_cache.json"),
        );
    }
    None
}

fn load_scan_cache() -> PluginScanCache {
    let Some(path) = cache_file_path() else {
        return PluginScanCache::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return PluginScanCache::default();
    };
    match serde_json::from_str::<PluginScanCache>(&raw) {
        Ok(c) if c.version == CACHE_SCHEMA_VERSION => c,
        _ => PluginScanCache::default(),
    }
}

fn save_scan_cache(cache: &PluginScanCache) {
    let Some(path) = cache_file_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(cache) {
        let _ = fs::write(path, json);
    }
}

#[cfg(target_os = "windows")]
pub fn win_load_library_isolated(path: &Path) -> Result<*mut c_void, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::LibraryLoader::{
        LoadLibraryExW, SetDllDirectoryW, LOAD_WITH_ALTERED_SEARCH_PATH,
    };

    let wide_path: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let parent_wide: Option<Vec<u16>> = path.parent().map(|p| {
        p.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    });

    unsafe {
        if let Some(ref pw) = parent_wide {
            let _ = SetDllDirectoryW(pw.as_ptr());
        }
        let hmod = LoadLibraryExW(
            wide_path.as_ptr(),
            std::ptr::null_mut(),
            LOAD_WITH_ALTERED_SEARCH_PATH,
        );
        if parent_wide.is_some() {
            let _ = SetDllDirectoryW(std::ptr::null());
        }
        if hmod.is_null() {
            let err = windows_sys::Win32::Foundation::GetLastError();
            return Err(format!(
                "LoadLibraryExW failed for '{}' (Win32 error {})",
                path.display(),
                err
            ));
        }
        Ok(hmod)
    }
}

#[cfg(target_os = "windows")]
pub fn win_free_library(hmod: *mut c_void) {
    if !hmod.is_null() {
        unsafe {
            let _ = windows_sys::Win32::Foundation::FreeLibrary(hmod);
        }
    }
}

#[cfg(target_os = "windows")]
pub unsafe fn win_get_proc(hmod: *mut c_void, symbol: &CStr) -> Option<*const c_void> {
    use windows_sys::Win32::System::LibraryLoader::GetProcAddress;
    let p = GetProcAddress(hmod, symbol.as_ptr() as *const u8);
    p.map(|f| f as *const c_void)
}

#[cfg(target_os = "windows")]
fn probe_vst3_direct(path: &Path) -> Result<Vec<DiscoveredPlugin>, String> {
    use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};

    let key = format!("vst3::{}", path.to_string_lossy().to_ascii_lowercase());
    let hmod = win_load_library_isolated(path)?;
    let path_str = path.to_string_lossy().to_string();
    let file_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("VST3 Plugin")
        .to_string();

    unsafe {
        let com_hr = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
        let init_fn = win_get_proc(hmod, c"InitDll")
            .map(|p| std::mem::transmute::<*const c_void, unsafe extern "C" fn() -> bool>(p));
        let exit_fn = win_get_proc(hmod, c"ExitDll")
            .map(|p| std::mem::transmute::<*const c_void, unsafe extern "C" fn() -> bool>(p));
        let factory_fn = win_get_proc(hmod, c"GetPluginFactory").map(|p| {
            std::mem::transmute::<*const c_void, unsafe extern "system" fn() -> *mut c_void>(p)
        });

        let Some(get_factory) = factory_fn else {
            if com_hr >= 0 {
                CoUninitialize();
            }
            win_free_library(hmod);
            return Err(format!("'{}' does not export GetPluginFactory", path_str));
        };

        let factory = dll_with_init(&key, |first| {
            if first {
                if let Some(init) = init_fn {
                    let _ = init();
                }
            }
            let fac = get_factory();
            if fac.is_null() {
                if first {
                    if let Some(exit) = exit_fn {
                        let _ = exit();
                    }
                }
                return Err(format!("GetPluginFactory returned null for '{}'", path_str));
            }
            Ok(fac)
        });
        let factory = match factory {
            Ok(f) => f,
            Err(err) => {
                if com_hr >= 0 {
                    CoUninitialize();
                }
                win_free_library(hmod);
                return Err(err);
            }
        };
        let host_app = HostApplicationObj::new_raw();

        let f_vtbl = &*(*(factory as *mut *const IPluginFactoryVtbl));
        let mut fac_info = PFactoryInfo::default();
        let fac_vendor = if (f_vtbl.getFactoryInfo)(factory, &mut fac_info) == K_RESULT_OK {
            cstr_buf_to_string(&fac_info.vendor)
        } else {
            String::new()
        };

        let factory3 = com_query_interface(factory, &IID_IPLUGIN_FACTORY3);
        let factory2 = if factory3.is_some() {
            factory3
        } else {
            com_query_interface(factory, &IID_IPLUGIN_FACTORY2)
        };

        if let Some(f3) = factory3 {
            let v3 = &*(*(f3 as *mut *const IPluginFactory3Vtbl));
            let _ = (v3.setHostContext)(f3, host_app);
        }

        let count = (f_vtbl.countClasses)(factory).max(0);
        let mut results = Vec::new();
        let mut seen_uids = HashSet::new();

        for idx in 0..count {
            let mut cid = [0u8; 16];
            let mut category = String::new();
            let mut name = String::new();
            let mut vendor = String::new();
            let mut sub_categories = String::new();
            let mut version = String::new();

            let mut loaded_unicode = false;
            if let Some(f3) = factory3 {
                let v3 = &*(*(f3 as *mut *const IPluginFactory3Vtbl));
                let mut info_w = PClassInfoW::default();
                if (v3.getClassInfoUnicode)(f3, idx, &mut info_w) == K_RESULT_OK {
                    cid = info_w.cid;
                    category = cstr_buf_to_string(&info_w.category);
                    name = utf16_buf_to_string(&info_w.name);
                    vendor = utf16_buf_to_string(&info_w.vendor);
                    sub_categories = cstr_buf_to_string(&info_w.sub_categories);
                    version = utf16_buf_to_string(&info_w.version);
                    loaded_unicode = true;
                }
            }

            if !loaded_unicode {
                if let Some(f2) = factory2 {
                    let v2 = &*(*(f2 as *mut *const IPluginFactory2Vtbl));
                    let mut info2 = PClassInfo2::default();
                    if (v2.getClassInfo2)(f2, idx, &mut info2) == K_RESULT_OK {
                        cid = info2.cid;
                        category = cstr_buf_to_string(&info2.category);
                        name = cstr_buf_to_string(&info2.name);
                        vendor = cstr_buf_to_string(&info2.vendor);
                        sub_categories = cstr_buf_to_string(&info2.sub_categories);
                        version = cstr_buf_to_string(&info2.version);
                        loaded_unicode = true;
                    }
                }
            }

            if !loaded_unicode {
                let mut info = PClassInfo::default();
                if (f_vtbl.getClassInfo)(factory, idx, &mut info) == K_RESULT_OK {
                    cid = info.cid;
                    category = cstr_buf_to_string(&info.category);
                    name = cstr_buf_to_string(&info.name);
                }
            }

            if category != "Audio Module Class" {
                continue;
            }
            if name.is_empty() {
                name = file_stem.clone();
            }
            if vendor.is_empty() {
                vendor = if !fac_vendor.is_empty() {
                    fac_vendor.clone()
                } else if file_stem.to_ascii_lowercase().contains("waveshell") {
                    "Waves".to_string()
                } else {
                    "External VST3".to_string()
                };
            }
            if version.is_empty() {
                version = "1.0.0".to_string();
            }

            let uid = uid_to_hex(&cid);
            if !seen_uids.insert(uid.clone()) {
                continue;
            }

            let mapped_cat = map_vst3_category(&sub_categories, &name);
            let id = format!("vst3_{}_{}", uid.to_ascii_lowercase(), slug_id(&name));

            results.push(DiscoveredPlugin {
                id,
                uid,
                name,
                vendor,
                format: PluginFormat::Vst3,
                category: mapped_cat,
                sub_categories,
                path: path_str.clone(),
                sandboxed: false,
                has_native_gui: true,
                version,
            });
        }

        if let Some(f3) = factory3 {
            com_release(f3);
        } else if let Some(f2) = factory2 {
            com_release(f2);
        }
        com_release(factory);
        com_release(host_app);

        dll_with_exit(&key, |last| {
            if last {
                if let Some(exit) = exit_fn {
                    let _ = exit();
                }
            }
            win_free_library(hmod);
        });
        if com_hr >= 0 {
            CoUninitialize();
        }

        Ok(results)
    }
}

#[cfg(target_os = "windows")]
fn probe_clap_direct(path: &Path) -> Result<Vec<DiscoveredPlugin>, String> {
    use std::ffi::CString;
    let key = format!("clap::{}", path.to_string_lossy().to_ascii_lowercase());
    let hmod = win_load_library_isolated(path)?;
    let path_str = path.to_string_lossy().to_string();

    unsafe {
        let entry_ptr = win_get_proc(hmod, c"clap_entry")
            .ok_or_else(|| format!("'{}' does not export clap_entry", path_str))?;
        let entry = &*(entry_ptr as *const ClapPluginEntry);
        let c_path = CString::new(path_str.as_bytes()).unwrap_or_default();

        if let Err(err) = dll_with_init(&key, |first| {
            if first {
                if let Some(init) = entry.init {
                    if !init(c_path.as_ptr()) {
                        return Err(format!("clap_entry.init returned false for '{}'", path_str));
                    }
                }
            }
            Ok(())
        }) {
            win_free_library(hmod);
            return Err(err);
        }

        let mut results = Vec::new();
        if let Some(get_factory) = entry.get_factory {
            let fac_ptr = get_factory(c"clap.plugin-factory".as_ptr());
            if !fac_ptr.is_null() {
                let fac = &*(fac_ptr as *const ClapPluginFactory);
                let count = fac.get_plugin_count.map(|f| f(fac)).unwrap_or(0);
                for idx in 0..count {
                    let Some(get_desc) = fac.get_plugin_descriptor else {
                        break;
                    };
                    let desc_ptr = get_desc(fac, idx);
                    if desc_ptr.is_null() {
                        continue;
                    }
                    let desc = &*desc_ptr;
                    let uid = cptr_to_string(desc.id);
                    let name = cptr_to_string(desc.name);
                    let vendor = {
                        let v = cptr_to_string(desc.vendor);
                        if v.is_empty() {
                            "External CLAP".to_string()
                        } else {
                            v
                        }
                    };
                    let version = {
                        let v = cptr_to_string(desc.version);
                        if v.is_empty() {
                            "1.0.0".to_string()
                        } else {
                            v
                        }
                    };
                    let mut feats = Vec::new();
                    if !desc.features.is_null() {
                        let mut p = desc.features;
                        while !(*p).is_null() {
                            feats.push(cptr_to_string(*p));
                            p = p.add(1);
                        }
                    }
                    let sub_categories = feats.join("|");
                    let category = map_vst3_category(&sub_categories, &name);
                    if !uid.is_empty() && !name.is_empty() {
                        results.push(DiscoveredPlugin {
                            id: format!("clap_{}", slug_id(&uid)),
                            uid,
                            name,
                            vendor,
                            format: PluginFormat::Clap,
                            category,
                            sub_categories,
                            path: path_str.clone(),
                            sandboxed: false,
                            has_native_gui: true,
                            version,
                        });
                    }
                }
            }
        }

        dll_with_exit(&key, |last| {
            if last {
                if let Some(deinit) = entry.deinit {
                    deinit();
                }
            }
            win_free_library(hmod);
        });
        Ok(results)
    }
}

#[cfg(not(target_os = "windows"))]
fn probe_vst3_direct(path: &Path) -> Result<Vec<DiscoveredPlugin>, String> {
    let _ = path;
    Ok(Vec::new())
}

#[cfg(not(target_os = "windows"))]
fn probe_clap_direct(path: &Path) -> Result<Vec<DiscoveredPlugin>, String> {
    let _ = path;
    Ok(Vec::new())
}

/// Directly loads a single `.vst3` or `.clap` binary and enumerates every exported audio plugin.
pub fn probe_module_direct(path: &Path) -> Result<Vec<DiscoveredPlugin>, String> {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "vst3" => probe_vst3_direct(path),
        "clap" => probe_clap_direct(path),
        _ => Err(format!("Unsupported plugin module extension '{}'", ext)),
    }
}

fn probe_module_isolated(path: &Path) -> Vec<DiscoveredPlugin> {
    // Isolate 3rd-party DLL probing via child invocation of the same executable (`--probe-plugin`)
    // when available in desktop runtime so misbehaving binaries cannot terminate the DAW UI.
    if let Ok(exe) = std::env::current_exe() {
        let exe_name = exe
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let running_under_test = exe_name.contains("deps") || exe.to_string_lossy().contains("\\deps\\");
        if !running_under_test {
            if let Ok(mut child) = Command::new(&exe)
                .arg("--probe-plugin")
                .arg(path)
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                let deadline = std::time::Instant::now() + Duration::from_secs(18);
                loop {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            if status.success() {
                                if let Some(mut out) = child.stdout.take() {
                                    let mut raw = String::new();
                                    use std::io::Read;
                                    if out.read_to_string(&mut raw).is_ok() {
                                        if let Ok(list) =
                                            serde_json::from_str::<Vec<DiscoveredPlugin>>(&raw)
                                        {
                                            return list;
                                        }
                                    }
                                }
                            }
                            break;
                        }
                        Ok(None) => {
                            if std::time::Instant::now() >= deadline {
                                let _ = child.kill();
                                let _ = child.wait();
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        Err(_) => break,
                    }
                }
            }
        }
    }

    // Direct fallback (used in unit tests or if child probe failed).
    probe_module_direct(path).unwrap_or_default()
}

/// Discovers raw `.vst3` / `.clap` binary entry files in a directory, resolving `.vst3` bundles properly.
fn collect_plugin_binaries(dir: &Path, out: &mut Vec<PathBuf>, depth: u32) {
    if depth > 4 || !dir.exists() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());

        if path.is_dir() {
            if ext.as_deref() == Some("vst3") {
                // Standard VST3 bundle folder: Foo.vst3\Contents\x86_64-win\*.vst3
                let win64_dir = path.join("Contents").join("x86_64-win");
                if win64_dir.is_dir() {
                    if let Ok(sub_entries) = fs::read_dir(&win64_dir) {
                        for sub in sub_entries.flatten() {
                            let sp = sub.path();
                            if sp.is_file()
                                && sp
                                    .extension()
                                    .and_then(|e| e.to_str())
                                    .map(|e| e.eq_ignore_ascii_case("vst3"))
                                    .unwrap_or(false)
                            {
                                out.push(sp);
                            }
                        }
                    }
                } else {
                    collect_plugin_binaries(&path, out, depth + 1);
                }
            } else {
                collect_plugin_binaries(&path, out, depth + 1);
            }
        } else if matches!(ext.as_deref(), Some("vst3") | Some("clap")) {
            out.push(path);
        }
    }
}

pub fn scan_system_plugins(extra_paths: &[String]) -> Vec<DiscoveredPlugin> {
    let mut search_dirs = Vec::new();
    #[cfg(target_os = "windows")]
    {
        search_dirs.push(PathBuf::from(r"C:\Program Files\Common Files\VST3"));
        search_dirs.push(PathBuf::from(r"C:\Program Files\Common Files\CLAP"));
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let lad = PathBuf::from(local_app_data);
            search_dirs.push(lad.join("Programs").join("Common").join("VST3"));
            search_dirs.push(lad.join("Programs").join("Common").join("CLAP"));
        }
    }
    for extra in extra_paths {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            search_dirs.push(PathBuf::from(trimmed));
        }
    }

    let mut binary_paths = Vec::new();
    let mut seen_paths = HashSet::new();
    for dir in search_dirs {
        let mut found = Vec::new();
        collect_plugin_binaries(&dir, &mut found, 0);
        for p in found {
            let key = p.to_string_lossy().to_ascii_lowercase();
            if seen_paths.insert(key) {
                binary_paths.push(p);
            }
        }
    }

    let mut cache = load_scan_cache();
    let mut cache_dirty = false;
    let mut all_plugins = Vec::new();
    let mut seen_ids = HashSet::new();

    for bin_path in binary_paths {
        let key = bin_path.to_string_lossy().to_string();
        let Some((mtime, size)) = file_signature(&bin_path) else {
            continue;
        };

        let module_plugins = match cache.modules.get(&key) {
            Some(cached)
                if cached.modified_secs == mtime
                    && cached.size_bytes == size
                    && !cached.plugins.is_empty() =>
            {
                cached.plugins.clone()
            }
            _ => {
                let probed = probe_module_isolated(&bin_path);
                if !probed.is_empty() {
                    cache.modules.insert(
                        key.clone(),
                        CachedModuleEntry {
                            path: key,
                            modified_secs: mtime,
                            size_bytes: size,
                            plugins: probed.clone(),
                        },
                    );
                    cache_dirty = true;
                }
                probed
            }
        };

        for p in module_plugins {
            if seen_ids.insert(p.id.clone()) {
                all_plugins.push(p);
            }
        }
    }

    if cache_dirty {
        save_scan_cache(&cache);
    }

    all_plugins.sort_by(|a, b| {
        a.vendor
            .to_ascii_lowercase()
            .cmp(&b.vendor.to_ascii_lowercase())
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    all_plugins
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_vst3_categories_cleanly() {
        assert_eq!(map_vst3_category("Fx|EQ", "Pro-Q 3"), "EQ");
        assert_eq!(map_vst3_category("Fx|Dynamics", "CLA-2A"), "Dynamics");
        assert_eq!(map_vst3_category("Fx|Reverb", "H-Reverb"), "Reverb/Delay");
        assert_eq!(map_vst3_category("Fx|Distortion|Tape", "J37"), "Saturation");
        assert_eq!(map_vst3_category("Fx|Mastering", "L2"), "Mastering");
        assert_eq!(map_vst3_category("Instrument|Synth", "Element"), "Synth");
    }

    #[test]
    fn probes_installed_waveshell_if_present() {
        let candidate = Path::new(r"C:\Program Files\Common Files\VST3\WaveShell1-VST3 17.2_x64.vst3");
        if !candidate.exists() {
            return;
        }
        let list = probe_module_direct(candidate).expect("WaveShell probe failed");
        assert!(
            !list.is_empty(),
            "Expected WaveShell to expose individual Waves VST3 plugins"
        );
        assert!(list.iter().all(|p| !p.uid.is_empty() && p.format == PluginFormat::Vst3));
    }
}
