//! Read-only Windows readiness for the in-app MONOLINK panel.
//! Do not add discovery or transport to this capability: the checked, scoped
//! advertiser must separately prove start, stop and network-change behavior.
use serde::Serialize;
use tauri::WebviewWindow;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WiFiReadiness {
    Ready,
    NoEligibleLink,
    Ambiguous,
    Unavailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum LinkReadiness {
    NotAvailable,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonoLinkStatus {
    wifi: WiFiReadiness,
    discovery: LinkReadiness,
    pairing: LinkReadiness,
}

fn status(wifi: WiFiReadiness) -> MonoLinkStatus {
    MonoLinkStatus {
        wifi,
        discovery: LinkReadiness::NotAvailable,
        pairing: LinkReadiness::NotAvailable,
    }
}

#[cfg(any(windows, test))]
fn trusted_local_origin(scheme: &str, host: Option<&str>, port: Option<u16>, label: &str) -> bool {
    label == "main" && port.is_none() && matches!((scheme, host),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")))
}

#[tauri::command]
pub async fn get_monolink_windows_status(window: WebviewWindow) -> MonoLinkStatus {
    #[cfg(windows)]
    {
        let authorized = |window: &WebviewWindow| window.url().ok().is_some_and(|url| {
            trusted_local_origin(url.scheme(), url.host_str(), url.port(), window.label())
                && url.username().is_empty() && url.password().is_none()
        });
        if authorized(&window) {
            let inspected = tauri::async_runtime::spawn_blocking(windows_wifi::inspect)
                .await
                .unwrap_or(WiFiReadiness::Unavailable);
            if authorized(&window) {
                return status(inspected);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = window;
    status(WiFiReadiness::Unavailable)
}

#[cfg(any(windows, test))]
fn summarize(count: usize) -> WiFiReadiness {
    match count {
        0 => WiFiReadiness::NoEligibleLink,
        1 => WiFiReadiness::Ready,
        _ => WiFiReadiness::Ambiguous,
    }
}

#[cfg(any(windows, test))]
fn usable_ipv4(ip: std::net::Ipv4Addr, prefix: u8) -> bool {
    if !ip.is_private() || !(16..=30).contains(&prefix) {
        return false;
    }
    let host_mask = (1u32 << (32 - prefix)) - 1;
    let host = u32::from(ip) & host_mask;
    host != 0 && host != host_mask
}

#[cfg(windows)]
mod windows_wifi {
    use super::{summarize, usable_ipv4, WiFiReadiness};
    use std::{mem::zeroed, net::Ipv4Addr, ptr, slice};
    use windows_sys::{
        core::GUID,
        Win32::{
            NetworkManagement::{
                IpHelper::{
                    FreeMibTable, GetIfEntry2, GetUnicastIpAddressTable, IF_TYPE_IEEE80211,
                    MIB_IF_ROW2, MIB_UNICASTIPADDRESS_ROW, MIB_UNICASTIPADDRESS_TABLE,
                },
                Ndis::{
                    IfOperStatusUp, MediaConnectStateConnected, NET_IF_ADMIN_STATUS_UP,
                    TUNNEL_TYPE_NONE,
                },
            },
            Networking::WinSock::{IpDadStatePreferred, AF_INET},
        },
    };

    struct Table(*mut MIB_UNICASTIPADDRESS_TABLE);
    impl Drop for Table {
        fn drop(&mut self) {
            // The IP Helper API owns this allocation and requires FreeMibTable.
            unsafe { FreeMibTable(self.0.cast()) }
        }
    }

    fn has_guid(guid: GUID) -> bool {
        guid.data1 != 0 || guid.data2 != 0 || guid.data3 != 0 || guid.data4 != [0; 8]
    }

    fn physical(row: &MIB_IF_ROW2) -> bool {
        // Hardware + connector; reject filters, unauthenticated, disconnected,
        // paused and low-power states. This is not a Windows Public/Private test.
        row.InterfaceAndOperStatusFlags._bitfield & 0b0111_1111 == 0b0000_0101
            && row.Type == IF_TYPE_IEEE80211
            && row.TunnelType == TUNNEL_TYPE_NONE
            && row.OperStatus == IfOperStatusUp
            && row.AdminStatus == NET_IF_ADMIN_STATUS_UP
            && row.MediaConnectState == MediaConnectStateConnected
            && row.PhysicalAddressLength == 6
            && has_guid(row.InterfaceGuid)
            && has_guid(row.NetworkGuid)
    }

    pub(super) fn inspect() -> WiFiReadiness {
        let mut raw = ptr::null_mut();
        if unsafe { GetUnicastIpAddressTable(AF_INET, &mut raw) } != 0 || raw.is_null() {
            return WiFiReadiness::Unavailable;
        }
        let table = Table(raw);
        let count = unsafe { (*table.0).NumEntries } as usize;
        if count > 4_096 {
            return WiFiReadiness::Unavailable;
        }
        // The generated repr(C) field accounts for the array's alignment;
        // Windows reported the number of rows in this owned variable table.
        let rows = unsafe {
            slice::from_raw_parts(ptr::addr_of!((*table.0).Table).cast::<MIB_UNICASTIPADDRESS_ROW>(), count)
        };
        let mut eligible = 0;
        for address in rows {
            if address.SkipAsSource != 0 || address.DadState != IpDadStatePreferred
                || address.ValidLifetime == 0 || address.InterfaceIndex == 0
                || unsafe { address.Address.si_family } != AF_INET
            {
                continue;
            }
            let bytes = unsafe { address.Address.Ipv4.sin_addr.S_un.S_addr }.to_ne_bytes();
            if !usable_ipv4(Ipv4Addr::from(bytes), address.OnLinkPrefixLength) {
                continue;
            }
            let mut row: MIB_IF_ROW2 = unsafe { zeroed() };
            row.InterfaceLuid = address.InterfaceLuid;
            if unsafe { GetIfEntry2(&mut row) } == 0 && row.InterfaceIndex == address.InterfaceIndex
                && physical(&row)
            {
                eligible += 1;
                if eligible > 1 { break; }
            }
        }
        summarize(eligible)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use windows_sys::Win32::NetworkManagement::IpHelper::IF_TYPE_ETHERNET_CSMACD;

        #[test]
        fn monolink_readiness_only_accepts_connected_physical_wifi() {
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
            assert!(physical(&row));
            row.Type = IF_TYPE_ETHERNET_CSMACD;
            assert!(!physical(&row));
            row.Type = IF_TYPE_IEEE80211;
            row.InterfaceAndOperStatusFlags._bitfield |= 1 << 1;
            assert!(!physical(&row));
            row.InterfaceAndOperStatusFlags._bitfield &= !(1 << 1);
            row.NetworkGuid.data1 = 0;
            assert!(!physical(&row));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monolink_readiness_requires_local_main_origin() {
        assert!(trusted_local_origin("http", Some("tauri.localhost"), None, "main"));
        assert!(trusted_local_origin("tauri", Some("localhost"), None, "main"));
        assert!(!trusted_local_origin("https", Some("example.test"), None, "main"));
        assert!(!trusted_local_origin("http", Some("tauri.localhost"), Some(5000), "main"));
        assert!(!trusted_local_origin("http", Some("tauri.localhost"), None, "editor"));
    }

    #[test]
    fn monolink_readiness_rejects_out_of_scope_ipv4_and_ambiguity() {
        for invalid in [(1, 1, 1, 1), (127, 0, 0, 1), (169, 254, 0, 10), (192, 168, 8, 0), (192, 168, 8, 255)] {
            assert!(!usable_ipv4([invalid.0, invalid.1, invalid.2, invalid.3].into(), 24));
        }
        assert!(usable_ipv4([192, 168, 8, 9].into(), 24));
        assert!(!usable_ipv4([192, 168, 8, 9].into(), 0));
        assert_eq!(summarize(0), WiFiReadiness::NoEligibleLink);
        assert_eq!(summarize(1), WiFiReadiness::Ready);
        assert_eq!(summarize(2), WiFiReadiness::Ambiguous);
    }

    #[test]
    fn monolink_readiness_never_enables_discovery_or_pairing() {
        assert_eq!(serde_json::to_value(status(WiFiReadiness::Ready)).unwrap(), serde_json::json!({
            "wifi": "ready",
            "discovery": "notAvailable",
            "pairing": "notAvailable"
        }));
    }
}
