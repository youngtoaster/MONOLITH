//! Resolve the current NLM network through its adapter-scoped connection.
//! IP Helper NetworkGuid, adapter ID, connection ID and NLM network ID are
//! distinct namespaces. Only the IP Helper InterfaceGuid is matched here.
use super::{GuidParts, PreflightGate, ZERO_GUID};
#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
use super::ProfileIdentity;
use ::windows::{
    core::GUID,
    Win32::{
        Foundation::VARIANT_TRUE,
        Networking::NetworkListManager::{
            IEnumNetworkConnections, INetworkConnection, INetworkListManager,
            NetworkListManager, NLM_NETWORK_CATEGORY, NLM_NETWORK_CATEGORY_PRIVATE,
            NLM_NETWORK_CATEGORY_PUBLIC,
        },
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
    },
};

struct ComApartment;
impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

struct Nlm {
    // Release the manager before balancing the COM reference.
    manager: INetworkListManager,
    _com: Option<ComApartment>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct NlmPin {
    connection: GuidParts,
    network: GuidParts,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Snapshot {
    connected: bool,
    network_connected: bool,
    pin: NlmPin,
    category: NLM_NETWORK_CATEGORY,
}

impl Snapshot {
    fn validated(self) -> Result<Self, PreflightGate> {
        if !self.connected || !self.network_connected {
            return Err(PreflightGate::ProfileStale);
        }
        if self.pin.connection == ZERO_GUID || self.pin.network == ZERO_GUID {
            return Err(PreflightGate::ProfileUnavailable);
        }
        Ok(self)
    }
    fn private_pin(self) -> Result<NlmPin, PreflightGate> {
        let current = self.validated()?;
        if current.category == NLM_NETWORK_CATEGORY_PUBLIC {
            Err(PreflightGate::WindowsPublic)
        } else if current.category == NLM_NETWORK_CATEGORY_PRIVATE {
            Ok(current.pin)
        } else {
            Err(PreflightGate::NotWindowsPrivate)
        }
    }
}

fn parts(guid: GUID) -> GuidParts {
    (guid.data1, guid.data2, guid.data3, guid.data4)
}

// Keep the resolver deterministic over the exact adapter namespace; no
// fallback to the first Private profile, NDIS NetworkGuid, display name or IP.
fn unique_adapter<T>(
    adapter: GuidParts,
    candidates: impl IntoIterator<Item = Result<(GuidParts, T), PreflightGate>>,
) -> Result<T, PreflightGate> {
    if adapter == ZERO_GUID {
        return Err(PreflightGate::ProfileUnavailable);
    }
    let mut selected = None;
    for entry in candidates {
        let (candidate_adapter, connection) = entry?;
        if candidate_adapter == ZERO_GUID {
            return Err(PreflightGate::ProfileUnavailable);
        }
        if adapter == candidate_adapter {
            if selected.is_some() {
                return Err(PreflightGate::ProfileAmbiguous);
            }
            selected = Some(connection);
        }
    }
    selected.ok_or(PreflightGate::ProfileUnavailable)
}

struct Connections {
    entries: IEnumNetworkConnections,
    returned: usize,
    done: bool,
}

impl Iterator for Connections {
    type Item = Result<(GuidParts, INetworkConnection), PreflightGate>;
    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        let mut rows = [None];
        let mut fetched = 0u32;
        if unsafe { self.entries.Next(&mut rows, Some(&mut fetched)) }.is_err() {
            self.done = true;
            return Some(Err(PreflightGate::ProfileUnavailable));
        }
        match (fetched, rows[0].take()) {
            (0, None) => {
                self.done = true;
                None
            }
            (1, Some(connection)) if self.returned < 512 => {
                self.returned += 1;
                match unsafe { connection.GetAdapterId() } {
                    Ok(adapter) if parts(adapter) != ZERO_GUID => Some(Ok((parts(adapter), connection))),
                    _ => {
                        self.done = true;
                        Some(Err(PreflightGate::ProfileUnavailable))
                    }
                }
            }
            _ => {
                self.done = true;
                Some(Err(PreflightGate::ProfileUnavailable))
            }
        }
    }
}

impl Nlm {
    fn open() -> Result<Self, PreflightGate> {
        // Only balance the COM reference acquired by this function.
        const RPC_E_CHANGED_MODE: i32 = 0x80010106u32 as i32;
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        let com = if result.is_ok() {
            Some(ComApartment)
        } else if result.0 == RPC_E_CHANGED_MODE {
            None
        } else {
            return Err(PreflightGate::ProfileUnavailable);
        };
        let manager = unsafe { CoCreateInstance(&NetworkListManager, None, CLSCTX_INPROC_SERVER) }
            .map_err(|_| PreflightGate::ProfileUnavailable)?;
        Ok(Self { manager, _com: com })
    }

    fn connections(&self) -> Result<Connections, PreflightGate> {
        let entries = unsafe { self.manager.GetNetworkConnections() }
            .map_err(|_| PreflightGate::ProfileUnavailable)?;
        Ok(Connections { entries, returned: 0, done: false })
    }

    fn current(&self, adapter: GuidParts) -> Result<Snapshot, PreflightGate> {
        let connection = unique_adapter(adapter, self.connections()?)?;
        unsafe {
            let unavailable = |_| PreflightGate::ProfileUnavailable;
            if connection.IsConnected().map_err(unavailable)? != VARIANT_TRUE {
                return Err(PreflightGate::ProfileStale);
            }
            let network = connection.GetNetwork().map_err(unavailable)?;
            let snapshot = Snapshot {
                connected: connection.IsConnected().map_err(unavailable)? == VARIANT_TRUE,
                network_connected: network.IsConnected().map_err(unavailable)? == VARIANT_TRUE,
                pin: NlmPin {
                    connection: parts(connection.GetConnectionId().map_err(unavailable)?),
                    network: parts(network.GetNetworkId().map_err(unavailable)?),
                },
                category: network.GetCategory().map_err(unavailable)?,
            };
            // Re-read the association after the individual COM calls. A
            // profile or connection swap must not reuse the earlier category.
            // Later bind/monitor checks independently re-enumerate again.
            let current_network = connection.GetNetwork().map_err(unavailable)?;
            if parts(connection.GetAdapterId().map_err(unavailable)?) != adapter
                || parts(connection.GetConnectionId().map_err(unavailable)?) != snapshot.pin.connection
                || connection.IsConnected().map_err(unavailable)? != VARIANT_TRUE
                || parts(current_network.GetNetworkId().map_err(unavailable)?) != snapshot.pin.network
                || current_network.GetCategory().map_err(unavailable)? != snapshot.category
                || current_network.IsConnected().map_err(unavailable)? != VARIANT_TRUE
            {
                return Err(PreflightGate::ProfileStale);
            }
            snapshot.validated()
        }
    }
}

pub(super) fn private_profile(adapter: GuidParts) -> Result<NlmPin, PreflightGate> {
    Nlm::open()?.current(adapter)?.private_pin()
}

#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
fn classify_supervised_listing(
    observed: Result<Snapshot, PreflightGate>,
) -> Result<(ProfileIdentity, PreflightGate), PreflightGate> {
    // NLM is advisory for this synthetic, manually started listing proof.
    // Its availability never overrides the nonzero pinned NDIS adapter and
    // network identifiers or the physical-link/source/direct-route checks.
    match observed.and_then(Snapshot::validated) {
        Ok(current) if current.category == NLM_NETWORK_CATEGORY_PRIVATE => {
            Ok((ProfileIdentity::Private(current.pin), PreflightGate::Ready))
        }
        Ok(current) if current.category == NLM_NETWORK_CATEGORY_PUBLIC => {
            Ok((ProfileIdentity::QaPublic(current.pin), PreflightGate::QaPublicReady))
        }
        Ok(_) => Err(PreflightGate::NotWindowsPrivate),
        Err(PreflightGate::ProfileUnavailable) => {
            Ok((ProfileIdentity::QaProfileUnknown, PreflightGate::QaProfileUnknownReady))
        }
        Err(other) => Err(other),
    }
}

#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
pub(super) fn supervised_listing_profile(
    adapter: GuidParts,
) -> Result<(ProfileIdentity, PreflightGate), PreflightGate> {
    classify_supervised_listing(Nlm::open().and_then(|nlm| nlm.current(adapter)))
}

#[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
pub(super) fn inbox_readonly_smoke() -> Result<(), PreflightGate> {
    // The hosted runner need not have Private Wi-Fi. Verify the documented
    // inbox association for an exact live adapter. This smoke check never
    // starts the supervised listing fixture or a listener.
    let nlm = Nlm::open()?;
    let entries = nlm.connections()?.collect::<Result<Vec<_>, _>>()?;
    for (adapter, _) in &entries {
        if nlm.current(*adapter).is_ok() {
            return Ok(());
        }
    }
    Err(PreflightGate::ProfileUnavailable)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ::windows::Win32::Networking::NetworkListManager::NLM_NETWORK_CATEGORY_DOMAIN_AUTHENTICATED;

    const ADAPTER_A: GuidParts = (17, 0, 0, [0; 8]);
    const ADAPTER_B: GuidParts = (38, 0, 0, [0; 8]);
    const NDIS_NETWORK: GuidParts = (54, 0, 0, [0; 8]);
    const PROFILE: GuidParts = (93, 0, 0, [0; 8]);
    const CONNECTION: GuidParts = (105, 0, 0, [0; 8]);

    fn snapshot(category: NLM_NETWORK_CATEGORY) -> Snapshot {
        Snapshot {
            connected: true,
            network_connected: true,
            pin: NlmPin { connection: CONNECTION, network: PROFILE },
            category,
        }
    }

    #[test]
    fn windows_discovery_associates_distinct_adapter_profile_and_connection_ids() {
        let current = snapshot(NLM_NETWORK_CATEGORY_PRIVATE);
        let rejected_other = snapshot(NLM_NETWORK_CATEGORY_PUBLIC);
        let actual = unique_adapter(ADAPTER_A, [Ok((ADAPTER_B, rejected_other)), Ok((ADAPTER_A, current))])
            .unwrap().private_pin().unwrap();
        assert_eq!(actual, NlmPin { connection: CONNECTION, network: PROFILE });
        assert_eq!(
            unique_adapter(NDIS_NETWORK, [Ok((ADAPTER_A, current))]),
            Err(PreflightGate::ProfileUnavailable),
        );
    }

    #[test]
    fn windows_discovery_never_borrows_private_profile_from_another_adapter() {
        let public = snapshot(NLM_NETWORK_CATEGORY_PUBLIC);
        let private = snapshot(NLM_NETWORK_CATEGORY_PRIVATE);
        assert_eq!(
            unique_adapter(ADAPTER_A, [Ok((ADAPTER_B, private)), Ok((ADAPTER_A, public))])
                .unwrap().private_pin(),
            Err(PreflightGate::WindowsPublic),
        );
        assert_eq!(snapshot(NLM_NETWORK_CATEGORY_DOMAIN_AUTHENTICATED).private_pin(), Err(PreflightGate::NotWindowsPrivate));
    }

    #[cfg(all(debug_assertions, feature = "windows-discovery-physical-proof"))]
    #[test]
    fn windows_discovery_supervised_listing_accepts_private_public_and_unavailable_only() {
        let private = snapshot(NLM_NETWORK_CATEGORY_PRIVATE);
        let public = snapshot(NLM_NETWORK_CATEGORY_PUBLIC);
        assert_eq!(classify_supervised_listing(Ok(private)),
            Ok((ProfileIdentity::Private(private.pin), PreflightGate::Ready)));
        assert_eq!(classify_supervised_listing(Ok(public)),
            Ok((ProfileIdentity::QaPublic(public.pin), PreflightGate::QaPublicReady)));
        assert_eq!(classify_supervised_listing(Err(PreflightGate::ProfileUnavailable)),
            Ok((ProfileIdentity::QaProfileUnknown, PreflightGate::QaProfileUnknownReady)));
        let managed = snapshot(NLM_NETWORK_CATEGORY_DOMAIN_AUTHENTICATED);
        assert_eq!(classify_supervised_listing(Ok(managed)), Err(PreflightGate::NotWindowsPrivate));
        assert_eq!(classify_supervised_listing(Ok(Snapshot { connected: false, ..private })),
            Err(PreflightGate::ProfileStale));
        assert_eq!(classify_supervised_listing(Err(PreflightGate::ProfileAmbiguous)),
            Err(PreflightGate::ProfileAmbiguous));
        // Public stays rejected by the ordinary guarded pairing path.
        assert_eq!(public.private_pin(), Err(PreflightGate::WindowsPublic));
    }

    #[test]
    fn windows_discovery_rejects_duplicate_and_unreadable_associations() {
        let live = snapshot(NLM_NETWORK_CATEGORY_PRIVATE);
        let stale = Snapshot { connected: false, ..live };
        for pair in [[live, live], [live, stale], [stale, live]] {
            assert_eq!(
                unique_adapter(ADAPTER_A, pair.map(|row| Ok((ADAPTER_A, row)))),
                Err(PreflightGate::ProfileAmbiguous),
            );
        }
        assert_eq!(
            unique_adapter(ADAPTER_A, [Ok((ADAPTER_A, live)), Err(PreflightGate::ProfileUnavailable)]),
            Err(PreflightGate::ProfileUnavailable),
        );
        assert_eq!(
            unique_adapter(ADAPTER_A, [Ok((ZERO_GUID, live)), Ok((ADAPTER_A, live))]),
            Err(PreflightGate::ProfileUnavailable),
        );
    }

    #[test]
    fn windows_discovery_rejects_stale_or_unidentified_connection() {
        let live = snapshot(NLM_NETWORK_CATEGORY_PRIVATE);
        assert_eq!((Snapshot { connected: false, ..live }).private_pin(), Err(PreflightGate::ProfileStale));
        assert_eq!((Snapshot { network_connected: false, ..live }).private_pin(), Err(PreflightGate::ProfileStale));
        assert_eq!(
            (Snapshot { pin: NlmPin { network: ZERO_GUID, ..live.pin }, ..live }).private_pin(),
            Err(PreflightGate::ProfileUnavailable),
        );
    }
}
