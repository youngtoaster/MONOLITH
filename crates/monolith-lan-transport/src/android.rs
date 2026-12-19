//! Android direct Wi-Fi route proof provided by the app-owned Kotlin probe.
use crate::{
    denied, monitor::LinkMonitor, DialControl, PairingCode, PendingGuest, PrivateInterface,
};
use serde::Deserialize;
use std::{io, net::Ipv4Addr, os::fd::AsRawFd};

#[link(name = "android")]
extern "C" {
    fn android_setsocknetwork(network: u64, fd: std::os::raw::c_int) -> std::os::raw::c_int;
}

/// JSON only from our native connectivity plugin, never from a renderer.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WifiRoute {
    network_handle: String,
    interface_name: String,
    local_ipv4: Ipv4Addr,
    prefix: u8,
    peer_ipv4: Ipv4Addr,
}
impl WifiRoute {
    fn checked_handle(&self, peer: Ipv4Addr) -> io::Result<(u64, PrivateInterface)> {
        let iface = PrivateInterface::selected(self.local_ipv4, self.prefix)?;
        if peer != self.peer_ipv4 || !iface.permits(peer) || self.interface_name.is_empty() {
            return Err(denied());
        }
        let handle = self
            .network_handle
            .parse::<u64>()
            .ok()
            .filter(|x| *x != 0)
            .ok_or_else(denied)?;
        Ok((handle, iface))
    }
    pub fn same_route(&self, other: &Self) -> bool {
        self == other
    }
    /// Keep the returned lease for the entire pending/approved connection.
    /// The callback must only use the app-owned Wi-Fi probe and return within
    /// its native timeout. Drop closes the socket, with no default-route retry.
    pub fn connect_monitored(
        &self,
        code: &PairingCode,
        device_name: &str,
        latest: impl Fn() -> io::Result<WifiRoute> + Send + 'static,
    ) -> io::Result<(PendingGuest, LinkMonitor)> {
        self.connect_monitored_controlled(&DialControl::new(), code, device_name, latest)
    }
    pub(crate) fn connect_monitored_controlled(
        &self,
        dial: &DialControl,
        code: &PairingCode,
        device_name: &str,
        latest: impl Fn() -> io::Result<WifiRoute> + Send + 'static,
    ) -> io::Result<(PendingGuest, LinkMonitor)> {
        if !self.same_route(&latest()?) {
            return Err(denied());
        }
        let pending = self.connect_pending(dial, code, device_name)?;
        let close = pending.revoker();
        let expected = self.clone();
        let monitor = LinkMonitor::start(
            move || {
                if expected.same_route(&latest()?) {
                    Ok(())
                } else {
                    Err(denied())
                }
            },
            move || close.stop(),
        )?;
        Ok((pending, monitor))
    }

    fn connect_pending(
        &self,
        dial: &DialControl,
        code: &PairingCode,
        device_name: &str,
    ) -> io::Result<PendingGuest> {
        let (handle, iface) = self.checked_handle(*code.address().ip())?;
        dial.connect(iface, code, device_name, |socket| {
            // Borrowed descriptor from the just-created, unconnected socket.
            // libandroid neither takes its ownership nor retargets the process.
            if unsafe { android_setsocknetwork(handle, socket.as_raw_fd()) } == 0 {
                Ok(())
            } else {
                Err(io::Error::last_os_error())
            }
        })
    }
}
