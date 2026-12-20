//! Private debug-only MONOLINK listing session for in-app UI. No guest accept/project access.
use super::{announcement::{QaAnnouncer,QaScope}, MonitoredHost};
use crate::announcement::{describe_without_registration, Status};
use ring::rand::{SecureRandom,SystemRandom};
use std::{num::NonZeroU64, sync::{Arc,Mutex,atomic::{AtomicBool,Ordering}}, time::{Duration,Instant}};
use serde::Serialize;

const LIMIT: Duration = Duration::from_secs(25);
const DRAIN: Duration = Duration::from_millis(3500);
const TICK: Duration = Duration::from_millis(150);
static OWNED: AtomicBool = AtomicBool::new(false);
static QUARANTINED: AtomicBool = AtomicBool::new(false);

#[derive(Clone,Copy,Debug,Eq,PartialEq,Serialize)]
#[serde(rename_all="kebab-case")]
pub enum Phase { Starting, ConfirmedByWindows, Stopping, Stopped, Unavailable }

#[derive(Clone,Debug,Serialize)]
pub struct Snapshot {
    pub phase: Phase,
    pub message: &'static str,
}
fn state(phase:Phase,message:&'static str)->Snapshot { Snapshot{phase,message} }
fn publish(out:&Mutex<Snapshot>, phase:Phase, message:&'static str) {
    if let Ok(mut current)=out.lock() { *current=state(phase,message); }
}
struct Owner;
impl Drop for Owner {
    fn drop(&mut self) { OWNED.store(false,Ordering::Release); }
}
fn unique<T>(mut items: Vec<T>) -> Option<T> {
    if items.len()==1 { items.pop() } else { None }
}
pub struct Session {
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    status: Arc<Mutex<Snapshot>>,
}
impl Session {
    pub fn start(foreground: impl Fn()->bool+Send+'static) -> Result<Self,&'static str> {
        if !foreground() { return Err("Open the main MONOLITH window to start."); }
        if QUARANTINED.load(Ordering::Acquire) || OWNED.compare_exchange(false,true,Ordering::AcqRel,Ordering::Acquire).is_err() {
            return Err("The previous discovery request has not safely retired.");
        }
        let owner=Owner;
        let stop=Arc::new(AtomicBool::new(false));
        let status=Arc::new(Mutex::new(state(Phase::Starting,"Checking the current Wi-Fi connection…")));
        let finished=Arc::new(AtomicBool::new(false));
        let (s,o,f)=(Arc::clone(&stop),Arc::clone(&status),Arc::clone(&finished));
        std::thread::Builder::new().name("monolink-private-listing".into()).spawn(move || {
            let _owner=owner;
            run(&s,&o,foreground);
            f.store(true,Ordering::Release);
        }).map_err(|_|"Windows could not start local discovery.")?;
        Ok(Self{stop,finished,status})
    }
    pub fn snapshot(&self)->Snapshot {
        self.status.lock().map(|x|x.clone()).unwrap_or(state(Phase::Unavailable,"Discovery status unavailable."))
    }
    pub fn finished(&self)->bool { self.finished.load(Ordering::Acquire) }
    pub fn stop(&self) { self.stop.store(true,Ordering::Release); }
}
impl Drop for Session { fn drop(&mut self){self.stop();} }

fn scope<'a>(host: Option<&'a MonitoredHost>, alias:&'a str) -> QaScope<'a> {
    let epoch=NonZeroU64::new(1).unwrap();
    let active=host.is_some();
    QaScope{capability:active,opted_in:active,app_open:active,project:active.then_some(epoch),
        host,route_epoch:epoch,listener_epoch:epoch,ephemeral_suffix:alias}
}

fn run(stop:&AtomicBool,out:&Mutex<Snapshot>,foreground:impl Fn()->bool) {
    let wanted=|| !stop.load(Ordering::Acquire) && foreground();
    if !wanted() { publish(out,Phase::Stopped,"Discovery stopped."); return; }
    let Some(selected)=super::qa_interfaces().ok().and_then(|(items,_)|unique(items)) else {
        publish(out,Phase::Unavailable,"No single eligible physical Wi-Fi adapter was found."); return;
    };
    if !wanted() { publish(out,Phase::Stopped,"Discovery stopped."); return; }
    let Ok(host)=selected.start_supervised_listing() else {
        publish(out,Phase::Unavailable,"The scoped local test listener could not start."); return;
    };
    let mut bytes=[0u8;4];
    if SystemRandom::new().fill(&mut bytes).is_err() {
        host.stop();
        publish(out,Phase::Unavailable,"Could not create a test studio label."); return;
    }
    let alias=bytes.iter().map(|b| format!("{b:02X}")).collect::<String>();
    let scope_now=||scope(Some(&host),&alias);
    let Some(record)=describe_without_registration(scope_now().checked()) else {
        host.stop();
        publish(out,Phase::Unavailable,"The selected Wi-Fi connection changed."); return;
    };
    let mut dns=QaAnnouncer::default();
    let expiry=Instant::now()+LIMIT;
    let mut failed=None;
    while wanted() && Instant::now()<expiry {
        if describe_without_registration(scope_now().checked()).as_ref()!=Some(&record) {
            failed=Some("The selected Wi-Fi connection changed.");break;
        }
        match dns.tick(scope_now()) {
            Status::Available => publish(out,Phase::ConfirmedByWindows,"Windows confirmed registration. Phone discovery is not yet confirmed."),
            Status::Unavailable | Status::Stopping => {
                failed=Some(dns.registration_diagnostic().unwrap_or("Windows did not confirm discovery."));break;
            }
            _=>(),
        }
        std::thread::sleep(TICK);
    }
    publish(out,Phase::Stopping,"Stopping the Windows listing…");
    dns.close();
    host.stop();
    let drain=Instant::now()+DRAIN;
    while !dns.native_lease_retired() && Instant::now()<drain {
        dns.tick(scope(None,&alias));
        if !dns.native_lease_retired(){std::thread::sleep(TICK);}
    }
    if !dns.native_lease_retired() {
        QUARANTINED.store(true,Ordering::Release);
        publish(out,Phase::Unavailable,dns.withdrawal_diagnostic().unwrap_or("Windows did not confirm withdrawal. Restart MONOLITH before retrying."));
    } else if let Some(message)=failed {
        publish(out,Phase::Unavailable,message);
    } else {
        publish(out,Phase::Stopped,"Windows listing stopped.");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_discovery_in_app_inactive_prevents_any_worker() {
        assert!(Session::start(||false).is_err());
        assert!(!OWNED.load(Ordering::Acquire));
    }
    #[test]
    fn windows_discovery_in_app_never_picks_among_ambiguous_adapters() {
        assert_eq!(unique(Vec::<u8>::new()),None);
        assert_eq!(unique(vec![1u8]),Some(1));
        assert_eq!(unique(vec![1u8,2]),None);
        assert!(describe_without_registration(scope(None,"A1B2C3D4").checked()).is_none());
    }
}
