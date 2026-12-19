//! Nonpublishing read-only QA harness. Nothing here creates, starts or
//! calls a DNS-SD registration object. Only an already live guarded Windows
//! manual host can supply the actual checked Wi-Fi index/address/port.
use super::{announcement::QaScope, MonitoredHost};
use crate::announcement::{describe_without_registration, TXT};
use crate::{denied, stopped};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    io,
    net::Ipv4Addr,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
    sync::{Arc, Weak},
};

const TESTER_PROFILE: &str = "com.monolith.daw.lanqa";

#[derive(Debug, PartialEq, Eq)]
pub struct WindowsDiscoveryPlan {
    pub interface_index: NonZeroU32,
    pub ipv4: Ipv4Addr,
    pub port: NonZeroU16,
    pub instance_fqdn: String,
    pub synthetic_target_fqdn: String,
    pub txt: &'static [(&'static str, &'static str)],
}

pub(crate) fn allow_inspection(
    profile: &str,
    explicitly_inspected: bool,
    native_capability: bool,
    project: Option<NonZeroU64>,
) -> io::Result<()> {
    if profile != TESTER_PROFILE || !explicitly_inspected || !native_capability || project.is_none() {
        return Err(denied());
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct ExistingHost {
    host: Weak<MonitoredHost>,
    suffix: String,
}

impl ExistingHost {
    /// The suffix is public, random and tied to this live host lease. Never
    /// derive it from a machine, user, project, IP or a manual pair code.
    pub(crate) fn new(host: &Arc<MonitoredHost>) -> Option<Self> {
        let mut noise = [0u8; 4];
        SystemRandom::new().fill(&mut noise).ok()?;
        let [a,b,c,d] = noise;
        Some(Self { host: Arc::downgrade(host), suffix: format!("{a:02X}{b:02X}{c:02X}{d:02X}") })
    }

    pub(crate) fn describe(&self, run_id: u64, project: NonZeroU64) -> io::Result<WindowsDiscoveryPlan> {
        let host = self.host.upgrade().ok_or_else(stopped)?;
        let epoch = NonZeroU64::new(run_id).ok_or_else(denied)?;
        let scope = QaScope {
            capability: true, opted_in: true, app_open: true, project: Some(project),
            host: Some(&host), route_epoch: epoch, listener_epoch: epoch,
            ephemeral_suffix: &self.suffix,
        };
        // Call exactly the native adapter's attestation helper and the pure
        // record planner, not QaAnnouncer, so no OS announcement is reachable.
        let record = describe_without_registration(scope.checked()).ok_or_else(denied)?;
        Ok(WindowsDiscoveryPlan {
            interface_index: record.interface_index, ipv4: record.ipv4, port: record.port,
            instance_fqdn: record.instance_fqdn, synthetic_target_fqdn: record.target_fqdn, txt: TXT,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::StudioLink;

    #[test]
    fn windows_discovery_plan_mock_default_and_missing_host_are_inert() {
        let project = NonZeroU64::new(1);
        let production = StudioLink::new(|_, _, _| false);
        assert!(!production.capability());
        assert!(production.inspect_existing_windows_host_plan(1, TESTER_PROFILE, true, project).is_err());

        let tester = StudioLink::new_physical_qa(|_, _, _| false);
        assert!(tester.capability());
        // No Start call is made: inspecting cannot start or announce a host.
        assert!(tester.inspect_existing_windows_host_plan(1, TESTER_PROFILE, true, project).is_err());
        let unavailable = ExistingHost { host: Weak::new(), suffix: "A1B2C3D4".to_owned() };
        assert!(unavailable.describe(1, project.unwrap()).is_err());
        let no_socket = QaScope {
            capability: true, opted_in: true, app_open: true, project,
            host: None, route_epoch: project.unwrap(), listener_epoch: project.unwrap(),
            ephemeral_suffix: "A1B2C3D4",
        };
        assert!(describe_without_registration(no_socket.checked()).is_none());
    }

    #[test]
    fn windows_discovery_plan_mock_requires_private_profile_project_and_explicit_inspection() {
        let project = NonZeroU64::new(1);
        assert!(allow_inspection(TESTER_PROFILE, true, true, project).is_ok());
        assert!(allow_inspection("com.monolith.daw", true, true, project).is_err());
        assert!(allow_inspection(TESTER_PROFILE, false, true, project).is_err());
        assert!(allow_inspection(TESTER_PROFILE, true, false, project).is_err());
        assert!(allow_inspection(TESTER_PROFILE, true, true, None).is_err());
    }
}
