//! Internal discovery lifecycle seam. An advertiser must prove scope and
//! return real OS completion, never a renderer assertion. This module does
//! not itself start a listener, call DNS or enable discovery.
use serde::Serialize;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum DiscoveryState {
    NotAvailable,
    Off,
    Starting,
    Advertised,
    Stopping,
    RegistrationRefused,
    NoNativeResponse,
    RegistrationMismatch,
    NetworkChanged,
    WithdrawalUnconfirmed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum WorkerAction {
    Register(u64),
    CancelOrWithdraw(u64),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum RegistrationResult {
    /// Native attestation checks the exact requested record and selected Wi-Fi.
    Verified,
    /// Use only for a proven refusal with no ongoing OS registration.
    RefusedAndRetired,
    NoNativeResponse,
    Mismatched,
}

pub(super) struct DiscoveryLifecycle {
    state: DiscoveryState,
    current: Option<u64>,
    next: u64,
    after_withdrawal: DiscoveryState,
}

impl DiscoveryLifecycle {
    pub(super) fn new(backend_supported: bool) -> Self {
        Self {
            state: if backend_supported { DiscoveryState::Off } else { DiscoveryState::NotAvailable },
            current: None,
            next: 0,
            after_withdrawal: DiscoveryState::Off,
        }
    }

    pub(super) fn state(&self) -> DiscoveryState { self.state }

    /// The native entry point must pass a fresh scope check, only after
    /// a local user explicitly enables on a visible trusted UI.
    pub(super) fn enable(&mut self, scope_current: bool) -> Option<WorkerAction> {
        if !scope_current || self.current.is_some() || !matches!(
            self.state, DiscoveryState::Off | DiscoveryState::RegistrationRefused
                | DiscoveryState::NetworkChanged | DiscoveryState::RegistrationMismatch
                | DiscoveryState::NoNativeResponse
        ) {
            return None;
        }
        self.next = self.next.checked_add(1)?;
        self.current = Some(self.next);
        self.state = DiscoveryState::Starting;
        Some(WorkerAction::Register(self.next))
    }

    pub(super) fn completed_registration(
        &mut self, generation: u64, result: RegistrationResult,
    ) -> Option<WorkerAction> {
        if self.current != Some(generation) || self.state != DiscoveryState::Starting {
            return None;
        }
        match result {
            RegistrationResult::Verified => {
                self.state = DiscoveryState::Advertised;
                None
            }
            RegistrationResult::RefusedAndRetired => {
                self.current = None;
                self.state = DiscoveryState::RegistrationRefused;
                None
            }
            RegistrationResult::NoNativeResponse => self.stop(DiscoveryState::NoNativeResponse),
            RegistrationResult::Mismatched => self.stop(DiscoveryState::RegistrationMismatch),
        }
    }

    pub(super) fn disable(&mut self) -> Option<WorkerAction> {
        self.stop(DiscoveryState::Off)
    }

    pub(super) fn network_changed(&mut self) -> Option<WorkerAction> {
        self.stop(DiscoveryState::NetworkChanged)
    }

    fn stop(&mut self, settled: DiscoveryState) -> Option<WorkerAction> {
        if !matches!(self.state, DiscoveryState::Starting | DiscoveryState::Advertised) {
            return None;
        }
        let current = self.current?;
        self.state = DiscoveryState::Stopping;
        self.after_withdrawal = settled;
        Some(WorkerAction::CancelOrWithdraw(current))
    }

    /// A late callback can retire the original uncertain lease but can
    /// never authorize a replacement; a fresh Enable is always required.
    pub(super) fn completed_withdrawal(&mut self, generation: u64, retired: bool) {
        if self.current != Some(generation) || !matches!(
            self.state, DiscoveryState::Stopping | DiscoveryState::WithdrawalUnconfirmed
        ) {
            return;
        }
        if retired {
            self.current = None;
            self.state = self.after_withdrawal;
        } else {
            self.state = DiscoveryState::WithdrawalUnconfirmed;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monolink_readiness_does_not_register_when_off_unsupported_or_scope_changed() {
        let mut unavailable = DiscoveryLifecycle::new(false);
        assert_eq!(unavailable.enable(true), None);
        assert_eq!(unavailable.state(), DiscoveryState::NotAvailable);
        let mut lifecycle = DiscoveryLifecycle::new(true);
        assert_eq!(lifecycle.enable(false), None);
        assert_eq!(lifecycle.disable(), None);
        assert_eq!(lifecycle.state(), DiscoveryState::Off);
    }

    #[test]
    fn monolink_readiness_does_not_report_advertised_before_verified_completion() {
        let mut lifecycle = DiscoveryLifecycle::new(true);
        assert_eq!(lifecycle.enable(true), Some(WorkerAction::Register(1)));
        lifecycle.completed_registration(2, RegistrationResult::Verified);
        assert_eq!(lifecycle.state(), DiscoveryState::Starting);
        lifecycle.completed_registration(1, RegistrationResult::Verified);
        assert_eq!(lifecycle.state(), DiscoveryState::Advertised);
        assert_eq!(lifecycle.network_changed(), Some(WorkerAction::CancelOrWithdraw(1)));
        assert_eq!(lifecycle.state(), DiscoveryState::Stopping);
        assert_eq!(lifecycle.enable(true), None);
        lifecycle.completed_withdrawal(1, true);
        assert_eq!(lifecycle.state(), DiscoveryState::NetworkChanged);
        assert_eq!(lifecycle.enable(true), Some(WorkerAction::Register(2)));
    }

    #[test]
    fn monolink_readiness_withdraws_uncertain_registration_and_rejects_stale_callbacks() {
        for (failure, state) in [
            (RegistrationResult::Mismatched, DiscoveryState::RegistrationMismatch),
            (RegistrationResult::NoNativeResponse, DiscoveryState::NoNativeResponse),
        ] {
            let mut lifecycle = DiscoveryLifecycle::new(true);
            assert_eq!(lifecycle.enable(true), Some(WorkerAction::Register(1)));
            assert_eq!(lifecycle.completed_registration(1, failure), Some(WorkerAction::CancelOrWithdraw(1)));
            lifecycle.completed_registration(1, RegistrationResult::Verified);
            assert_eq!(lifecycle.state(), DiscoveryState::Stopping);
            lifecycle.completed_withdrawal(1, false);
            assert_eq!(lifecycle.state(), DiscoveryState::WithdrawalUnconfirmed);
            assert_eq!(lifecycle.enable(true), None);
            lifecycle.completed_withdrawal(2, true);
            assert_eq!(lifecycle.state(), DiscoveryState::WithdrawalUnconfirmed);
            lifecycle.completed_withdrawal(1, true);
            assert_eq!(lifecycle.state(), state);
        }
    }

    #[test]
    fn monolink_readiness_handles_proven_registration_refusal_and_explicit_stop() {
        let mut lifecycle = DiscoveryLifecycle::new(true);
        assert_eq!(lifecycle.enable(true), Some(WorkerAction::Register(1)));
        assert_eq!(lifecycle.completed_registration(1, RegistrationResult::RefusedAndRetired), None);
        assert_eq!(lifecycle.state(), DiscoveryState::RegistrationRefused);
        assert_eq!(lifecycle.enable(true), Some(WorkerAction::Register(2)));
        assert_eq!(lifecycle.disable(), Some(WorkerAction::CancelOrWithdraw(2)));
        lifecycle.completed_withdrawal(2, true);
        assert_eq!(lifecycle.state(), DiscoveryState::Off);
    }
}
