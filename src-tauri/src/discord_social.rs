//! Optional official Social SDK shim, isolated on one designated callback thread.
//! No browser path, user-provided executable, or runtime feature override is accepted.

use serde::Serialize;

const UNAVAILABLE: &str = "Discord Social SDK is unavailable.";
const REJECTED: &str = "Discord activity could not be updated.";
const EXPECTED_APP_ID: &str = "1583610062252015788";
pub(crate) const LAUNCH_MARKER: &str = "--discord-studio-join";

const fn target_supported() -> bool {
    cfg!(all(windows, target_arch = "x86_64"))
}

pub(crate) fn requested() -> bool {
    target_supported()
        && crate::is_studio_beta_build()
        && option_env!("MONOLITH_BUILD_DISCORD_SOCIAL") == Some("1")
}

fn is_launch(args: impl IntoIterator<Item = std::ffi::OsString>) -> bool {
    let mut args = args.into_iter();
    args.next().as_deref() == Some(std::ffi::OsStr::new(LAUNCH_MARKER)) && args.next().is_none()
}

fn opaque(value: &str, prefix: &str) -> bool {
    value.len() == 36
        && value.strip_prefix(prefix).is_some_and(|suffix| {
            suffix
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        })
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Status {
    Waiting,
    Ready,
    Failed,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ActivityStatus {
    Idle,
    Pending,
    Published,
    Failed,
}

enum Activity {
    Generic(u8),
    Invite {
        ticket: String,
        party: String,
        occupancy: u8,
        seconds: u8,
    },
}
impl Activity {
    fn generic(occupancy: u8) -> Result<Self, String> {
        if !(1..=6).contains(&occupancy) {
            return Err(REJECTED.into());
        }
        Ok(Self::Generic(occupancy))
    }

    fn invite(ticket: String, party: String, occupancy: u8, seconds: u8) -> Result<Self, String> {
        if !opaque(&ticket, "dj1.")
            || !opaque(&party, "mp1.")
            || !(1..=5).contains(&occupancy)
            || !(1..=90).contains(&seconds)
        {
            return Err(REJECTED.into());
        }
        Ok(Self::Invite {
            ticket,
            party,
            occupancy,
            seconds,
        })
    }
}

enum Action {
    Capability,
    Begin,
    Status,
    ActivityStatus,
    Take,
    Publish(Activity),
    Clear,
    End,
}
enum Reply {
    Capability(bool),
    Status(Status),
    ActivityStatus(ActivityStatus),
    Ticket(Option<String>),
    Unit,
}

#[derive(Default)]
pub(crate) struct DiscordSocial {
    #[cfg(all(windows, target_arch = "x86_64"))]
    worker: std::sync::Mutex<Option<platform::Worker>>,
}

impl DiscordSocial {
    pub(crate) fn start(&self) {
        #[cfg(all(windows, target_arch = "x86_64"))]
        if requested() {
            if let Ok(mut worker) = self.worker.lock() {
                *worker = platform::Worker::start(is_launch(std::env::args_os().skip(1)));
            }
        }
    }

    pub(crate) async fn stop(&self) {
        #[cfg(all(windows, target_arch = "x86_64"))]
        {
            let worker = self.worker.lock().ok().and_then(|mut slot| slot.take());
            if let Some(worker) = worker {
                worker.stop().await;
            }
        }
    }

    async fn invoke(&self, action: Action) -> Result<Reply, String> {
        #[cfg(all(windows, target_arch = "x86_64"))]
        {
            let request = {
                let worker = self.worker.lock().map_err(|_| UNAVAILABLE.to_owned())?;
                worker
                    .as_ref()
                    .map(|worker| worker.enqueue(action))
                    .transpose()?
            };
            if let Some(request) = request {
                return tokio::time::timeout(platform::REQUEST_TIMEOUT, request)
                    .await
                    .map_err(|_| UNAVAILABLE.to_owned())?
                    .map_err(|_| UNAVAILABLE.to_owned())?;
            }
        }
        #[cfg(not(all(windows, target_arch = "x86_64")))]
        let _ = action;
        Err(UNAVAILABLE.into())
    }
}

fn main_only(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn get_discord_social_capability(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<bool, String> {
    main_only(&window)?;
    Ok(matches!(
        state.invoke(Action::Capability).await,
        Ok(Reply::Capability(true))
    ))
}

#[tauri::command]
pub(crate) fn is_discord_social_launch(window: tauri::WebviewWindow) -> bool {
    main_only(&window).is_ok() && requested() && is_launch(std::env::args_os().skip(1))
}

#[tauri::command]
pub(crate) async fn begin_discord_social_connect(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<(), String> {
    main_only(&window)?;
    state.invoke(Action::Begin).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn poll_discord_social_status(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<Status, String> {
    main_only(&window)?;
    match state.invoke(Action::Status).await {
        Ok(Reply::Status(status)) => Ok(status),
        _ => Ok(Status::Failed),
    }
}

#[tauri::command]
pub(crate) async fn poll_discord_social_activity_status(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<ActivityStatus, String> {
    main_only(&window)?;
    match state.invoke(Action::ActivityStatus).await {
        Ok(Reply::ActivityStatus(status)) => Ok(status),
        _ => Ok(ActivityStatus::Failed),
    }
}

#[tauri::command]
pub(crate) async fn take_discord_social_join(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<Option<String>, String> {
    main_only(&window)?;
    match state.invoke(Action::Take).await {
        Ok(Reply::Ticket(ticket)) => Ok(ticket),
        Ok(_) => Ok(None),
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub(crate) async fn set_discord_social_presence(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
    occupancy: u8,
) -> Result<(), String> {
    main_only(&window)?;
    state
        .invoke(Action::Publish(Activity::generic(occupancy)?))
        .await
        .map(|_| ())
}

#[tauri::command]
pub(crate) async fn set_discord_social_activity(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
    ticket: String,
    party_id: String,
    occupancy: u8,
    remaining_seconds: u8,
) -> Result<(), String> {
    main_only(&window)?;
    let activity = Activity::invite(ticket, party_id, occupancy, remaining_seconds)?;
    state.invoke(Action::Publish(activity)).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn clear_discord_social_activity(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<(), String> {
    main_only(&window)?;
    state.invoke(Action::Clear).await.map(|_| ())
}

#[tauri::command]
pub(crate) async fn end_discord_social_connect(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, DiscordSocial>,
) -> Result<(), String> {
    main_only(&window)?;
    state.invoke(Action::End).await.map(|_| ())
}

#[cfg(all(windows, target_arch = "x86_64"))]
mod platform {
    use super::*;
    use sha2::{Digest, Sha256};
    use std::{
        collections::VecDeque,
        ffi::{c_char, OsStr},
        fs::{File, OpenOptions},
        io::{self, Read},
        os::windows::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
        },
        path::Path,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        thread,
        time::{Duration, Instant},
    };
    use tokio::sync::oneshot;
    use windows_sys::Win32::{
        Foundation::HMODULE,
        Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_READ},
        System::LibraryLoader::{
            GetModuleHandleW, GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32,
        },
    };

    pub(super) const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
    const INTERVAL: Duration = Duration::from_millis(25);
    const CLEAR_GRACE: Duration = Duration::from_millis(400);
    const SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(750);
    const QUEUE_LIMIT: usize = 16;
    const BRIDGE_NAME: &str = "monolith_discord_social.dll";
    const RUNTIME_NAME: &str = "discord_partner_sdk.dll";

    struct Entry {
        action: Action,
        received: Instant,
        reply: oneshot::Sender<Result<Reply, String>>,
    }

    pub(super) struct Worker {
        queue: Arc<Mutex<VecDeque<Entry>>>,
        stop: Arc<AtomicBool>,
        settled: oneshot::Receiver<()>,
    }

    impl Worker {
        pub(super) fn start(cold_launch: bool) -> Option<Self> {
            let queue = Arc::new(Mutex::new(VecDeque::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let (done, settled) = oneshot::channel();
            let queue_copy = Arc::clone(&queue);
            let stop_copy = Arc::clone(&stop);
            thread::Builder::new()
                .name("discord-social".into())
                .spawn(move || {
                    drive(queue_copy, stop_copy, cold_launch);
                    let _ = done.send(());
                })
                .ok()?;
            Some(Self {
                queue,
                stop,
                settled,
            })
        }

        pub(super) fn enqueue(
            &self,
            action: Action,
        ) -> Result<oneshot::Receiver<Result<Reply, String>>, String> {
            let mut queue = self.queue.lock().map_err(|_| UNAVAILABLE.to_owned())?;
            if self.stop.load(Ordering::Acquire) {
                return Err(UNAVAILABLE.into());
            }
            // A leaving user may revoke consent even if renderer polling filled
            // the queue. Cancel pending publications so none can run after Clear.
            if matches!(action, Action::End) {
                queue.clear();
            } else if matches!(action, Action::Clear) {
                queue.retain(|entry| !matches!(entry.action, Action::Publish(_)));
                if queue.len() >= QUEUE_LIMIT {
                    queue.pop_back();
                }
            } else if queue.len() >= QUEUE_LIMIT {
                return Err(UNAVAILABLE.into());
            }
            let (reply, response) = oneshot::channel();
            queue.push_back(Entry {
                action,
                received: Instant::now(),
                reply,
            });
            Ok(response)
        }

        pub(super) async fn stop(self) {
            self.stop.store(true, Ordering::Release);
            let _ = tokio::time::timeout(SHUTDOWN_TIMEOUT, self.settled).await;
        }
    }

    type BoolFn = unsafe extern "C" fn() -> bool;
    type TickFn = unsafe extern "C" fn() -> i32;
    type PublishFn =
        unsafe extern "C" fn(*const c_char, usize, *const c_char, usize, i32, i32) -> bool;
    type TakeFn = unsafe extern "C" fn(*mut c_char, usize) -> usize;
    type VoidFn = unsafe extern "C" fn();

    struct Api {
        // Keep the module resident until process exit. Discord callback work
        // may outlive an SDK Client teardown; do not unload library code.
        _module: HMODULE,
        _runtime: HMODULE,
        prepare: BoolFn,
        begin: BoolFn,
        tick: TickFn,
        publish: PublishFn,
        take: TakeFn,
        activity_status: TickFn,
        clear: VoidFn,
        end: VoidFn,
    }

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    fn no_reparse_dir(path: &Path) -> bool {
        std::fs::symlink_metadata(path)
            .is_ok_and(|m| m.is_dir() && (m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) == 0)
    }

    fn verify_file(path: &Path, expected: &str, max: u64) -> Option<File> {
        if expected.len() != 64
            || !expected
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        {
            return None;
        }
        let meta = std::fs::symlink_metadata(path).ok()?;
        if !meta.is_file()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || !(1..=max).contains(&meta.len())
        {
            return None;
        }
        let mut handle = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(path)
            .ok()?;
        let opened = handle.metadata().ok()?;
        if opened.len() != meta.len()
            || (opened.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            return None;
        }
        let mut hasher = Sha256::new();
        let hashed = io::copy(
            &mut (&mut handle).take(max + 1),
            &mut HashWriter(&mut hasher),
        )
        .ok()?;
        let hex = b"0123456789abcdef";
        let expected = expected.as_bytes();
        let digest_matches = hasher.finalize().iter().enumerate().all(|(i, byte)| {
            expected[2 * i] == hex[(byte >> 4) as usize]
                && expected[2 * i + 1] == hex[(byte & 15) as usize]
        });
        (hashed == opened.len() && digest_matches).then_some(handle)
    }

    struct HashWriter<'a>(&'a mut Sha256);
    impl io::Write for HashWriter<'_> {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.update(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl Api {
        fn load() -> Option<Self> {
            if option_env!("MONOLITH_DISCORD_APPLICATION_ID")? != EXPECTED_APP_ID {
                return None;
            }
            let exe = std::env::current_exe().ok()?;
            let dir = exe.parent()?.join("discord-social");
            if !dir.is_absolute() || !no_reparse_dir(&dir) {
                return None;
            }
            let bridge = dir.join(BRIDGE_NAME);
            let runtime = dir.join(RUNTIME_NAME);
            let _bridge_guard = verify_file(
                &bridge,
                option_env!("MONOLITH_DISCORD_BRIDGE_SHA256")?,
                8 * 1024 * 1024,
            )?;
            let _runtime_guard = verify_file(
                &runtime,
                option_env!("MONOLITH_DISCORD_RUNTIME_SHA256")?,
                64 * 1024 * 1024,
            )?;
            // Load the pinned vendor runtime by absolute path FIRST; then
            // the shim can resolve its already-loaded import by basename.
            // Restrict every other import to System32 (not neighbor files,
            // CWD, PATH, or a renderer-provided path).
            unsafe {
                if !GetModuleHandleW(wide(OsStr::new(RUNTIME_NAME)).as_ptr()).is_null()
                    || !GetModuleHandleW(wide(OsStr::new(BRIDGE_NAME)).as_ptr()).is_null()
                {
                    return None;
                }
                let vendor = LoadLibraryExW(
                    wide(runtime.as_os_str()).as_ptr(),
                    std::ptr::null_mut(),
                    LOAD_LIBRARY_SEARCH_SYSTEM32,
                );
                if vendor.is_null() {
                    return None;
                }
                let module = LoadLibraryExW(
                    wide(bridge.as_os_str()).as_ptr(),
                    std::ptr::null_mut(),
                    LOAD_LIBRARY_SEARCH_SYSTEM32,
                );
                if module.is_null() {
                    return None;
                }
                macro_rules! symbol {
                    ($name:literal, $type:ty) => {{
                        let address = GetProcAddress(module, concat!($name, "\0").as_ptr())?;
                        std::mem::transmute::<_, $type>(address)
                    }};
                }
                Some(Self {
                    _module: module,
                    _runtime: vendor,
                    prepare: symbol!("MonolithDiscordPrepareV1", BoolFn),
                    begin: symbol!("MonolithDiscordBeginV1", BoolFn),
                    tick: symbol!("MonolithDiscordTickV1", TickFn),
                    publish: symbol!("MonolithDiscordPublishV1", PublishFn),
                    take: symbol!("MonolithDiscordTakeV1", TakeFn),
                    activity_status: symbol!("MonolithDiscordActivityStatusV1", TickFn),
                    clear: symbol!("MonolithDiscordClearV1", VoidFn),
                    end: symbol!("MonolithDiscordEndV1", VoidFn),
                })
            }
        }

        fn publish(&self, activity: Activity, elapsed: Duration) -> bool {
            unsafe {
                match activity {
                    Activity::Generic(occupancy) => (self.publish)(
                        std::ptr::null(),
                        0,
                        std::ptr::null(),
                        0,
                        occupancy.into(),
                        0,
                    ),
                    Activity::Invite {
                        ticket,
                        party,
                        occupancy,
                        seconds,
                    } => {
                        // Take elapsed time into account; queuing never extends an invite.
                        let remaining = Duration::from_secs(seconds.into())
                            .saturating_sub(elapsed)
                            .as_secs() as i32;
                        remaining > 0
                            && (self.publish)(
                                party.as_ptr().cast(),
                                party.len(),
                                ticket.as_ptr().cast(),
                                ticket.len(),
                                occupancy.into(),
                                remaining,
                            )
                    }
                }
            }
        }

        fn take(&self) -> Option<String> {
            let mut bytes = [0u8; 36];
            let len = unsafe { (self.take)(bytes.as_mut_ptr().cast(), bytes.len()) };
            if len != bytes.len() {
                return None;
            }
            let value = std::str::from_utf8(&bytes).ok()?;
            opaque(value, "dj1.").then(|| value.to_owned())
        }
    }

    fn drive(queue: Arc<Mutex<VecDeque<Entry>>>, stop: Arc<AtomicBool>, cold_launch: bool) {
        let api = Api::load();
        let mut cold_prepared = api
            .as_ref()
            .is_some_and(|api| cold_launch && unsafe { (api.prepare)() });
        let mut opted_in = false;
        let mut status = if api.is_some() {
            Status::Waiting
        } else {
            Status::Failed
        };
        while !stop.load(Ordering::Acquire) {
            // A bounded batch yields to SDK callbacks even if the renderer polls.
            for _ in 0..QUEUE_LIMIT {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                let entry = queue.lock().ok().and_then(|mut q| q.pop_front());
                let Some(Entry {
                    action,
                    received,
                    reply,
                }) = entry
                else {
                    break;
                };
                if (received.elapsed() >= REQUEST_TIMEOUT || reply.is_closed())
                    && !matches!(action, Action::Clear | Action::End)
                {
                    continue;
                }
                let result = match (action, &api) {
                    (Action::Capability, api) => Ok(Reply::Capability(api.is_some())),
                    (Action::Status, _) => Ok(Reply::Status(status)),
                    (Action::ActivityStatus, Some(api)) => {
                        let result = if opted_in {
                            match unsafe { (api.activity_status)() } {
                                0 => ActivityStatus::Idle,
                                1 => ActivityStatus::Pending,
                                2 => ActivityStatus::Published,
                                _ => ActivityStatus::Failed,
                            }
                        } else {
                            ActivityStatus::Idle
                        };
                        Ok(Reply::ActivityStatus(result))
                    }
                    (Action::Take, api) => Ok(Reply::Ticket(
                        api.as_ref()
                            .filter(|_| opted_in && matches!(status, Status::Ready))
                            .and_then(Api::take),
                    )),
                    (Action::Begin, Some(api)) => {
                        if opted_in && !matches!(status, Status::Failed) {
                            Ok(Reply::Unit)
                        } else if unsafe { (api.begin)() } {
                            status = Status::Waiting;
                            opted_in = true;
                            Ok(Reply::Unit)
                        } else {
                            status = Status::Failed;
                            opted_in = false;
                            Err(UNAVAILABLE.into())
                        }
                    }
                    (Action::Publish(activity), Some(api))
                        if opted_in && matches!(status, Status::Ready) =>
                    {
                        if api.publish(activity, received.elapsed()) {
                            Ok(Reply::Unit)
                        } else {
                            Err(REJECTED.into())
                        }
                    }
                    (Action::Clear, Some(api)) => {
                        unsafe {
                            (api.clear)();
                        }
                        Ok(Reply::Unit)
                    }
                    (Action::End, Some(api)) => {
                        cold_prepared = false;
                        opted_in = false;
                        unsafe {
                            (api.clear)();
                        }
                        if matches!(status, Status::Ready) {
                            // Keep callbacks alive long enough to attempt the
                            // SDK's asynchronous clear before tearing down. Do
                            // not acknowledge End until a new Begin can start.
                            let until = Instant::now() + CLEAR_GRACE;
                            while Instant::now() < until && !stop.load(Ordering::Acquire) {
                                unsafe {
                                    (api.tick)();
                                }
                                thread::sleep(INTERVAL);
                            }
                        }
                        // No grace when authorizing: do not exchange tokens
                        // after consent was withdrawn.
                        unsafe {
                            (api.end)();
                        }
                        status = Status::Waiting;
                        Ok(Reply::Unit)
                    }
                    (Action::Clear | Action::End, None) => Ok(Reply::Unit),
                    _ => Err(UNAVAILABLE.into()),
                };
                let _ = reply.send(result);
            }
            if let Some(api) = &api {
                if !stop.load(Ordering::Acquire) && (opted_in || cold_prepared) {
                    let tick = unsafe { (api.tick)() };
                    if opted_in {
                        status = match tick {
                            1 => Status::Ready,
                            0 => Status::Waiting,
                            _ => Status::Failed,
                        };
                    }
                }
            }
            thread::sleep(INTERVAL);
        }
        if let Some(api) = api {
            unsafe {
                (api.clear)();
            }
            if matches!(status, Status::Ready) {
                let until = Instant::now() + CLEAR_GRACE;
                while Instant::now() < until {
                    unsafe {
                        (api.tick)();
                    }
                    thread::sleep(INTERVAL);
                }
            }
            unsafe {
                (api.end)();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_marker_is_not_invite_or_arbitrary_launch_input() {
        assert!(is_launch([LAUNCH_MARKER.into()]));
        assert!(!is_launch([LAUNCH_MARKER.into(), "extra".into()]));
        assert!(!is_launch([format!("{LAUNCH_MARKER}=dj1.abcd").into()]));
        assert!(!is_launch(["monolith-studio://join/#session=x".into()]));
        assert!(!is_launch(["monolith-studio://discord-join/".into()]));
        assert!(!is_launch(["--Discord-studio-join".into()]));
        assert!(!is_launch([" --discord-studio-join".into()]));
        assert!(!is_launch(["https://example.com/".into()]));
    }

    #[test]
    fn mode_and_ticket_bounds() {
        let ticket = format!("dj1.{}", "a_".repeat(16));
        let party = format!("mp1.{}", "a-".repeat(16));
        assert!(Activity::generic(0).is_err());
        assert!(Activity::generic(6).is_ok());
        assert!(Activity::generic(7).is_err());
        assert!(Activity::invite(ticket.clone(), party.clone(), 1, 90).is_ok());
        assert!(Activity::invite(ticket.clone(), party.clone(), 6, 90).is_err());
        assert!(Activity::invite(ticket.clone(), party.clone(), 1, 0).is_err());
        assert!(Activity::invite(ticket.clone(), party.clone(), 1, 91).is_err());
        assert!(Activity::invite(ticket.clone(), ticket.clone(), 1, 1).is_err());
        assert!(Activity::invite("real-room-code".into(), party.clone(), 1, 1).is_err());
        assert!(Activity::invite(ticket + "\n", party, 1, 1).is_err());
    }
}
