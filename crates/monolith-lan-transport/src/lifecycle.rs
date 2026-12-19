//! Offline-by-default Studio Link worker. Tauri must register nothing until
//! the platform/device matrix and application strict payload gates are proven.
#![cfg_attr(not(any(windows, target_os = "android", test)), allow(dead_code))]
use crate::{denied, stopped, DialControl, PairingCode, PendingGuest, PendingHost, Session};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::VecDeque,
    io,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender, TryRecvError, TrySendError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

#[cfg(all(feature = "physical-device-qa", not(debug_assertions)))]
compile_error!("The physical-device-qa transport is restricted to debug tester artifacts.");

const VERIFIED_NATIVE_PLATFORM: bool = false;
const OUTBOUND_LIMIT: usize = 16;
const EVENT_LIMIT: usize = 64;
const EVENT_BYTES: usize = 1024 * 1024;
const PAGE_EVENTS: usize = 12;
const PAGE_BYTES: usize = 128 * 1024;
const PAYLOAD_BYTES: usize = 60 * 1024;
const TICK: Duration = Duration::from_millis(25);
const APPROVAL_LIMIT: Duration = Duration::from_secs(30);
const HOST_LIMIT: Duration = Duration::from_secs(90);

struct SizeLimit {
    remaining: usize,
}
impl io::Write for SizeLimit {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.remaining = self.remaining.checked_sub(bytes.len()).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Studio Link payload exceeds its bound",
            )
        })?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn encoded_size(value: &impl Serialize, limit: usize) -> io::Result<usize> {
    let mut counter = SizeLimit { remaining: limit };
    serde_json::to_writer(&mut counter, value).map_err(|_| denied())?;
    Ok(limit - counter.remaining)
}

pub type RunId = u64;
type CheckPayload = dyn Fn(LinkRole, Direction, &Value) -> bool + Send + Sync;
type Close = Box<dyn FnOnce() + Send>;
type TryAccept = Box<dyn FnMut() -> io::Result<Option<PendingHost>> + Send>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LinkRole {
    Host,
    Guest,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Inbound,
    Outbound,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Phase {
    Starting,
    WaitingForGuest,
    AwaitingApproval,
    Paired,
    Stopped,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopReason {
    User,
    AppClosing,
    LinkClosed,
    SlowConsumer,
    ProtocolRejected,
    TimedOut,
    AdapterFailed,
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Event {
    #[serde(rename = "host-ready")]
    HostReady,
    #[serde(rename = "pair-request")]
    PairRequest {
        #[serde(rename = "peerId")]
        peer_id: u64,
        #[serde(rename = "deviceName")]
        device_name: String,
    },
    WaitingForApproval,
    Paired,
    Payload {
        payload: Value,
    },
}
#[derive(Clone, Debug, Serialize)]
pub struct LoggedEvent {
    pub seq: u64,
    #[serde(flatten)]
    pub event: Event,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PollBatch {
    pub run_id: RunId,
    pub phase: Phase,
    pub events: Vec<LoggedEvent>,
    pub next_seq: u64,
    pub terminal: Option<StopReason>,
    pub must_reset: bool,
}
pub struct HostLaunch {
    pub run_id: RunId,
    // This one-use private result is not part of the renderer event log; do
    // not store the code in application telemetry, logs, or presence.
    offer: Receiver<PairingCode>,
    run: Arc<Run>,
    delivered: bool,
}
impl HostLaunch {
    pub fn into_offer(mut self, wait: Duration) -> io::Result<PairingCode> {
        let code = self.offer.recv_timeout(wait).map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => io::Error::from(io::ErrorKind::TimedOut),
            mpsc::RecvTimeoutError::Disconnected => stopped(),
        })?;
        self.run.cancel.live()?;
        self.delivered = true;
        Ok(code)
    }
}
impl Drop for HostLaunch {
    fn drop(&mut self) {
        if !self.delivered {
            self.run.stop(StopReason::User, true);
        }
    }
}

struct Cancel {
    stopped: AtomicBool,
    close: Mutex<Option<Close>>,
}
impl Cancel {
    fn new() -> Self {
        Self {
            stopped: AtomicBool::new(false),
            close: Mutex::new(None),
        }
    }
    fn live(&self) -> io::Result<()> {
        if self.stopped.load(Ordering::Acquire) {
            Err(stopped())
        } else {
            Ok(())
        }
    }
    fn arm(&self, close: Close) -> io::Result<()> {
        let mut slot = self.close.lock().map_err(|_| stopped())?;
        if self.live().is_err() || slot.is_some() {
            drop(slot);
            close();
            return Err(stopped());
        }
        *slot = Some(close);
        Ok(())
    }
    fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        let close = self.close.lock().ok().and_then(|mut slot| slot.take());
        if let Some(close) = close {
            close();
        }
    }
}

enum Command {
    Approve(u64),
    Payload(Value),
}
struct EventLog {
    phase: Phase,
    recorded: VecDeque<(LoggedEvent, usize)>,
    floor: u64,
    offered: u64,
    seq: u64,
    bytes: usize,
    expected_approval: Option<u64>,
    terminal: Option<StopReason>,
    must_reset: bool,
}
impl EventLog {
    fn new() -> Self {
        Self {
            phase: Phase::Starting,
            recorded: VecDeque::new(),
            floor: 0,
            offered: 0,
            seq: 0,
            bytes: 0,
            expected_approval: None,
            terminal: None,
            must_reset: false,
        }
    }
    fn record(&mut self, event: Event) -> io::Result<()> {
        let seq = self.seq.checked_add(1).ok_or_else(stopped)?;
        let item = LoggedEvent { seq, event };
        let bytes = encoded_size(&item, PAGE_BYTES)?;
        if self.recorded.len() >= EVENT_LIMIT || self.bytes.saturating_add(bytes) > EVENT_BYTES {
            return Err(io::ErrorKind::OutOfMemory.into());
        }
        self.seq = seq;
        self.bytes += bytes;
        self.recorded.push_back((item, bytes));
        Ok(())
    }
    fn drain_acked(&mut self, through: u64) {
        while self
            .recorded
            .front()
            .is_some_and(|(item, _)| item.seq <= through)
        {
            if let Some((_, bytes)) = self.recorded.pop_front() {
                self.bytes -= bytes;
            }
        }
        self.floor = through;
    }
    fn poll(&mut self, run_id: RunId, after: u64) -> io::Result<PollBatch> {
        if self.must_reset {
            return Ok(PollBatch {
                run_id,
                phase: self.phase,
                events: vec![],
                next_seq: self.seq,
                terminal: self.terminal,
                must_reset: true,
            });
        }
        if after < self.floor || after > self.offered {
            return Err(denied());
        }
        self.drain_acked(after);
        let mut budget = PAGE_BYTES;
        let mut next_seq = after;
        let mut events = vec![];
        for (item, bytes) in self.recorded.iter().take(PAGE_EVENTS) {
            if *bytes > budget {
                break;
            }
            budget -= *bytes;
            events.push(item.clone());
            next_seq = item.seq;
        }
        self.offered = self.offered.max(next_seq);
        Ok(PollBatch {
            run_id,
            phase: self.phase,
            events,
            next_seq,
            terminal: self.terminal,
            must_reset: false,
        })
    }
}

struct Run {
    id: RunId,
    role: LinkRole,
    cancel: Cancel,
    finished: AtomicBool,
    log: Mutex<EventLog>,
    commands: SyncSender<Command>,
    #[cfg(all(windows, feature = "windows-discovery-dryrun-qa", debug_assertions))]
    discovery_plan_host: Mutex<Option<crate::windows::discovery_plan::ExistingHost>>,
    validate: Arc<CheckPayload>,
}
impl Run {
    fn event(&self, phase: Phase, event: Event, required_approval: Option<u64>) -> io::Result<()> {
        let result = {
            let mut log = self.log.lock().map_err(|_| stopped())?;
            self.cancel.live()?;
            if log.phase == Phase::Stopped {
                return Err(stopped());
            }
            match log.record(event) {
                Ok(()) => {
                    log.phase = phase;
                    log.expected_approval = required_approval;
                    Ok(())
                }
                Err(error) => Err(error),
            }
        };
        if result.is_err() {
            self.stop(StopReason::SlowConsumer, true);
        }
        result
    }
    fn stop(&self, reason: StopReason, must_reset: bool) {
        if let Ok(mut log) = self.log.lock() {
            if log.terminal.is_none() {
                log.phase = Phase::Stopped;
                log.expected_approval = None;
                log.terminal = Some(reason);
            }
            // Do not deliver queued remote edits after revocation or to a
            // reader that lost its exact acknowledged sequence.
            log.recorded.clear();
            log.bytes = 0;
            log.floor = log.seq;
            log.must_reset |= must_reset || log.seq != 0;
        }
        self.cancel.stop();
    }
    fn enqueue(&self, cmd: Command) -> io::Result<()> {
        self.cancel.live()?;
        match self.commands.try_send(cmd) {
            Ok(()) => Ok(()),
            Err(TrySendError::Disconnected(_)) => Err(stopped()),
            Err(TrySendError::Full(_)) => {
                self.stop(StopReason::SlowConsumer, true);
                Err(stopped())
            }
        }
    }
    fn validate_payload(&self, d: Direction, value: &Value) -> bool {
        value.is_object()
            && encoded_size(value, PAYLOAD_BYTES).is_ok()
            && (self.validate)(self.role, d, value)
    }
}
struct Completion(Arc<Run>);
impl Drop for Completion {
    fn drop(&mut self) {
        self.0.stop(StopReason::LinkClosed, true);
        self.0.finished.store(true, Ordering::Release);
    }
}

pub struct StudioLink {
    verified: bool,
    closing: AtomicBool,
    next_run: AtomicU64,
    current: Mutex<Option<Arc<Run>>>,
    validate: Arc<CheckPayload>,
}
impl StudioLink {
    /// Startup only; `validate` must enforce the strict session/command schema
    /// and privacy rules. This never enables a native platform by itself.
    pub fn new(
        validate: impl Fn(LinkRole, Direction, &Value) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self::configured(
            VERIFIED_NATIVE_PLATFORM && cfg!(any(windows, target_os = "android")),
            validate,
        )
    }
    /// Separate debug artifacts only. This selects the same driver and
    /// safety checks as the normal actor; only the QA capability differs.
    #[cfg(feature = "physical-device-qa")]
    pub fn new_physical_qa(
        validate: impl Fn(LinkRole, Direction, &Value) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self::configured(cfg!(any(windows, target_os = "android")), validate)
    }

    fn configured(
        verified: bool,
        validate: impl Fn(LinkRole, Direction, &Value) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            verified,
            closing: AtomicBool::new(false),
            next_run: AtomicU64::new(1),
            current: Mutex::new(None),
            validate: Arc::new(validate),
        }
    }
    pub fn capability(&self) -> bool {
        self.verified
    }
    fn reserve(&self, role: LinkRole) -> io::Result<(Arc<Run>, Receiver<Command>)> {
        if !self.verified {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "Studio Link is not enabled",
            ));
        }
        let mut current = self.current.lock().map_err(|_| stopped())?;
        if self.closing.load(Ordering::Acquire) {
            return Err(stopped());
        }
        if current
            .as_ref()
            .is_some_and(|run| !run.finished.load(Ordering::Acquire))
        {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "Stop the active Studio Link first",
            ));
        }
        // The current-run lock serializes generation reservation. Keep IDs
        // inside JavaScript's exact integer range for a later IPC adapter.
        let id = self.next_run.load(Ordering::Relaxed);
        if id >= (1 << 53) - 1 {
            return Err(stopped());
        }
        self.next_run.store(id + 1, Ordering::Relaxed);
        let (tx, rx) = mpsc::sync_channel(OUTBOUND_LIMIT);
        let run = Arc::new(Run {
            id,
            role,
            cancel: Cancel::new(),
            finished: AtomicBool::new(false),
            log: Mutex::new(EventLog::new()),
            commands: tx,
            #[cfg(all(windows, feature = "windows-discovery-dryrun-qa", debug_assertions))]
            discovery_plan_host: Mutex::new(None),
            validate: self.validate.clone(),
        });
        *current = Some(run.clone());
        Ok((run, rx))
    }
    fn active(&self, run_id: RunId) -> io::Result<Arc<Run>> {
        self.current
            .lock()
            .map_err(|_| stopped())?
            .as_ref()
            .filter(|run| run.id == run_id)
            .cloned()
            .ok_or_else(stopped)
    }
    pub fn poll(&self, run_id: RunId, after_seq: u64) -> io::Result<PollBatch> {
        let run = self.active(run_id)?;
        let result = run
            .log
            .lock()
            .map_err(|_| stopped())?
            .poll(run_id, after_seq);
        if result.is_err() {
            run.stop(StopReason::SlowConsumer, true);
        }
        result
    }
    pub fn approve(&self, run_id: RunId, peer_id: u64) -> io::Result<()> {
        let run = self.active(run_id)?;
        if run.role != LinkRole::Host {
            return Err(denied());
        }
        {
            let mut log = run.log.lock().map_err(|_| stopped())?;
            if log.phase != Phase::AwaitingApproval || log.expected_approval != Some(peer_id) {
                return Err(denied());
            }
            log.expected_approval = None;
        }
        run.enqueue(Command::Approve(peer_id))
    }
    pub fn send(&self, run_id: RunId, payload: Value) -> io::Result<()> {
        let run = self.active(run_id)?;
        if run.log.lock().map_err(|_| stopped())?.phase != Phase::Paired {
            return Err(denied());
        }
        if !run.validate_payload(Direction::Outbound, &payload) {
            return Err(denied());
        }
        run.enqueue(Command::Payload(payload))
    }
    pub fn stop(&self, run_id: RunId) -> io::Result<()> {
        self.active(run_id)?.stop(StopReason::User, true);
        Ok(())
    }
    /// Suspend without closing this registry for the rest of the process.
    /// A later foreground session must pair from scratch.
    pub fn stop_active(&self) {
        if let Ok(current) = self.current.lock() {
            if let Some(run) = current.as_ref() {
                run.stop(StopReason::User, true);
            }
        }
    }
    pub fn app_closing(&self) {
        self.closing.store(true, Ordering::Release);
        if let Ok(current) = self.current.lock() {
            if let Some(run) = current.as_ref() {
                run.stop(StopReason::AppClosing, true);
            }
        }
    }

    #[cfg(windows)]
    pub fn start_windows_host(&self, selected_native_id: String) -> io::Result<HostLaunch> {
        self.start_host(move |_run| {
            let adapter = crate::windows::select(&selected_native_id)?;
            let (host, code) = adapter.start()?;
            let host = Arc::new(host);
            #[cfg(all(windows, feature = "windows-discovery-dryrun-qa", debug_assertions))]
            if let (Some(proof), Ok(mut slot)) = (
                crate::windows::discovery_plan::ExistingHost::new(&host),
                _run.discovery_plan_host.lock(),
            ) {
                *slot = Some(proof);
            }
            let stop = host.clone();
            Ok((
                code,
                Box::new(move || host.try_accept()),
                Box::new(move || stop.stop()),
            ))
        })
    }

    /// Private debug QA only: read the DNS-SD plan for an already bound
    /// manual listener. No start, advertisement, peer query, or code reveal.
    /// There is no renderer or Tauri command entry point for this harness.
    #[cfg(all(windows, feature = "windows-discovery-dryrun-qa", debug_assertions))]
    pub fn inspect_existing_windows_host_plan(
        &self,
        run_id: RunId,
        private_qa_profile: &str,
        explicitly_inspected: bool,
        temporary_project_generation: Option<std::num::NonZeroU64>,
    ) -> io::Result<crate::WindowsDiscoveryPlan> {
        use crate::windows::discovery_plan::allow_inspection;
        allow_inspection(private_qa_profile, explicitly_inspected, self.capability(), temporary_project_generation)?;
        let run = self.active(run_id)?;
        let waiting = || -> io::Result<()> {
            run.cancel.live()?;
            if self.closing.load(Ordering::Acquire)
                || run.role != LinkRole::Host
                || run.log.lock().map_err(|_| stopped())?.phase != Phase::WaitingForGuest {
                return Err(denied());
            }
            Ok(())
        };
        waiting()?;
        let existing = run.discovery_plan_host.lock().map_err(|_| stopped())?.clone().ok_or_else(stopped)?;
        let plan = existing.describe(run.id, temporary_project_generation.ok_or_else(denied)?)?;
        waiting()?;
        Ok(plan)
    }

    #[cfg(target_os = "android")]
    pub fn start_android_guest(
        &self,
        raw_code: String,
        device_name: String,
        query_native_wifi: impl Fn(std::net::Ipv4Addr) -> io::Result<crate::android::WifiRoute>
            + Send
            + 'static,
    ) -> io::Result<RunId> {
        if !self.capability() {
            return Err(io::ErrorKind::Unsupported.into());
        }
        let code = PairingCode::parse(&raw_code)?;
        self.start_guest(move |dial| {
            let peer = *code.address().ip();
            let wifi = query_native_wifi(peer)?;
            let (pending, monitor) =
                wifi.connect_monitored_controlled(dial, &code, &device_name, move || {
                    query_native_wifi(peer)
                })?;
            Ok((pending, Box::new(monitor)))
        })
    }

    fn start_host(
        &self,
        bind: impl FnOnce(&Run) -> io::Result<(PairingCode, TryAccept, Close)> + Send + 'static,
    ) -> io::Result<HostLaunch> {
        let (run, commands) = self.reserve(LinkRole::Host)?;
        let (tx, offer) = mpsc::sync_channel(1);
        let run_id = run.id;
        launch(run.clone(), move |run| {
            run.cancel.live()?;
            let (code, mut accept, close) =
                bind(&run).inspect_err(|_| run.stop(StopReason::AdapterFailed, true))?;
            run.cancel.arm(close)?;
            run.event(Phase::WaitingForGuest, Event::HostReady, None)?;
            tx.send(code).map_err(|_| stopped())?;
            let deadline = Instant::now() + HOST_LIMIT;
            let pending = loop {
                run.cancel.live()?;
                if Instant::now() >= deadline {
                    run.stop(StopReason::TimedOut, true);
                    return Err(stopped());
                }
                match accept() {
                    Ok(Some(request)) => break request,
                    Ok(None) => (),
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::PermissionDenied
                                | io::ErrorKind::InvalidData
                                | io::ErrorKind::TimedOut
                                | io::ErrorKind::ConnectionAborted
                                | io::ErrorKind::ConnectionReset
                                | io::ErrorKind::UnexpectedEof
                                | io::ErrorKind::NotConnected
                                | io::ErrorKind::WouldBlock
                        ) =>
                    {
                        ()
                    }
                    Err(error) => return Err(error),
                }
                thread::sleep(TICK);
            };
            let peer_id = run.id;
            run.event(
                Phase::AwaitingApproval,
                Event::PairRequest {
                    peer_id,
                    device_name: pending.device_name().to_owned(),
                },
                Some(peer_id),
            )?;
            let deadline = Instant::now() + APPROVAL_LIMIT;
            loop {
                run.cancel.live()?;
                if Instant::now() >= deadline {
                    run.stop(StopReason::TimedOut, true);
                    return Err(stopped());
                }
                match commands.recv_timeout(TICK) {
                    Ok(Command::Approve(id)) if id == peer_id => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => (),
                    _ => return Err(denied()),
                }
            }
            run.cancel.live()?;
            pump(run, pending.approve()?, commands)
        })?;
        Ok(HostLaunch {
            run_id,
            offer,
            run,
            delivered: false,
        })
    }

    fn start_guest(
        &self,
        connect: impl FnOnce(&DialControl) -> io::Result<(PendingGuest, Box<dyn Send>)> + Send + 'static,
    ) -> io::Result<RunId> {
        let (run, commands) = self.reserve(LinkRole::Guest)?;
        let id = run.id;
        launch(run, move |run| {
            let dial = DialControl::new();
            let cancel = dial.clone();
            run.cancel.arm(Box::new(move || cancel.cancel()))?;
            let (pending, _monitor) =
                connect(&dial).inspect_err(|_| run.stop(StopReason::AdapterFailed, true))?;
            run.event(Phase::AwaitingApproval, Event::WaitingForApproval, None)?;
            let session = pending.finish()?;
            pump(run, session, commands)
        })?;
        Ok(id)
    }
}
impl Drop for StudioLink {
    fn drop(&mut self) {
        self.app_closing();
    }
}

fn launch(
    run: Arc<Run>,
    worker: impl FnOnce(&Arc<Run>) -> io::Result<()> + Send + 'static,
) -> io::Result<()> {
    let done = run.clone();
    thread::Builder::new()
        .name(format!("MONOLITH Studio Link {}", run.id))
        .spawn(move || {
            let _finished = Completion(run.clone());
            let _ = worker(&run);
        })
        .map(|_| ())
        .inspect_err(|_| {
            done.stop(StopReason::AdapterFailed, true);
            done.finished.store(true, Ordering::Release);
        })
}

fn pump(run: &Arc<Run>, mut session: Session, commands: Receiver<Command>) -> io::Result<()> {
    run.event(Phase::Paired, Event::Paired, None)?;
    loop {
        run.cancel.live()?;
        for _ in 0..4 {
            match commands.try_recv() {
                Ok(Command::Payload(payload)) => {
                    run.cancel.live()?;
                    session.send(payload)?;
                }
                Err(TryRecvError::Empty) => break,
                _ => return Err(stopped()),
            }
        }
        if let Some(payload) = session.try_receive(TICK)? {
            if !run.validate_payload(Direction::Inbound, &payload) {
                run.stop(StopReason::ProtocolRejected, true);
                return Err(denied());
            }
            run.event(Phase::Paired, Event::Payload { payload }, None)?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, PrivateInterface};
    use serde_json::json;
    use std::net::{Ipv4Addr, TcpStream};

    fn iface(n: u8) -> PrivateInterface {
        PrivateInterface::check(Ipv4Addr::new(127, 51, 2, n), 24, true).unwrap()
    }
    fn any(_: LinkRole, _: Direction, _: &Value) -> bool {
        true
    }
    fn start(host: &StudioLink) -> (RunId, PairingCode) {
        let launch = host
            .start_host(move |_| {
                let (host, code) = Host::start(iface(1))?;
                let host = Arc::new(host);
                let stop = host.clone();
                Ok((
                    code,
                    Box::new(move || host.try_accept()),
                    Box::new(move || stop.stop()),
                ))
            })
            .unwrap();
        (
            launch.run_id,
            launch.into_offer(Duration::from_secs(2)).unwrap(),
        )
    }
    fn join(client: &StudioLink, code: PairingCode) -> RunId {
        client
            .start_guest(move |dial| {
                Ok((
                    dial.connect(iface(2), &code, "Fold Fixture", |_| Ok(()))?,
                    Box::new(()),
                ))
            })
            .unwrap()
    }
    fn wait<T>(mut check: impl FnMut() -> Option<T>) -> T {
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if let Some(result) = check() {
                return result;
            }
            assert!(Instant::now() < deadline, "worker state did not converge");
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn phase(link: &StudioLink, run: RunId, want: Phase) -> PollBatch {
        wait(|| {
            let data = link.poll(run, 0).unwrap();
            (data.phase == want).then_some(data)
        })
    }
    fn paired(host: &StudioLink, guest: &StudioLink) -> (RunId, RunId) {
        let (a, code) = start(host);
        let b = join(guest, code);
        let approval = phase(host, a, Phase::AwaitingApproval);
        assert!(host.send(a, json!({"early":true})).is_err());
        assert!(host.approve(a, a + 1).is_err());
        assert!(guest.approve(b, b).is_err());
        assert!(approval.events.iter().any(|entry| matches!(&entry.event,
            Event::PairRequest {peer_id,device_name} if *peer_id == a && device_name == "Fold Fixture")));
        host.approve(a, a).unwrap();
        assert!(host.approve(a, a).is_err());
        phase(host, a, Phase::Paired);
        phase(guest, b, Phase::Paired);
        (a, b)
    }

    #[test]
    fn disabled_constructor_never_calls_adapter_or_opens_listener() {
        let actor = StudioLink::new(any);
        assert!(!actor.capability());
        assert!(actor
            .start_host(|_| panic!("disabled adapter called"))
            .is_err());
        assert!(actor
            .start_guest(|_| panic!("disabled dial requested"))
            .is_err());
    }
    #[test]
    fn actual_pump_exchanges_objects_and_idle_does_not_close() {
        let host = StudioLink::configured(true, any);
        let guest = StudioLink::configured(true, any);
        let (a, b) = paired(&host, &guest);
        thread::sleep(Duration::from_millis(320));
        host.send(a, json!({"version":1,"type":"session","revision":2}))
            .unwrap();
        guest
            .send(b, json!({"version":1,"type":"command","kind":"mute"}))
            .unwrap();
        wait(|| {
            host.poll(a, 0)
                .ok()?
                .events
                .into_iter()
                .any(|e| matches!(e.event, Event::Payload {payload} if payload["type"]=="command"))
                .then_some(())
        });
        wait(|| {
            guest
                .poll(b, 0)
                .ok()?
                .events
                .into_iter()
                .any(|e| matches!(e.event, Event::Payload {payload} if payload["type"]=="session"))
                .then_some(())
        });
        let snapshot = guest.poll(b, 0).unwrap();
        assert_eq!(
            snapshot.next_seq,
            guest.poll(b, 0).unwrap().next_seq,
            "unacked event can replay safely"
        );
        assert!(guest.poll(b, snapshot.next_seq).unwrap().events.is_empty());
        assert!(
            guest.poll(b, 0).is_err(),
            "acknowledged older cursor fail closes"
        );
        let ended = phase(&guest, b, Phase::Stopped);
        assert_eq!(ended.terminal, Some(StopReason::SlowConsumer));
        assert!(ended.must_reset && ended.events.is_empty());
        assert!(phase(&host, a, Phase::Stopped).events.is_empty());
    }
    #[test]
    fn app_close_rejects_new_runs_and_closes_pending_sockets() {
        let host = StudioLink::configured(true, any);
        let guest = StudioLink::configured(true, any);
        let (a, code) = start(&host);
        let endpoint = code.address();
        let b = join(&guest, code);
        phase(&host, a, Phase::AwaitingApproval);
        host.app_closing();
        assert!(host.approve(a, a).is_err());
        assert!(host
            .start_host(|_| panic!("cannot restart after close"))
            .is_err());
        assert_eq!(
            phase(&host, a, Phase::Stopped).terminal,
            Some(StopReason::AppClosing)
        );
        phase(&guest, b, Phase::Stopped);
        assert!(TcpStream::connect_timeout(&endpoint.into(), Duration::from_secs(1)).is_err());
    }
    #[test]
    fn stop_waits_for_old_worker_to_exit_and_stale_controls_cannot_swap_sessions() {
        let host = StudioLink::configured(true, any);
        let (a, first) = start(&host);
        assert!(host.start_host(|_| panic!("parallel bind")).is_err());
        host.stop(a).unwrap();
        wait(|| {
            host.active(a)
                .ok()?
                .finished
                .load(Ordering::Acquire)
                .then_some(())
        });
        let (b, second) = start(&host);
        assert_ne!(a, b);
        assert_ne!(first.expose(), second.expose());
        assert!(host.stop(a).is_err());
        assert!(host.send(a, json!({"stale":true})).is_err());
        assert!(host.approve(a, a).is_err());
        assert!(host.poll(a, 0).is_err());
        assert_eq!(host.poll(b, 0).unwrap().phase, Phase::WaitingForGuest);
        host.stop(b).unwrap();
    }
    #[test]
    fn bounded_event_and_outbound_queues_revoke_and_reject_lagged_generation() {
        let link = StudioLink::configured(true, any);
        let (run, _rx) = link.reserve(LinkRole::Host).unwrap();
        for i in 0..EVENT_LIMIT {
            run.event(
                Phase::Paired,
                Event::Payload {
                    payload: json!({"i": i}),
                },
                None,
            )
            .unwrap();
        }
        assert!(run.event(Phase::Paired, Event::Paired, None).is_err());
        let end = link.poll(run.id, 0).unwrap();
        assert_eq!(end.terminal, Some(StopReason::SlowConsumer));
        assert!(end.events.is_empty() && end.must_reset && run.cancel.live().is_err());

        let link = StudioLink::configured(true, any);
        let (run, _rx) = link.reserve(LinkRole::Guest).unwrap();
        run.event(Phase::Paired, Event::Paired, None).unwrap();
        for i in 0..OUTBOUND_LIMIT {
            link.send(run.id, json!({"i":i})).unwrap();
        }
        assert!(link.send(run.id, json!({"overflow":true})).is_err());
        assert_eq!(
            link.poll(run.id, 0).unwrap().terminal,
            Some(StopReason::SlowConsumer)
        );
    }
    #[test]
    fn abandoning_private_host_offer_closes_listener() {
        let link = StudioLink::configured(true, any);
        let (send, receive) = mpsc::channel();
        let launch = link
            .start_host(move |_| {
                let (host, code) = Host::start(iface(1))?;
                send.send(code.address()).map_err(|_| stopped())?;
                let host = Arc::new(host);
                let close = host.clone();
                Ok((
                    code,
                    Box::new(move || host.try_accept()),
                    Box::new(move || close.stop()),
                ))
            })
            .unwrap();
        let endpoint = receive.recv_timeout(Duration::from_secs(2)).unwrap();
        let id = launch.run_id;
        drop(launch);
        wait(|| {
            link.active(id)
                .ok()?
                .finished
                .load(Ordering::Acquire)
                .then_some(())
        });
        assert!(TcpStream::connect_timeout(&endpoint.into(), Duration::from_secs(1)).is_err());
    }
    #[test]
    fn replay_cannot_acknowledge_events_it_was_never_offered() {
        let link = StudioLink::configured(true, any);
        let (run, _rx) = link.reserve(LinkRole::Guest).unwrap();
        run.event(Phase::Paired, Event::Paired, None).unwrap();
        assert!(link.poll(run.id, 1).is_err());
        assert!(link.poll(run.id, 0).unwrap().must_reset);
    }
    #[test]
    fn rejected_wire_payload_never_reaches_product_events() {
        let host = StudioLink::configured(true, |_, direction, payload| {
            direction == Direction::Outbound || payload["type"] == "command"
        });
        let guest = StudioLink::configured(true, any);
        let (a, b) = paired(&host, &guest);
        guest
            .send(
                b,
                json!({"type":"raw-project","path":"not-an-authorized-schema"}),
            )
            .unwrap();
        let data = phase(&host, a, Phase::Stopped);
        assert_eq!(data.terminal, Some(StopReason::ProtocolRejected));
        assert!(data.events.is_empty());
    }
}
