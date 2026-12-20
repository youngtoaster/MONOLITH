//! Debug QA only. No caller in the product or live network test.
#![allow(dead_code)]

use super::MonitoredHost;
use crate::announcement::{
    Announcer, BoundListener, ConfirmedWifi, Effect, Inputs, Operation, Record, Status,
};
use std::{
    cell::UnsafeCell,
    ffi::c_void,
    io, mem,
    net::SocketAddr,
    num::{NonZeroU16, NonZeroU32, NonZeroU64},
    ptr,
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use windows_sys::{
    core::PCWSTR,
    Win32::{
        Foundation::{DNS_REQUEST_PENDING, ERROR_SUCCESS},
        NetworkManagement::Dns::{
            DnsServiceConstructInstance, DnsServiceDeRegister, DnsServiceFreeInstance,
            DnsServiceRegister, DnsServiceRegisterCancel, DNS_QUERY_REQUEST_VERSION1,
            DNS_SERVICE_CANCEL, DNS_SERVICE_INSTANCE, DNS_SERVICE_REGISTER_REQUEST,
        },
    },
};

const DEADLINE: Duration = Duration::from_secs(5);
const EMPTY: u64 = u64::MAX;
const ECHO_OK: u64 = 1 << 32;
const MISMATCH_SHIFT: u32 = 33;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
enum EchoMismatch { Missing = 1, Interface, Endpoint, Properties, Names }

impl EchoMismatch {
    fn unpack(value: u64) -> Option<Self> {
        match value >> MISMATCH_SHIFT {
            1 => Some(Self::Missing),
            2 => Some(Self::Interface),
            3 => Some(Self::Endpoint),
            4 => Some(Self::Properties),
            5 => Some(Self::Names),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum NativeFailure {
    Prepare, Busy, RegisterSubmit, RegisterCallback, RegisterTimeout, Echo(EchoMismatch),
    WithdrawSubmit, WithdrawCallback, WithdrawTimeout,
}

impl NativeFailure {
    fn message(self) -> &'static str {
        match self {
            Self::Prepare => "Native discovery could not prepare the record.",
            Self::Busy => "A previous native discovery request has not retired.",
            Self::RegisterSubmit => "Windows rejected the discovery registration request.",
            Self::RegisterCallback => "Windows reported a discovery registration failure.",
            Self::RegisterTimeout => "Windows did not confirm discovery registration in time.",
            Self::Echo(EchoMismatch::Missing) => "Windows did not return a discovery record to verify.",
            Self::Echo(EchoMismatch::Interface) => "Windows did not confirm the discovery record on the selected Wi-Fi interface.",
            Self::Echo(EchoMismatch::Endpoint) => "Windows did not confirm the expected discovery endpoint.",
            Self::Echo(EchoMismatch::Properties) => "Windows returned unexpected discovery properties.",
            Self::Echo(EchoMismatch::Names) => "Windows returned an unexpected discovery service or host name.",
            Self::WithdrawSubmit => "Windows rejected the discovery withdrawal request.",
            Self::WithdrawCallback => "Windows reported a discovery withdrawal failure.",
            Self::WithdrawTimeout => "Windows did not confirm discovery withdrawal in time.",
        }
    }
}

// Stay at one OS request per QA process even if a caller abandons an
// uncertain lease. A cookie is never dereferenced or reused; stale callbacks
// cannot use freed context. No renderer ever supplies this cookie.
struct CallbackLease {
    register_cookie: usize,
    deregister_cookie: usize,
    callback: Arc<Callback>,
}

static MAILBOX: Mutex<Option<CallbackLease>> = Mutex::new(None);
static NEXT_COOKIE: AtomicUsize = AtomicUsize::new(1);

struct Callback {
    expected: Record,
    original: usize,
    register: AtomicU64,
    deregister: AtomicU64,
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(Some(0)).collect()
}

// Call only on a non-null Windows-owned, nul-terminated callback field.
unsafe fn matches_wide(remote: PCWSTR, expected: &str, dns_name: bool) -> bool {
    if remote.is_null() { return false; }
    let mut cursor = remote;
    for expected in expected.bytes() {
        let actual = unsafe { *cursor };
        if actual >= 128 || if dns_name {
            !(actual as u8).eq_ignore_ascii_case(&expected)
        } else {
            actual as u8 != expected
        } {
            return false;
        }
        cursor = unsafe { cursor.add(1) };
    }
    let next = unsafe { *cursor };
    next == 0 || (dns_name && next == u16::from(b'.') && unsafe { *cursor.add(1) } == 0)
}

unsafe fn echo_mismatch(instance: *const DNS_SERVICE_INSTANCE, expected: &Record) -> Option<EchoMismatch> {
    let Some(instance) = (unsafe { instance.as_ref() }) else { return Some(EchoMismatch::Missing) };
    // Keep every existing echo check. The index in a registration request
    // constrains egress; it is distinct from the index the callback returns.
    if instance.dwInterfaceIndex != expected.interface_index.get() { return Some(EchoMismatch::Interface); }
    if instance.wPort != expected.port.get()
        || instance.ip4Address.is_null()
        || (unsafe { *instance.ip4Address }).to_ne_bytes() != expected.ipv4.octets()
        || !instance.ip6Address.is_null()
    { return Some(EchoMismatch::Endpoint); }
    if instance.dwPropertyCount != 1 || instance.keys.is_null() || instance.values.is_null()
        || !(unsafe { matches_wide(*instance.keys, "v", false) })
        || !(unsafe { matches_wide(*instance.values, "1", false) })
    { return Some(EchoMismatch::Properties); }
    if !(unsafe { matches_wide(instance.pszInstanceName, &expected.instance_fqdn, true) })
        || !(unsafe { matches_wide(instance.pszHostName, &expected.target_fqdn, true) })
    { return Some(EchoMismatch::Names); }
    None
}

#[cfg(test)]
unsafe fn exact_echo(instance: *const DNS_SERVICE_INSTANCE, expected: &Record) -> bool {
    unsafe { echo_mismatch(instance, expected) }.is_none()
}

unsafe extern "system" fn complete(
    status: u32,
    context: *const c_void,
    instance: *const DNS_SERVICE_INSTANCE,
) {
    // Keep retirement and duplicate callbacks serialized while touching any
    // native pointers retained by the lease. Registration and withdrawal
    // each have a different immutable context and request.
    let Ok(slot) = MAILBOX.lock() else { return };
    let Some(lease) = slot.as_ref() else { return };
    let cookie = context as usize;
    let mailbox = &lease.callback;
    let (stopping, out) = if cookie == lease.register_cookie {
        (false, &mailbox.register)
    } else if cookie == lease.deregister_cookie {
        (true, &mailbox.deregister)
    } else {
        return;
    };
    if out.load(Ordering::Relaxed) != EMPTY { return; }
    let registering_successfully = !stopping && status == ERROR_SUCCESS;
    let mismatch = if registering_successfully {
        unsafe { echo_mismatch(instance, &mailbox.expected) }
    } else {
        None
    };
    if !instance.is_null() && instance as usize != mailbox.original {
        // Microsoft assigns ownership of the callback's returned copy.
        unsafe { DnsServiceFreeInstance(instance) };
    }
    let value = u64::from(status) | if let Some(reason) = mismatch {
        (reason as u64) << MISMATCH_SHIFT
    } else if registering_successfully {
        ECHO_OK
    } else {
        0
    };
    // Last operation that touches native data is above this publication.
    let _ = out.compare_exchange(EMPTY, value, Ordering::Release, Ordering::Relaxed);
}

#[derive(Clone, Copy)]
enum Stage { Register, Active, Deregister, Quarantined }

struct Lease {
    cookie: usize,
    deregister_cookie: usize,
    op: Operation,
    stage: Stage,
    deadline: Option<Instant>,
    mailbox: Arc<Callback>,
    request: UnsafeCell<DNS_SERVICE_REGISTER_REQUEST>,
    deregister_request: UnsafeCell<DNS_SERVICE_REGISTER_REQUEST>,
    cancellation: UnsafeCell<DNS_SERVICE_CANCEL>,
    instance: *mut DNS_SERVICE_INSTANCE,
    // Keep input storage (and both pointer arrays) alive even though the
    // instance factory is described as allocating a separate structure.
    _name: Vec<u16>,
    _target: Vec<u16>,
    _key: Vec<u16>,
    _value: Vec<u16>,
    key_array: [PCWSTR; 1],
    value_array: [PCWSTR; 1],
    ipv4: u32,
}

/// A live asynchronous lease is never freed by implicit Drop. Proven
/// completion must explicitly retire it. Ambiguity leaks at most this one
/// bounded lease and its mailbox until the QA process goes away.
struct Custody<T>(Option<T>);
impl<T> Custody<T> {
    fn retire(mut self) {
        drop(self.0.take());
    }
}
impl<T> Drop for Custody<T> {
    fn drop(&mut self) {
        if let Some(value) = self.0.take() { mem::forget(value); }
    }
}

impl Lease {
    fn build(op: Operation, record: Record) -> io::Result<Box<Self>> {
        let cookie = NEXT_COOKIE.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(2))
            .map_err(|_| io::Error::other("Discovery operation space ended"))?;
        let key = wide("v");
        let value = wide("1");
        let name = wide(&record.instance_fqdn);
        let target = wide(&record.target_fqdn);
        let ipv4 = u32::from_ne_bytes(record.ipv4.octets());
        let mut lease = Box::new(Self {
            op, cookie, deregister_cookie: cookie + 1, stage: Stage::Register, deadline: Some(Instant::now() + DEADLINE),
            mailbox: Arc::new(Callback {
                expected: record.clone(), original: 0,
                register: AtomicU64::new(EMPTY), deregister: AtomicU64::new(EMPTY),
            }),
            request: UnsafeCell::new(DNS_SERVICE_REGISTER_REQUEST {
                Version: DNS_QUERY_REQUEST_VERSION1, InterfaceIndex: record.interface_index.get(),
                pServiceInstance: ptr::null_mut(), pRegisterCompletionCallback: Some(complete),
                pQueryContext: cookie as *mut c_void, hCredentials: ptr::null_mut(), unicastEnabled: 0,
            }),
            deregister_request: UnsafeCell::new(DNS_SERVICE_REGISTER_REQUEST {
                Version: DNS_QUERY_REQUEST_VERSION1, InterfaceIndex: record.interface_index.get(),
                pServiceInstance: ptr::null_mut(), pRegisterCompletionCallback: Some(complete),
                pQueryContext: (cookie + 1) as *mut c_void, hCredentials: ptr::null_mut(), unicastEnabled: 0,
            }),
            cancellation: UnsafeCell::new(DNS_SERVICE_CANCEL { reserved: ptr::null_mut() }),
            instance: ptr::null_mut(),
            key_array: [key.as_ptr()], value_array: [value.as_ptr()],
            _name: name, _target: target, _key: key, _value: value, ipv4,
        });
        lease.instance = unsafe {
            DnsServiceConstructInstance(
                lease._name.as_ptr(), lease._target.as_ptr(), &lease.ipv4, ptr::null(),
                record.port.get(), 0, 0, 1, lease.key_array.as_ptr(), lease.value_array.as_ptr(),
            )
        };
        if lease.instance.is_null() { return Err(io::Error::other("Discovery record unavailable")); }
        lease.request.get_mut().pServiceInstance = lease.instance;
        lease.deregister_request.get_mut().pServiceInstance = lease.instance;
        // No Arc clones exist before the scoped publication below.
        Arc::get_mut(&mut lease.mailbox).expect("unpublished mailbox").original = lease.instance as usize;
        Ok(lease)
    }

    fn claim_mailbox(&self) -> io::Result<()> {
        let mut slot = MAILBOX.lock().map_err(|_| io::Error::other("Discovery unavailable"))?;
        if slot.is_some() { return Err(io::Error::other("A discovery lease has not retired")); }
        *slot = Some(CallbackLease {
            register_cookie: self.cookie,
            deregister_cookie: self.deregister_cookie,
            callback: Arc::clone(&self.mailbox),
        });
        Ok(())
    }

    fn register(&mut self) -> bool {
        unsafe { DnsServiceRegister(self.request.get(), self.cancellation.get()) == DNS_REQUEST_PENDING as u32 }
    }

    fn cancel(&mut self) {
        // A cancellation return value is not evidence that callback and
        // request ownership have ended. Wait for the terminal delivery.
        let _ = unsafe { DnsServiceRegisterCancel(self.cancellation.get()) };
        self.deadline = Some(Instant::now() + DEADLINE);
    }

    fn deregister(&mut self) -> bool {
        self.stage = Stage::Deregister;
        self.deadline = Some(Instant::now() + DEADLINE);
        // The original nonzero-index request must remain stable until the
        // async callback. Microsoft requires a null cancel handle here.
        unsafe { DnsServiceDeRegister(self.deregister_request.get(), ptr::null_mut()) == DNS_REQUEST_PENDING as u32 }
    }

    fn detach_mailbox(&self) {
        if let Ok(mut slot) = MAILBOX.lock() {
            if matches!(slot.as_ref(), Some(lease) if lease.register_cookie == self.cookie) {
                *slot = None;
            }
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        // Only a failed construction or explicit, proven retirement reaches
        // this destructor; Custody otherwise keeps the lease intact.
        self.detach_mailbox();
        if !self.instance.is_null() {
            unsafe { DnsServiceFreeInstance(self.instance) };
        }
    }
}

/// Native-only, opt-in gate inputs. No renderer, discovery packet or pairing
/// code can provide the private interface index or the actual bound socket.
#[derive(Clone, Copy)]
pub(super) struct QaScope<'a> {
    pub capability: bool,
    pub opted_in: bool,
    pub app_open: bool,
    pub project: Option<NonZeroU64>,
    pub host: Option<&'a MonitoredHost>,
    pub route_epoch: NonZeroU64,
    pub listener_epoch: NonZeroU64,
    pub ephemeral_suffix: &'a str,
}

impl QaScope<'_> {
    pub(crate) fn checked(&self) -> Inputs<'_> {
        let Some(host) = self.host.filter(|_| self.capability && self.opted_in && self.app_open && self.project.is_some())
            else { return Inputs::default() };
        if host.monitor.is_revoked() || host.selected.still_connected().is_err() { return Inputs::default(); }
        let Ok(listener) = host.host.listener.lock() else { return Inputs::default() };
        let Some(SocketAddr::V4(socket)) = listener.as_ref().and_then(|listener| listener.local_addr().ok())
            else { return Inputs::default() };
        let (Some(index), Some(port)) = (NonZeroU32::new(host.selected.index), NonZeroU16::new(socket.port()))
            else { return Inputs::default() };
        if !socket.ip().is_private() || *socket.ip() != host.selected.address || host.monitor.is_revoked() {
            return Inputs::default();
        }
        Inputs {
            capability: self.capability, opted_in: self.opted_in, app_open: self.app_open,
            safe_project_generation: self.project,
            selected_wifi_now: Some(ConfirmedWifi { index, ipv4: host.selected.address, route_epoch: self.route_epoch }),
            listener_now: Some(BoundListener { ipv4: *socket.ip(), port, lease: self.listener_epoch }),
            fresh_suffix: Some(self.ephemeral_suffix),
        }
    }
}

#[derive(Default)]
pub(super) struct QaAnnouncer {
    policy: Announcer,
    lease: Option<Custody<Box<Lease>>>,
    failed_echo: bool,
    registration_failure: Option<NativeFailure>,
    withdrawal_failure: Option<NativeFailure>,
}

impl QaAnnouncer {
    /// Called by a future, dedicated native worker; never the UI thread.
    /// No production worker or continuous timer is registered by this module.
    pub fn tick(&mut self, scope: QaScope<'_>) -> Status {
        let input = if self.failed_echo { Inputs::default() } else { scope.checked() };
        if let Some(effect) = self.policy.refresh(input.clone()) { self.apply(effect, &input); }
        if let Some(lease) = self.lease.as_mut().and_then(|owner| owner.0.as_mut()) {
            if lease.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                lease.deadline = None;
                let op = lease.op;
                match lease.stage {
                    Stage::Register => { self.registration_failure.get_or_insert(NativeFailure::RegisterTimeout); }
                    Stage::Deregister => { self.withdrawal_failure.get_or_insert(NativeFailure::WithdrawTimeout); }
                    _ => {}
                }
                if let Some(effect) = self.policy.deadline_elapsed(op) { self.apply(effect, &input); }
            }
        }
        self.poll(scope);
        if self.failed_echo { Status::Unavailable } else { self.policy.status() }
    }

    /// Withdraw immediately and keep polling the original lease until its
    /// exact terminal callback; closing never permits another registration.
    #[cfg(feature = "windows-discovery-physical-proof")]
    pub(super) fn native_lease_retired(&self) -> bool { self.lease.is_none() }

    pub(super) fn registration_diagnostic(&self) -> Option<&'static str> {
        self.registration_failure.map(NativeFailure::message)
    }

    pub(super) fn withdrawal_diagnostic(&self) -> Option<&'static str> {
        self.withdrawal_failure.map(NativeFailure::message)
    }

    pub fn close(&mut self) {
        if let Some(effect) = self.policy.close() { self.apply(effect, &Inputs::default()); }
    }

    fn apply(&mut self, effect: Effect, input: &Inputs<'_>) {
        match effect {
            Effect::Register(op, record) => {
                let failure = match Lease::build(op, record) {
                    Err(_) => NativeFailure::Prepare,
                    Ok(mut lease) => {
                        if lease.claim_mailbox().is_err() {
                            NativeFailure::Busy
                        } else if lease.register() {
                            self.lease = Some(Custody(Some(lease)));
                            return;
                        } else {
                            // Only PENDING establishes an asynchronous registration.
                            NativeFailure::RegisterSubmit
                        }
                    }
                };
                self.registration_failure.get_or_insert(failure);
                self.policy.registration_finished(op, false, input.clone());
            }
            Effect::CancelRegistration(op) => {
                if let Some(lease) = self.lease.as_mut().and_then(|owner| owner.0.as_mut()).filter(|lease| lease.op == op) {
                    lease.cancel();
                }
            }
            Effect::Deregister(op, record) => {
                if let Some(lease) = self.lease.as_mut().and_then(|owner| owner.0.as_mut()).filter(|lease| lease.op == op) {
                    if lease.mailbox.expected == record && lease.deregister() { return; }
                    lease.stage = Stage::Quarantined;
                    lease.deadline = None;
                }
                // Keep the original request/pointers alive on uncertainty.
                self.withdrawal_failure.get_or_insert(NativeFailure::WithdrawSubmit);
                self.policy.deregistration_finished(op, false);
            }
        }
    }

    fn poll(&mut self, scope: QaScope<'_>) {
        let Some(lease) = self.lease.as_mut().and_then(|owner| owner.0.as_mut()) else { return };
        let op = lease.op;
        match lease.stage {
            Stage::Register => {
                let result = lease.mailbox.register.load(Ordering::Acquire);
                if result == EMPTY { return; }
                lease.deadline = None;
                let registered = result as u32 == ERROR_SUCCESS;
                let verified = result & ECHO_OK != 0;
                if registered && !verified {
                    self.failed_echo = true;
                    self.registration_failure.get_or_insert(EchoMismatch::unpack(result)
                        .map_or(NativeFailure::RegisterCallback, NativeFailure::Echo));
                } else if !registered {
                    self.registration_failure.get_or_insert(NativeFailure::RegisterCallback);
                }
                if registered { lease.stage = Stage::Active; }
                else if let Some(owned) = self.lease.take() { owned.retire(); }
                let checked = if verified { scope.checked() } else { Inputs::default() };
                if let Some(effect) = self.policy.registration_finished(op, registered, checked.clone()) {
                    self.apply(effect, &checked);
                }
            }
            Stage::Deregister => {
                let result = lease.mailbox.deregister.load(Ordering::Acquire);
                if result == EMPTY { return; }
                lease.deadline = None;
                let removed = result as u32 == ERROR_SUCCESS;
                if removed {
                    if let Some(owned) = self.lease.take() { owned.retire(); }
                } else {
                    lease.stage = Stage::Quarantined;
                    self.withdrawal_failure.get_or_insert(NativeFailure::WithdrawCallback);
                }
                self.policy.deregistration_finished(op, removed);
            }
            Stage::Active | Stage::Quarantined => {}
        }
    }
}

impl Drop for QaAnnouncer {
    fn drop(&mut self) {
        // Best effort only. The worker contract requires explicit close and
        // terminal polling. Custody intentionally retains uncertain memory.
        self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;
    static DROPS: AtomicU32 = AtomicU32::new(0);
    struct Probe;
    impl Drop for Probe { fn drop(&mut self) { DROPS.fetch_add(1, Ordering::Relaxed); } }

    #[test]
    fn windows_discovery_mock_only_confirmed_retirement_reclaims_context() {
        drop(Custody(Some(Probe)));
        assert_eq!(DROPS.load(Ordering::Relaxed), 0);
        Custody(Some(Probe)).retire();
        assert_eq!(DROPS.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn windows_discovery_mock_callback_ignores_stale_cookies_and_keeps_slots_separate() {
        let record = Record {
            interface_index: NonZeroU32::new(9).unwrap(),
            ipv4: "192.168.0.13".parse().unwrap(),
            port: NonZeroU16::new(49152).unwrap(),
            instance_fqdn: "MONOLITH Studio RXZ123._monolink._tcp.local".into(),
            target_fqdn: "monolink-rxz123.local".into(),
        };
        let mailbox = Arc::new(Callback {
            expected: record, original: 0,
            register: AtomicU64::new(EMPTY), deregister: AtomicU64::new(EMPTY),
        });
        let cookie = 41usize;
        *MAILBOX.lock().unwrap() = Some(CallbackLease {
            register_cookie: cookie, deregister_cookie: cookie + 1, callback: Arc::clone(&mailbox),
        });
        unsafe { complete(8, (cookie - 1) as *const c_void, ptr::null()) };
        assert_eq!(mailbox.register.load(Ordering::Acquire), EMPTY);
        unsafe { complete(8, cookie as *const c_void, ptr::null()) };
        assert_eq!(mailbox.register.load(Ordering::Acquire), 8);
        assert_eq!(mailbox.deregister.load(Ordering::Acquire), EMPTY);
        // A duplicate registering callback (including success) cannot
        // complete withdrawal after its distinct request has been launched.
        unsafe { complete(0, cookie as *const c_void, ptr::null()) };
        assert_eq!(mailbox.deregister.load(Ordering::Acquire), EMPTY);
        unsafe { complete(0, (cookie + 1) as *const c_void, ptr::null()) };
        assert_eq!(mailbox.register.load(Ordering::Acquire), 8);
        assert_eq!(mailbox.deregister.load(Ordering::Acquire), 0);
        *MAILBOX.lock().unwrap() = None;
        unsafe { complete(9, cookie as *const c_void, ptr::null()) };
        assert_eq!(mailbox.deregister.load(Ordering::Acquire), 0);
    }

    #[test]
    fn windows_discovery_inbox_constructs_exact_payload_without_registration() {
        let record = Record {
            interface_index: NonZeroU32::new(9).unwrap(),
            ipv4: "192.168.0.13".parse().unwrap(),
            port: NonZeroU16::new(49152).unwrap(),
            instance_fqdn: "MONOLITH Studio RXZ123._monolink._tcp.local".into(),
            target_fqdn: "monolink-rxz123.local".into(),
        };
        // Real dnsapi.dll allocation/free. Deliberately do NOT claim the
        // mailbox, invoke register/deregister, or require a runner adapter.
        let mut lease = Lease::build(NonZeroU64::new(1).unwrap(), record.clone()).unwrap();
        let registration = lease.request.get_mut();
        let withdrawal = lease.deregister_request.get_mut();
        assert_eq!(registration.InterfaceIndex, record.interface_index.get());
        assert_eq!(withdrawal.InterfaceIndex, registration.InterfaceIndex);
        assert_eq!(registration.unicastEnabled, 0);
        assert_eq!(withdrawal.unicastEnabled, 0);
        assert!(registration.hCredentials.is_null());
        assert!(withdrawal.hCredentials.is_null());
        assert_ne!(registration.pQueryContext, withdrawal.pQueryContext);
        assert_eq!(registration.pServiceInstance, withdrawal.pServiceInstance);
        // Construction has no interface argument; only the Windows request
        // selects it. The callback separately verifies the actual OS index.
        let mut body = unsafe { *lease.instance };
        assert_eq!(body.dwInterfaceIndex, 0);
        body.dwInterfaceIndex = record.interface_index.get();
        assert!(unsafe { exact_echo(&body, &record) });
    }

    #[test]
    fn windows_discovery_mock_sanitized_failure_roundtrips_without_native_payload() {
        for reason in [EchoMismatch::Missing, EchoMismatch::Interface, EchoMismatch::Endpoint,
            EchoMismatch::Properties, EchoMismatch::Names] {
            let value = (reason as u64) << MISMATCH_SHIFT;
            assert_eq!(EchoMismatch::unpack(value), Some(reason));
            assert_eq!(value & ECHO_OK, 0);
            assert_eq!(value as u32, ERROR_SUCCESS);
            assert!(!NativeFailure::Echo(reason).message().chars().any(|c| c.is_ascii_digit()));
        }
        assert_eq!(EchoMismatch::unpack(ECHO_OK), None);
        assert_ne!(NativeFailure::RegisterSubmit.message(), NativeFailure::RegisterCallback.message());
        assert_ne!(NativeFailure::RegisterTimeout.message(), NativeFailure::WithdrawTimeout.message());
    }

    #[test]
    fn windows_discovery_mock_callback_rejects_os_fallbacks() {
        let mut name = wide("MONOLITH Studio RXZ123._monolink._tcp.local");
        let mut target = wide("monolink-rxz123.local");
        let mut key = wide("v");
        let mut version = wide("1");
        let mut keys = [key.as_mut_ptr()];
        let mut values = [version.as_mut_ptr()];
        let record = Record {
            interface_index: NonZeroU32::new(9).unwrap(),
            ipv4: "192.168.0.13".parse().unwrap(),
            port: NonZeroU16::new(49152).unwrap(),
            instance_fqdn: "MONOLITH Studio RXZ123._monolink._tcp.local".into(),
            target_fqdn: "monolink-rxz123.local".into(),
        };
        let mut ip = u32::from_ne_bytes(record.ipv4.octets());
        let mut instance = DNS_SERVICE_INSTANCE {
            pszInstanceName: name.as_mut_ptr(), pszHostName: target.as_mut_ptr(), ip4Address: &mut ip,
            ip6Address: ptr::null_mut(), wPort: record.port.get(), wPriority: 0, wWeight: 0,
            dwPropertyCount: 1, keys: keys.as_mut_ptr(), values: values.as_mut_ptr(), dwInterfaceIndex: 9,
        };
        assert!(unsafe { exact_echo(&instance, &record) });
        assert_eq!(unsafe { echo_mismatch(ptr::null(), &record) }, Some(EchoMismatch::Missing));
        instance.dwInterfaceIndex = 0;
        assert_eq!(unsafe { echo_mismatch(&instance, &record) }, Some(EchoMismatch::Interface));
        instance.dwInterfaceIndex = 9;
        instance.dwPropertyCount = 2;
        assert_eq!(unsafe { echo_mismatch(&instance, &record) }, Some(EchoMismatch::Properties));
        instance.dwPropertyCount = 1;
        let mut machine = wide("NOT-THE-SYNTHETIC-HOST.local");
        instance.pszHostName = machine.as_mut_ptr();
        assert_eq!(unsafe { echo_mismatch(&instance, &record) }, Some(EchoMismatch::Names));
    }
}
