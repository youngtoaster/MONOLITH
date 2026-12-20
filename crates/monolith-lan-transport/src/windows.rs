//! Exact Windows interface and routing checks. No firewall modification.
#[cfg(all(feature = "windows-discovery-qa", debug_assertions))]
#[path = "windows_announcement.rs"]
pub(crate) mod announcement;
#[cfg(all(feature = "windows-discovery-dryrun-qa", debug_assertions))]
#[path = "windows_discovery_plan.rs"]
pub(crate) mod discovery_plan;
use crate::{denied, monitor::LinkMonitor, Host, PairingCode, PrivateInterface};
use std::sync::Arc;
use std::{
    ffi::c_void,
    io,
    mem::{zeroed, MaybeUninit},
    net::Ipv4Addr,
    ptr::{null, null_mut},
    slice,
};
use windows_sys::{
    core::GUID,
    Win32::{
        NetworkManagement::{
            IpHelper::{
                FreeMibTable, GetBestInterfaceEx, GetBestRoute2, GetIfEntry2,
                GetUnicastIpAddressTable, IF_TYPE_IEEE80211, MIB_IF_ROW2,
                MIB_IPFORWARD_ROW2, MIB_UNICASTIPADDRESS_TABLE,
            },
            Ndis::{
                IfOperStatusUp, MediaConnectStateConnected, NET_IF_ADMIN_STATUS_UP,
                TUNNEL_TYPE_NONE,
            },
        },
        Networking::WinSock::{
            IpDadStatePreferred, AF_INET, IN_ADDR, IN_ADDR_0, SOCKADDR, SOCKADDR_IN, SOCKADDR_INET,
        },
    },
};

#[path = "windows_nlm.rs"]
mod nlm;

type GuidParts = (u32, u16, u16, [u8; 8]);
const ZERO_GUID: GuidParts = (0, 0, 0, [0; 8]);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum PreflightGate {
    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    NoAddress,
    NoPreferredPrivateIpv4,
    NoPhysicalWifi,
    ProfileUnavailable,
    ProfileStale,
    ProfileAmbiguous,
    NotWindowsPrivate,
    WindowsPublic,
    Ready,
    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    QaPublicReady,
    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    QaProfileUnknownReady,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProfilePolicy {
    PrivateOnly,
    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    SupervisedListing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProfileIdentity {
    Private(nlm::NlmPin),
    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    QaPublic(nlm::NlmPin),
    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    QaProfileUnknown,
}

struct Table(*mut MIB_UNICASTIPADDRESS_TABLE);
impl Drop for Table {
    fn drop(&mut self) {
        // Valid opaque allocation returned by GetUnicastIpAddressTable.
        unsafe { FreeMibTable(self.0.cast::<c_void>()) }
    }
}
fn code(result: u32) -> io::Result<()> {
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::from_raw_os_error(result as i32))
    }
}
fn read_ip(addr: SOCKADDR_INET) -> Option<Ipv4Addr> {
    // SOCKADDR_INET is tagged by its common address family field.
    unsafe {
        (addr.si_family == AF_INET)
            .then(|| Ipv4Addr::from(addr.Ipv4.sin_addr.S_un.S_addr.to_ne_bytes()))
    }
}
fn make_ip(ip: Ipv4Addr) -> SOCKADDR_INET {
    SOCKADDR_INET {
        Ipv4: SOCKADDR_IN {
            sin_family: AF_INET,
            sin_port: 0,
            sin_addr: IN_ADDR {
                S_un: IN_ADDR_0 {
                    S_addr: u32::from_ne_bytes(ip.octets()),
                },
            },
            sin_zero: [0; 8],
        },
    }
}
fn guid(g: GUID) -> GuidParts {
    (g.data1, g.data2, g.data3, g.data4)
}
fn link_is_physical(row: &MIB_IF_ROW2) -> bool {
    let flags = row.InterfaceAndOperStatusFlags._bitfield;
    // HardwareInterface (bit 0); exclude FilterInterface (bit 1), require
    // ConnectorPresent (bit 2), reject unauthenticated/disconnected/paused/
    // low-power (bits 3-6). Keep Wi-Fi hardware that reports these truthfully.
    flags & 0b0111_1111 == 0b0000_0101
        && row.Type == IF_TYPE_IEEE80211
        && row.TunnelType == TUNNEL_TYPE_NONE
        && row.OperStatus == IfOperStatusUp
        && row.AdminStatus == NET_IF_ADMIN_STATUS_UP
        && row.MediaConnectState == MediaConnectStateConnected
        && row.PhysicalAddressLength == 6
        && guid(row.InterfaceGuid) != ZERO_GUID
        && guid(row.NetworkGuid) != ZERO_GUID
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    pub address: Ipv4Addr,
    pub prefix: u8,
    pub label: String,
    luid: u64,
    index: u32,
    adapter: GuidParts,
    ndis_network: GuidParts,
    profile_policy: ProfilePolicy,
    profile: ProfileIdentity,
}
impl Selection {
    pub fn id(&self) -> String {
        format!("{:016x}@{}", self.luid, self.address)
    }
    fn same_link(&self, other: &Self) -> bool {
        self.address == other.address
            && self.prefix == other.prefix
            && self.luid == other.luid
            && self.index == other.index
            && self.adapter == other.adapter
            && self.ndis_network == other.ndis_network
            && self.profile_policy == other.profile_policy
            && self.profile == other.profile
    }
    pub fn still_connected(&self) -> io::Result<()> {
        if interfaces_observed(self.profile_policy, |_| {})?
            .iter()
            .any(|current| self.same_link(current))
        {
            Ok(())
        } else {
            Err(denied())
        }
    }
    pub fn still_direct_to(&self, peer: Ipv4Addr) -> io::Result<()> {
        self.still_connected()?;
        let iface = PrivateInterface::selected(self.address, self.prefix)?;
        if !iface.permits(peer) {
            return Err(denied());
        }
        let src = make_ip(self.address);
        let dst = make_ip(peer);
        let mut best = MaybeUninit::<MIB_IPFORWARD_ROW2>::uninit();
        let mut best_src = MaybeUninit::<SOCKADDR_INET>::uninit();
        // Resolve the system-winning interface first. GetBestRoute2 then
        // requires an explicit interface and supplies its route and source.
        unsafe {
            let mut best_index = 0;
            code(GetBestInterfaceEx(
                (&dst as *const SOCKADDR_INET).cast::<SOCKADDR>(),
                &mut best_index,
            ))?;
            if best_index != self.index {
                return Err(denied());
            }
            code(GetBestRoute2(
                null(),
                best_index,
                &src,
                &dst,
                0,
                best.as_mut_ptr(),
                best_src.as_mut_ptr(),
            ))?;
            let best = best.assume_init();
            if best.InterfaceLuid.Value != self.luid
                || best.InterfaceIndex != self.index
                || best.Loopback != 0
                || best.DestinationPrefix.PrefixLength < self.prefix
                || read_ip(best.NextHop) != Some(Ipv4Addr::UNSPECIFIED)
                || read_ip(best_src.assume_init()) != Some(self.address)
            {
                return Err(denied());
            }
        }
        Ok(())
    }
    pub fn start(&self) -> io::Result<(MonitoredHost, PairingCode)> {
        if self.profile_policy != ProfilePolicy::PrivateOnly {
            return Err(denied());
        }
        self.start_inner(true)
    }

    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    fn start_supervised_listing(&self) -> io::Result<MonitoredHost> {
        if self.profile_policy != ProfilePolicy::SupervisedListing {
            return Err(denied());
        }
        let (host, _unused_invitation) = self.start_inner(false)?;
        Ok(host)
    }

    fn start_inner(&self, allow_accept: bool) -> io::Result<(MonitoredHost, PairingCode)> {
        self.still_connected()?;
        let selected = self.clone();
        let (host, code) = Host::start_guarded(
            PrivateInterface::selected(self.address, self.prefix)?,
            move |peer| selected.still_direct_to(peer),
        )?;
        let host = Arc::new(host);
        let validate = Arc::clone(&host);
        let stop = Arc::clone(&host);
        let current = self.clone();
        let monitor = LinkMonitor::start(
            move || match validate.authenticated_peer() {
                Some(peer) => current.still_direct_to(peer),
                None => current.still_connected(),
            },
            move || stop.stop(),
        )?;
        Ok((MonitoredHost {
            host,
            monitor,
            allow_accept,
            #[cfg(all(feature = "windows-discovery-qa", debug_assertions))]
            selected: self.clone(),
        }, code))
    }
}

/// Re-read selection data from Windows; renderer ids are opaque lookup keys.
pub fn select(id: &str) -> io::Result<Selection> {
    select_from(id, interfaces()?)
}

fn select_from(id: &str, items: Vec<Selection>) -> io::Result<Selection> {
    let mut matches = items.into_iter().filter(|x| x.id() == id);
    let selection = matches.next().ok_or_else(denied)?;
    if matches.next().is_some() {
        return Err(denied());
    }
    Ok(selection)
}

pub fn interfaces() -> io::Result<Vec<Selection>> {
    interfaces_observed(ProfilePolicy::PrivateOnly, |_| {})
}

#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
fn qa_interfaces() -> io::Result<(Vec<Selection>, &'static str)> {
    let mut gate = PreflightGate::NoAddress;
    let selections = interfaces_observed(ProfilePolicy::SupervisedListing, |observed| gate = gate.max(observed))?;
    Ok((selections, match gate {
        PreflightGate::NoAddress => "No IPv4 address was found.",
        PreflightGate::NoPreferredPrivateIpv4 => "No preferred private IPv4 address passed the test.",
        PreflightGate::NoPhysicalWifi => "No eligible physical Wi-Fi adapter was found.",
        PreflightGate::ProfileUnavailable => "Windows did not expose a network profile for the eligible adapter.",
        PreflightGate::ProfileStale => "Windows reports a disconnected or changed network association. No discovery was started.",
        PreflightGate::ProfileAmbiguous => "Windows reports conflicting network associations for the eligible adapter. No discovery was started.",
        PreflightGate::NotWindowsPrivate => "Windows reports a managed or unsupported Wi-Fi profile. No discovery was started.",
        PreflightGate::WindowsPublic => "Windows marks the eligible Wi-Fi profile Public.",
        PreflightGate::Ready => "An eligible physical Wi-Fi adapter is ready (Windows profile: Private).",
        PreflightGate::QaPublicReady => "An eligible physical Wi-Fi adapter is ready (Windows profile: Public). No profile change is needed.",
        PreflightGate::QaProfileUnknownReady => "An eligible physical Wi-Fi adapter is ready. Windows did not report its profile; the supervised listing test can still be used.",
    }))
}

fn interfaces_observed(policy: ProfilePolicy, mut observe: impl FnMut(PreflightGate)) -> io::Result<Vec<Selection>> {
    let mut raw = null_mut();
    // Windows owns the allocation until FreeMibTable. Table can include
    // padding before its first entry, so use the generated repr(C) field.
    unsafe {
        code(GetUnicastIpAddressTable(AF_INET, &mut raw))?;
    }
    if raw.is_null() {
        return Err(denied());
    }
    let table = Table(raw);
    let count = unsafe { (*table.0).NumEntries } as usize;
    if count > 4096 {
        return Err(denied());
    }
    let rows = unsafe {
        slice::from_raw_parts(std::ptr::addr_of!((*table.0).Table).cast::<windows_sys::Win32::NetworkManagement::IpHelper::MIB_UNICASTIPADDRESS_ROW>(), count)
    };
    let mut out = Vec::new();
    for addr in rows {
        observe(PreflightGate::NoPreferredPrivateIpv4);
        if addr.SkipAsSource != 0 || addr.DadState != IpDadStatePreferred || addr.ValidLifetime == 0
        {
            continue;
        }
        let Some(address) = read_ip(addr.Address) else {
            continue;
        };
        let prefix = addr.OnLinkPrefixLength;
        if PrivateInterface::selected(address, prefix).is_err() {
            continue;
        }
        observe(PreflightGate::NoPhysicalWifi);
        // GetIfEntry2 uses either LUID or index as input. Remaining bytes may
        // be zeroed because this is a C struct of integers and value arrays.
        let mut row: MIB_IF_ROW2 = unsafe { zeroed() };
        row.InterfaceLuid = addr.InterfaceLuid;
        if unsafe { GetIfEntry2(&mut row) } != 0
            || row.InterfaceIndex != addr.InterfaceIndex
            || !link_is_physical(&row)
        {
            continue;
        }
        let adapter = guid(row.InterfaceGuid);
        let classified = match policy {
            ProfilePolicy::PrivateOnly => nlm::private_profile(adapter)
                .map(|pin| (ProfileIdentity::Private(pin), PreflightGate::Ready)),
            #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
            ProfilePolicy::SupervisedListing => nlm::supervised_listing_profile(adapter),
        };
        let (profile, ready) = match classified {
            Ok(value) => value,
            Err(gate) => {
                observe(gate);
                continue;
            }
        };
        observe(ready);
        let guid_len = row
            .Alias
            .iter()
            .position(|c| *c == 0)
            .unwrap_or(row.Alias.len());
        let label = String::from_utf16_lossy(&row.Alias[..guid_len])
            .chars()
            .filter(|c| !c.is_control())
            .take(80)
            .collect::<String>();
        out.push(Selection {
            address,
            prefix,
            label,
            luid: unsafe { row.InterfaceLuid.Value },
            index: row.InterfaceIndex,
            adapter,
            ndis_network: guid(row.NetworkGuid),
            profile_policy: policy,
            profile,
        });
    }
    out.sort_by_key(Selection::id);
    out.dedup_by(|a, b| a.same_link(b));
    Ok(out)
}

pub struct MonitoredHost {
    host: Arc<Host>,
    monitor: LinkMonitor,
    allow_accept: bool,
    #[cfg(all(feature = "windows-discovery-qa", debug_assertions))]
    selected: Selection,
}
impl MonitoredHost {
    pub fn try_accept(&self) -> io::Result<Option<crate::PendingHost>> {
        if !self.allow_accept || self.monitor.is_revoked() {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "Windows LAN route was revoked",
            ));
        }
        self.host.try_accept()
    }
    pub fn stop(&self) {
        self.monitor.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::NetworkManagement::IpHelper::IF_TYPE_ETHERNET_CSMACD;


    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    #[test]
    fn windows_discovery_unknown_profile_still_requires_same_network_and_has_no_pairing_start() {
        let selection = Selection {
            address: Ipv4Addr::new(192, 168, 2, 17),
            prefix: 24,
            label: String::new(),
            luid: 13,
            index: 17,
            adapter: (31, 0, 0, [0; 8]),
            ndis_network: (47, 0, 0, [0; 8]),
            profile_policy: ProfilePolicy::SupervisedListing,
            profile: ProfileIdentity::QaProfileUnknown,
        };
        let same_address_different_wifi = Selection {
            ndis_network: (73, 0, 0, [0; 8]),
            ..selection.clone()
        };
        assert!(!selection.same_link(&same_address_different_wifi));
        assert!(selection.start().is_err());
        assert!(select_from(&selection.id(), vec![selection.clone(), same_address_different_wifi]).is_err());
    }

    #[test]
    fn windows_discovery_only_physical_wifi_is_eligible_before_private_profile_and_route_checks() {
        let mut row: MIB_IF_ROW2 = unsafe { zeroed() };
        row.InterfaceAndOperStatusFlags._bitfield = 0b0000_0101;
        row.Type = IF_TYPE_IEEE80211;
        row.TunnelType = TUNNEL_TYPE_NONE;
        row.OperStatus = IfOperStatusUp;
        row.AdminStatus = NET_IF_ADMIN_STATUS_UP;
        row.MediaConnectState = MediaConnectStateConnected;
        row.PhysicalAddressLength = 6;
        row.InterfaceGuid.data1 = 1;
        row.NetworkGuid.data1 = 2;
        assert!(link_is_physical(&row));
        row.InterfaceGuid.data1 = 0;
        assert!(!link_is_physical(&row));
        row.InterfaceGuid.data1 = 1;
        row.NetworkGuid.data1 = 0;
        assert!(!link_is_physical(&row));
        row.NetworkGuid.data1 = 2;
        row.Type = IF_TYPE_ETHERNET_CSMACD;
        assert!(!link_is_physical(&row));
        row.Type = IF_TYPE_IEEE80211;
        row.InterfaceAndOperStatusFlags._bitfield = 0b0000_0100;
        assert!(!link_is_physical(&row));
    }
}

#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
#[path = "windows_discovery_physical.rs"]
pub mod nearby_windows_qa;

#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
#[path = "windows_in_app_listing.rs"]
pub mod in_app_listing;
