//! Inert policy for the eventual Windows DNS-SD announcer. No socket,
//! packet parser, native registration, trust, renderer command or I/O lives here.
use std::{
    net::Ipv4Addr,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
};

pub const SERVICE_TYPE: &str = "_monolink._tcp";
pub const TXT: &[(&str, &str)] = &[("v", "1")];

/// Must be issued by the platform only *after* revalidating the explicitly
/// selected hardware Wi-Fi, its private profile, IPv4 and route identity.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub struct ConfirmedWifi {
    pub index: NonZeroU32,
    pub ipv4: Ipv4Addr,
    pub route_epoch: NonZeroU64,
}

/// An already bound, independently governed transport listener. The
/// announcement must not start it, widen its bind or keep it alive.
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub struct BoundListener {
    pub ipv4: Ipv4Addr,
    pub port: NonZeroU16,
    pub lease: NonZeroU64,
}

/// Native-only policy input. Re-evaluate while running and supply None for
/// any unavailable project, interface or listener. A fresh suffix comes from
/// the platform RNG per live host and is unrelated to authentication.
#[derive(Debug, Clone, Default)]
pub struct Inputs<'a> {
    pub capability: bool,
    pub opted_in: bool,
    pub app_open: bool,
    pub safe_project_generation: Option<NonZeroU64>,
    pub selected_wifi_now: Option<ConfirmedWifi>,
    pub listener_now: Option<BoundListener>,
    pub fresh_suffix: Option<&'a str>,
}

#[derive(Debug, Clone, Eq, PartialEq)]
pub struct Record {
    pub interface_index: NonZeroU32,
    pub ipv4: Ipv4Addr,
    pub port: NonZeroU16,
    pub instance_fqdn: String,
    pub target_fqdn: String,
}

impl Record {
    pub fn txt(&self) -> &'static [(&'static str, &'static str)] {
        TXT
    }
}

#[derive(Debug, Clone, Eq, PartialEq)]
struct Target {
    record: Record,
    project: NonZeroU64,
    route: NonZeroU64,
    listener: NonZeroU64,
}

impl Target {
    fn from(input: Inputs<'_>) -> Option<Self> {
        if !input.capability || !input.opted_in || !input.app_open {
            return None;
        }
        let project = input.safe_project_generation?;
        let scope = input.selected_wifi_now?;
        let listener = input.listener_now?;
        let suffix = input.fresh_suffix?;
        if !scope.ipv4.is_private()
            || scope.ipv4 != listener.ipv4
            || !(6..=8).contains(&suffix.len())
            || !suffix.as_bytes().iter().all(u8::is_ascii_alphanumeric)
        {
            return None;
        }
        Some(Self {
            record: Record {
                interface_index: scope.index,
                ipv4: scope.ipv4,
                port: listener.port,
                instance_fqdn: format!("MONOLITH Studio {}.{SERVICE_TYPE}.local", suffix.to_ascii_uppercase()),
                target_fqdn: format!("monolink-{}.local", suffix.to_ascii_lowercase()),
            },
            project,
            route: scope.route_epoch,
            listener: listener.lease,
        })
    }
}

#[cfg(all(windows, feature = "windows-discovery-dryrun-qa", debug_assertions))]
pub(crate) fn describe_without_registration(input: Inputs<'_>) -> Option<Record> {
    Target::from(input).map(|target| target.record)
}

pub type Operation = NonZeroU64;

#[derive(Debug, Clone, Eq, PartialEq)]
pub enum Effect {
    Register(Operation, Record),
    CancelRegistration(Operation),
    Deregister(Operation, Record),
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum Status {
    Off,
    Registering,
    Available,
    Stopping,
    Unavailable,
}

#[derive(Debug, Default)]
enum Phase {
    #[default]
    Idle,
    Registering(Operation, Target, bool),
    Active(Operation, Target),
    Stopping(Operation),
    Failed(Target),
    Quarantined,
}

#[derive(Debug, Default)]
pub struct Announcer {
    desired: Option<Target>,
    phase: Phase,
    next: u64,
    closed: bool,
    uncertain: bool,
}

impl Announcer {
    pub fn refresh(&mut self, input: Inputs<'_>) -> Option<Effect> {
        self.desired = if self.closed || self.uncertain { None } else { Target::from(input) };
        self.reconcile()
    }

    pub fn close(&mut self) -> Option<Effect> {
        self.closed = true;
        self.desired = None;
        self.reconcile()
    }

    pub fn status(&self) -> Status {
        if self.uncertain { return Status::Unavailable; }
        match self.phase {
            Phase::Idle => Status::Off,
            Phase::Registering(_, _, false) => Status::Registering,
            Phase::Registering(_, _, true) | Phase::Stopping(_) => Status::Stopping,
            Phase::Active(..) => Status::Available,
            Phase::Failed(_) | Phase::Quarantined => Status::Unavailable,
        }
    }

    pub fn active_record(&self) -> Option<&Record> {
        if self.uncertain { return None; }
        match &self.phase {
            Phase::Active(_, target) => Some(&target.record),
            _ => None,
        }
    }

    /// Exactly one terminal registration completion is required, including
    /// after cancellation. A late success must be explicitly deregistered.
    pub fn registration_finished(
        &mut self,
        op: Operation,
        registered: bool,
        confirmed_now: Inputs<'_>,
    ) -> Option<Effect> {
        let Phase::Registering(current, target, cancelled) = &self.phase else {
            return None;
        };
        if *current != op {
            return None;
        }
        let target = target.clone();
        let current_target = !cancelled
            && self.desired.as_ref() == Some(&target)
            && Target::from(confirmed_now).as_ref() == Some(&target)
            && !self.closed
            && !self.uncertain;
        self.phase = match (registered, current_target) {
            (true, true) => Phase::Active(op, target),
            (true, false) => {
                self.phase = Phase::Stopping(op);
                return Some(Effect::Deregister(op, target.record));
            }
            (false, true) => Phase::Failed(target),
            (false, false) => Phase::Idle,
        };
        // A queued replacement waited behind an asynchronous operation.
        // Its previous Wi-Fi snapshot is stale: require a fresh native proof.
        if !current_target { self.desired = None; }
        None
    }

    /// A timeout does not prove retirement. Keep the original lease so a
    /// late registration success can still be removed; block replacements.
    pub fn deadline_elapsed(&mut self, op: Operation) -> Option<Effect> {
        if !matches!(self.phase, Phase::Registering(current, ..) | Phase::Stopping(current) if current == op) {
            return None;
        }
        self.uncertain = true;
        self.desired = None;
        self.reconcile()
    }

    pub fn deregistration_finished(&mut self, op: Operation, deregistered: bool) -> Option<Effect> {
        if !matches!(self.phase, Phase::Stopping(current) if current == op) {
            return None;
        }
        // Reject any queued replacement until Windows reconfirms the currently selected Wi-Fi.
        self.desired = None;
        // Any uncertain cleanup is sticky until process shutdown. Do not
        // overlap another service or fall back to wildcard/real host name.
        self.phase = if deregistered && !self.uncertain { Phase::Idle } else { Phase::Quarantined };
        None
    }

    fn reconcile(&mut self) -> Option<Effect> {
        match &mut self.phase {
            Phase::Registering(op, target, cancelled) => {
                if !*cancelled && self.desired.as_ref() != Some(target) {
                    *cancelled = true;
                    return Some(Effect::CancelRegistration(*op));
                }
                return None;
            }
            Phase::Active(op, target) => {
                if self.desired.as_ref() != Some(target) {
                    let op = *op;
                    let record = target.record.clone();
                    self.phase = Phase::Stopping(op);
                    return Some(Effect::Deregister(op, record));
                }
                return None;
            }
            Phase::Stopping(_) | Phase::Quarantined => return None,
            Phase::Failed(failed) if self.desired.as_ref() == Some(failed) => return None,
            Phase::Failed(_) | Phase::Idle => {}
        }
        self.phase = Phase::Idle;
        let target = self.desired.clone()?;
        let Some(op) = self.next.checked_add(1).and_then(NonZeroU64::new) else {
            self.phase = Phase::Quarantined;
            return None;
        };
        self.next = op.get();
        let record = target.record.clone();
        self.phase = Phase::Registering(op, target, false);
        Some(Effect::Register(op, record))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u64) -> NonZeroU64 { NonZeroU64::new(n).unwrap() }

    fn valid() -> Inputs<'static> {
        let ip = Ipv4Addr::new(192, 168, 1, 42);
        Inputs {
            capability: true,
            opted_in: true,
            app_open: true,
            safe_project_generation: Some(id(1)),
            selected_wifi_now: Some(ConfirmedWifi { index: NonZeroU32::new(7).unwrap(), ipv4: ip, route_epoch: id(1) }),
            listener_now: Some(BoundListener { ipv4: ip, port: NonZeroU16::new(49000).unwrap(), lease: id(1) }),
            fresh_suffix: Some("rxz123"),
        }
    }

    fn starting(host: &mut Announcer, input: Inputs<'_>) -> Operation {
        let Some(Effect::Register(op, _)) = host.refresh(input) else { panic!("not registered") };
        op
    }

    #[test]
    fn only_an_allowlisted_link_local_record_for_the_exact_wifi_interface() {
        let mut host = Announcer::default();
        let Some(Effect::Register(op, record)) = host.refresh(valid()) else { panic!("not registered") };
        assert_eq!(record.interface_index.get(), 7);
        assert_eq!(record.ipv4, Ipv4Addr::new(192, 168, 1, 42));
        assert_eq!(record.port.get(), 49000);
        assert_eq!(record.instance_fqdn, "MONOLITH Studio RXZ123._monolink._tcp.local");
        assert_eq!(record.target_fqdn, "monolink-rxz123.local");
        assert_eq!(record.txt(), &[("v", "1")]);
        assert_eq!(host.status(), Status::Registering);
        assert!(host.active_record().is_none());
        assert_eq!(host.registration_finished(op, true, valid()), None);
        assert_eq!(host.active_record(), Some(&record));
    }

    #[test]
    fn disabled_unknown_project_interface_listener_or_suffix_never_start() {
        let public = Ipv4Addr::new(203, 0, 113, 7);
        for input in [
            Inputs { capability: false, ..valid() },
            Inputs { opted_in: false, ..valid() },
            Inputs { app_open: false, ..valid() },
            Inputs { safe_project_generation: None, ..valid() },
            Inputs { selected_wifi_now: None, ..valid() },
            Inputs { listener_now: None, ..valid() },
            Inputs { fresh_suffix: Some("secret-mix"), ..valid() },
            Inputs { listener_now: Some(BoundListener { ipv4: Ipv4Addr::UNSPECIFIED, ..valid().listener_now.unwrap() }), ..valid() },
            Inputs {
                listener_now: Some(BoundListener { ipv4: public, ..valid().listener_now.unwrap() }),
                selected_wifi_now: Some(ConfirmedWifi { ipv4: public, ..valid().selected_wifi_now.unwrap() }),
                ..valid()
            },
        ] {
            let mut host = Announcer::default();
            assert_eq!(host.refresh(input), None);
            assert_eq!(host.status(), Status::Off);
        }
    }

    #[test]
    fn cancellation_fences_late_success_and_requires_fresh_wifi_before_next_lease() {
        let mut host = Announcer::default();
        let original = starting(&mut host, valid());
        let replacement = Inputs { safe_project_generation: Some(id(2)), fresh_suffix: Some("new789"), ..valid() };
        assert_eq!(host.refresh(replacement.clone()), Some(Effect::CancelRegistration(original)));
        assert_eq!(host.refresh(replacement.clone()), None);
        let Some(Effect::Deregister(old, record)) = host.registration_finished(original, true, valid()) else { panic!("missed late registration") };
        assert_eq!(original, old);
        assert!(record.target_fqdn.contains("rxz123"));
        assert_eq!(host.status(), Status::Stopping);
        assert_eq!(host.refresh(replacement.clone()), None);
        assert_eq!(host.deregistration_finished(original, true), None);
        assert_eq!(host.status(), Status::Off);
        let next = starting(&mut host, replacement.clone());
        assert_ne!(next, original);
        assert_eq!(host.registration_finished(original, true, valid()), None);
        assert_eq!(host.registration_finished(next, true, replacement), None);
        assert_eq!(host.status(), Status::Available);
    }

    #[test]
    fn success_without_fresh_confirmation_withdraws_before_reporting_availability() {
        let mut host = Announcer::default();
        let op = starting(&mut host, valid());
        let lost = Inputs { selected_wifi_now: None, ..valid() };
        assert!(matches!(host.registration_finished(op, true, lost), Some(Effect::Deregister(current, _)) if current == op));
        assert_eq!(host.active_record(), None);
        assert_eq!(host.status(), Status::Stopping);
        assert_eq!(host.deregistration_finished(op, true), None);
    }

    #[test]
    fn project_wifi_off_and_close_remove_availability_before_async_cleanup() {
        for input in [
            Inputs { safe_project_generation: Some(id(2)), fresh_suffix: Some("new789"), ..valid() },
            Inputs { selected_wifi_now: None, ..valid() },
            Inputs { opted_in: false, ..valid() },
        ] {
            let mut host = Announcer::default();
            let op = starting(&mut host, valid());
            host.registration_finished(op, true, valid());
            assert!(matches!(host.refresh(input), Some(Effect::Deregister(current, _)) if current == op));
            assert_eq!(host.active_record(), None);
            assert_eq!(host.deregistration_finished(op, true), None);
        }
        let mut host = Announcer::default();
        let op = starting(&mut host, valid());
        assert_eq!(host.close(), Some(Effect::CancelRegistration(op)));
        assert!(matches!(host.registration_finished(op, true, valid()), Some(Effect::Deregister(..))));
        assert_eq!(host.deregistration_finished(op, true), None);
        assert_eq!(host.refresh(valid()), None);
    }

    #[test]
    fn timeout_disables_availability_but_keeps_a_late_success_deregisterable() {
        let mut host = Announcer::default();
        let op = starting(&mut host, valid());
        assert_eq!(host.deadline_elapsed(id(99)), None);
        assert_eq!(host.deadline_elapsed(op), Some(Effect::CancelRegistration(op)));
        assert_eq!(host.status(), Status::Unavailable);
        assert_eq!(host.refresh(valid()), None);
        assert!(matches!(host.registration_finished(op, true, valid()), Some(Effect::Deregister(active, _)) if active == op));
        assert_eq!(host.active_record(), None);
        assert_eq!(host.deregistration_finished(op, true), None);
        assert_eq!(host.refresh(valid()), None);
        assert_eq!(host.status(), Status::Unavailable);
    }

    #[test]
    fn registration_failure_is_honest_and_unconfirmed_cleanup_quarantines() {
        let mut host = Announcer::default();
        let failed = starting(&mut host, valid());
        assert_eq!(host.registration_finished(failed, false, valid()), None);
        assert_eq!(host.status(), Status::Unavailable);
        assert_eq!(host.active_record(), None);
        assert_eq!(host.refresh(valid()), None);
        host.refresh(Inputs::default());
        let retry = starting(&mut host, valid());
        host.registration_finished(retry, true, valid());
        host.refresh(Inputs::default());
        host.deregistration_finished(retry, false);
        assert_eq!(host.status(), Status::Unavailable);
        assert_eq!(host.refresh(valid()), None);
        assert_eq!(host.active_record(), None);
    }
}
