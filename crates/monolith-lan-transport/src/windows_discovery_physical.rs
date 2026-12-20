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

const INVOCATION: &str = "--supervised-wifi";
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

fn startup_reason(args: &[String], input_terminal: bool, output_terminal: bool) -> Option<&'static str> {
    if !matches!(args, [arg] if arg == INVOCATION) {
        Some("Open the supervised tester from an ordinary interactive PowerShell or Command Prompt.")
    } else if !input_terminal {
        Some("Input is not an interactive console. Open ordinary PowerShell and run the tester there.")
    } else if !output_terminal {
        Some("Output is not an interactive console. Do not redirect or pipe the tester.")
    } else {
        None
    }
}

fn allowed(args: &[String], input_terminal: bool, output_terminal: bool) -> bool {
    startup_reason(args, input_terminal, output_terminal).is_none()
}

#[derive(Debug)]
struct QaFailure(&'static str);
impl std::fmt::Display for QaFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str(self.0) }
}
impl std::error::Error for QaFailure {}

fn qa_failure(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, QaFailure(message))
}

pub fn safe_failure_message(error: &io::Error) -> &'static str {
    error.get_ref().and_then(|e| e.downcast_ref::<QaFailure>()).map(|e| e.0)
        .unwrap_or("Discovery or withdrawal was not confirmed. Do not reuse this run.")
}

pub fn preflight() -> &'static str {
    match super::qa_interfaces() {
        Ok((_, status)) => status,
        Err(_) => "Windows could not inspect network interfaces. No discovery was started.",
    }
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
        assert!(startup_reason(&[INVOCATION.into()], false, true).unwrap().starts_with("Input is not"));
        assert!(startup_reason(&[INVOCATION.into()], true, false).unwrap().starts_with("Output is not"));
        assert!(!safe_failure_message(&io::Error::other("secret adapter")).contains("secret"));
        assert_eq!(safe_failure_message(&qa_failure("START was not approved.")), "START was not approved.");
        assert!(describe_without_registration(proof_scope(None, "A1B2C3D4").checked()).is_none());
        println!("No listener, DNS service or production capability invoked.");
        return Ok(());
    }
    if args == ["--verify-nlm-readonly"] {
        super::nlm::inbox_readonly_smoke()
            .map_err(|_| qa_failure("No unambiguous live adapter association was exposed by Windows."))?;
        println!("Windows NLM inbox returned an exact live adapter association. No listener or discovery started.");
        return Ok(());
    }
    if args == ["--check-no-network"] {
        println!("{}", preflight());
        println!("Read-only check. No listener or discovery started.");
        return Ok(());
    }
    if let Some(reason) = startup_reason(&args, io::stdin().is_terminal(), io::stdout().is_terminal()) {
        return Err(qa_failure(reason));
    }
    if unsafe { SetConsoleCtrlHandler(Some(ctrl), 1) } == 0 {
        return Err(qa_failure("Windows refused the console stop handler. No discovery was started."));
    }
    let _cleanup = Cleanup;
    let (send, input) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if send.send(line).is_err() { break; }
        }
    });

    let (selections, status) = super::qa_interfaces()
        .map_err(|_| qa_failure("Windows could not inspect network interfaces. No discovery was started."))?;
    if selections.is_empty() { return Err(qa_failure(status)); }
    println!("MONOLINK Nearby QA — synthetic fixture only. No guest pairing is supported.");
    for (i, selected) in selections.iter().enumerate() {
        // Local console only; not included in the service name, TXT or output artifact.
        println!("{}: {}", i + 1, selected.address);
    }
    let slot = ask(&input, "Select the trusted Wi-Fi number (Public or Private Windows profile):", Duration::from_secs(30))
        .map_err(|_| qa_failure("No Wi-Fi selection was confirmed. No discovery was started."))?
        .trim().parse::<usize>().ok().and_then(|n| n.checked_sub(1))
        .and_then(|i| selections.get(i)).ok_or_else(|| qa_failure("No eligible Wi-Fi number was selected."))?;
    if ask(&input, "Type START to bind the existing guarded test transport:", Duration::from_secs(15))
        .map_err(|_| qa_failure("START was not approved. No discovery was started."))?.trim() != START
        || STOPPING.load(Ordering::Acquire) {
        return Err(qa_failure("START was not approved. No discovery was started."));
    }
    // Use the same QA policy on selection, bind, monitor and registration.
    // The bound synthetic host cannot accept or execute the pairing protocol.
    let (current, _) = super::qa_interfaces()
        .map_err(|_| qa_failure("Windows could not inspect network interfaces. No discovery was started."))?;
    let selected = super::select_from(&slot.id(), current)
        .map_err(|_| qa_failure("The selected Wi-Fi is no longer eligible. No discovery was started."))?;
    if &selected != slot { return Err(qa_failure("The selected Wi-Fi changed. No discovery was started.")); }
    let host = selected.start_supervised_listing()
        .map_err(|_| qa_failure("The guarded local listener could not start. No discovery was started."))?;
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
    if ask(input, &prompt, Duration::from_secs(15))
        .map_err(|_| qa_failure("ADVERTISE was not approved. No discovery was started."))?.trim() != confirmation
        || STOPPING.load(Ordering::Acquire) {
        return Err(qa_failure("ADVERTISE was not approved. No discovery was started."));
    }
    let scope = || proof_scope(Some(host), &suffix);
    let record = describe_without_registration(scope().checked()).ok_or_else(denied)?;
    println!("Expected test studio: MONOLITH Studio {suffix}");
    let mut announcer = QaAnnouncer::default();
    let until = Instant::now() + ACTIVE_LIMIT;
    let mut available = false;
    let mut changed = false;
    while Instant::now() < until && !STOPPING.load(Ordering::Acquire) {
        if describe_without_registration(scope().checked()).as_ref() != Some(&record) {
            changed = true;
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
        if let Some(reason) = announcer.registration_diagnostic() {
            println!("{reason}");
        } else if changed {
            println!("The selected Wi-Fi connection changed during discovery.");
        } else if !available {
            println!("The test stopped before native discovery was confirmed.");
        }
        if let Some(reason) = announcer.withdrawal_diagnostic() {
            println!("{reason}");
        } else if !announcer.native_lease_retired() {
            println!("Windows withdrawal was not confirmed; do not reuse this run.");
        }
        Err(stopped())
    }
}
