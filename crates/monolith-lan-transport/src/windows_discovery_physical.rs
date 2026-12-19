//! Standalone manual Windows lab fixture. No origin, project, auth, or guest logic.
use super::{announcement::{QaAnnouncer, QaScope}, MonitoredHost};
use crate::{announcement::{describe_without_registration, Status}, denied, stopped};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    io::{self, BufRead, IsTerminal, Write},
    num::NonZeroU64,
    sync::{atomic::{AtomicBool, Ordering}, mpsc},
    time::{Duration, Instant},
};
use windows_sys::Win32::System::Console::SetConsoleCtrlHandler;

const INVOCATION: &str = "--supervised-private-wifi";
const START: &str = "START";
const ADVERTISE: &str = "ADVERTISE";
const ACTIVE_LIMIT: Duration = Duration::from_secs(25);
const DRAIN_LIMIT: Duration = Duration::from_millis(3500);
const ORACLE_TICK: Duration = Duration::from_millis(200);
static STOPPING: AtomicBool = AtomicBool::new(false);
static DRAINED: AtomicBool = AtomicBool::new(false);

unsafe extern "system" fn ctrl(event: u32) -> i32 {
    // CTRL_C, CTRL_BREAK and CTRL_CLOSE. Do not perform DNS or terminal I/O in
    // the callback. The main thread retains the resources and drains them.
    if !matches!(event, 0 | 1 | 2) { return 0; }
    STOPPING.store(true, Ordering::Release);
    if event == 2 {
        // Windows may terminate on its own deadline regardless. Wait only a
        // bounded time and never use this as proof of actual withdrawal.
        let by = Instant::now() + DRAIN_LIMIT;
        while !DRAINED.load(Ordering::Acquire) && Instant::now() < by {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    1
}

struct Cleanup;
impl Drop for Cleanup {
    fn drop(&mut self) {
        DRAINED.store(true, Ordering::Release);
        unsafe { SetConsoleCtrlHandler(Some(ctrl), 0); }
    }
}

fn allowed(args: &[String], input_terminal: bool, output_terminal: bool) -> bool {
    input_terminal && output_terminal && matches!(args, [arg] if arg == INVOCATION)
}

fn ask(input: &mpsc::Receiver<String>, prompt: &str, limit: Duration) -> io::Result<String> {
    print!("{prompt} ");
    io::stdout().flush()?;
    let until = Instant::now() + limit;
    while !STOPPING.load(Ordering::Acquire) && Instant::now() < until {
        match input.recv_timeout(ORACLE_TICK) {
            Ok(line) => return Ok(line),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            Err(_) => break,
        }
    }
    Err(stopped())
}

fn proof_scope<'a>(host: Option<&'a MonitoredHost>, suffix: &'a str) -> QaScope<'a> {
    // One process, one synthetic in-memory fixture, one selected listener.
    // No paths, file handles or DAW state enter this proof.
    let fixture = NonZeroU64::new(1).unwrap();
    let active = host.is_some() && !STOPPING.load(Ordering::Acquire);
    QaScope {
        capability: active, opted_in: active, app_open: active,
        project: active.then_some(fixture), host, route_epoch: fixture,
        listener_epoch: fixture, ephemeral_suffix: suffix,
    }
}

pub fn run() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--verify-no-network"] {
        assert!(!allowed(&[], true, true));
        assert!(!allowed(&[INVOCATION.into()], false, true));
        assert!(!allowed(&[INVOCATION.into()], true, false));
        assert!(!allowed(&[INVOCATION.into(), "extra".into()], true, true));
        assert!(allowed(&[INVOCATION.into()], true, true));
        assert!(describe_without_registration(proof_scope(None, "A1B2C3D4").checked()).is_none());
        println!("No listener, DNS service or production capability invoked.");
        return Ok(());
    }
    if !allowed(&args, io::stdin().is_terminal(), io::stdout().is_terminal()) {
        return Err(denied());
    }
    if unsafe { SetConsoleCtrlHandler(Some(ctrl), 1) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _cleanup = Cleanup;
    let (send, input) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if send.send(line).is_err() { break; }
        }
    });

    let selections = super::interfaces()?;
    if selections.is_empty() { return Err(denied()); }
    println!("MONOLINK Nearby QA — synthetic fixture only. No guest pairing is supported.");
    for (i, selected) in selections.iter().enumerate() {
        // Local console only; not included in the service name, TXT or output artifact.
        println!("{}: {}", i + 1, selected.address);
    }
    let slot = ask(&input, "Select the trusted private Wi-Fi number:", Duration::from_secs(30))?
        .trim().parse::<usize>().ok().and_then(|n| n.checked_sub(1))
        .and_then(|i| selections.get(i)).ok_or_else(denied)?;
    if ask(&input, "Type START to bind the existing guarded test transport:", Duration::from_secs(15))?.trim() != START
        || STOPPING.load(Ordering::Acquire) {
        return Err(denied());
    }
    // The same start implementation used by the private hand-tested host.
    // No accept or protocol execution occurs; discard the unused invitation.
    let selected = super::select(&slot.id())?;
    if &selected != slot { return Err(denied()); }
    let (host, _unused_invitation) = selected.start()?;
    drop(_unused_invitation);
    let result = offer_already_bound(&host, &input);
    host.stop();
    result
}

fn offer_already_bound(host: &MonitoredHost, input: &mpsc::Receiver<String>) -> io::Result<()> {
    let mut noise = [0u8; 4];
    SystemRandom::new().fill(&mut noise).map_err(|_| denied())?;
    let [a,b,c,d] = noise;
    let suffix = format!("{a:02X}{b:02X}{c:02X}{d:02X}");
    let confirmation = format!("{ADVERTISE} {suffix}");
    let prompt = format!("Type {confirmation} for a 25-second discovery proof (Enter stops):");
    if ask(input, &prompt, Duration::from_secs(15))?.trim() != confirmation
        || STOPPING.load(Ordering::Acquire) {
        return Err(denied());
    }
    let scope = || proof_scope(Some(host), &suffix);
    let record = describe_without_registration(scope().checked()).ok_or_else(denied)?;
    println!("Expected: {} -> {} ({}, port {}), TXT v=1",
        record.instance_fqdn, record.target_fqdn, record.ipv4, record.port);
    let mut announcer = QaAnnouncer::default();
    let until = Instant::now() + ACTIVE_LIMIT;
    let mut available = false;
    while Instant::now() < until && !STOPPING.load(Ordering::Acquire) {
        if describe_without_registration(scope().checked()).as_ref() != Some(&record) {
            break;
        }
        match announcer.tick(scope()) {
            Status::Available if !available => {
                available = true;
                println!("OS confirmed the exact record. Check Android and both interfaces now.");
            }
            Status::Unavailable | Status::Stopping => break,
            _ => (),
        }
        if !matches!(input.recv_timeout(ORACLE_TICK), Err(mpsc::RecvTimeoutError::Timeout)) {
            break;
        }
    }
    // First withdraw, then immediately close the listener independently of
    // DNS telemetry; a cached hint cannot be treated as a reachable host.
    announcer.close();
    host.stop();
    let stop_by = Instant::now() + DRAIN_LIMIT;
    while !announcer.native_lease_retired() && Instant::now() < stop_by {
        announcer.tick(proof_scope(None, &suffix));
        if !announcer.native_lease_retired() { std::thread::sleep(ORACLE_TICK); }
    }
    if announcer.native_lease_retired() && available {
        println!("Windows retired the scoped request. Confirm on Android and capture.");
        Ok(())
    } else {
        Err(stopped())
    }
}
