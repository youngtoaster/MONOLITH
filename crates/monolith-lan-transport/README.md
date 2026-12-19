# MONOLITH LAN transport — isolated QA component

Not wired into the app or the preview release. No port is open in an ordinary
MONOLITH build. Run `cargo test --locked --manifest-path crates/monolith-lan-transport/Cargo.toml`
from the repository checkout; loopback addresses are accepted only by a
private test constructor. The crate does not read or accept commands addressed
to project files. The product session bridge must whitelist and validate its own
payload schema; never forward raw project/session storage or local paths.

Pairing uses an `ML1|IPv4:port|certFingerprint|oneUseCredential` QR/manual code.
The fingerprint pins the exact ephemeral TLS server certificate; rustls still
validates the peer's handshake signatures, negotiates only TLS 1.3, and
does not resume. A 256-bit credential expires after 90 seconds and is consumed
before host approval, not returned in later events. Approval mints a separate
session nonce, so pre-approval pipelined payloads are rejected. One guest only.
Treat QR/manual code as a password; show it only on the host, share in person,
do not log or put it in Discord/history, and do not expose pins or tokens in
ordinary status events. Both endpoints require RFC1918 same-subnet addresses
and source binding. Listener is bound to a single selected interface, never
all interfaces; it closes on connection claim, expiry detection, or stop.
No public addresses, discovery, NAT traversal, UPnP, or relay.

## App integration gates before exposing IPC

- Windows: choose a current/up physical Wi-Fi or ethernet interface; verify the
  address and prefix against Windows IP Helper, not renderer values. Never open
  firewall rules automatically, never use a public profile or broad scope.
  Stop on interface/address changes; keep LAN opt-in and disabled on restart.
- Android: require current default Wi-Fi, no VPN, a matching on-link IPv4
  prefix, and local network access. Bind each new socket, not the process,
  to the validated `android.net.Network.getNetworkHandle()` via the NDK
  `android_setsocknetwork` callback supplied to `connect_pending`.
  Recheck network identity and revoke on network/route/background changes.
  Android 17 apps targeting API 37+ must handle the runtime
  `ACCESS_LOCAL_NETWORK` permission. The current preview targets API 36.
- Native command ownership: keep one bounded worker per role off the UI thread,
  explicit approval/deny, fail closed on any expired or partial frame.
  Do not reuse a disconnected authorization; restart host to rotate credentials.
- Working IPC proposal: `lan_list_private_interfaces`, `lan_start_host`,
  `lan_connect`, `lan_approve_peer`, `lan_poll`, `lan_send`, `lan_disconnect`,
  `lan_stop_host`. Events carry peer/status/validated payload, not secrets. Cap
  serialized product payloads at 60 KiB under the 64 KiB wire limit.
- Required device tests: exact Windows+Android builds on private Wi-Fi,
  approved remote view/commands, denial/replay/revocation on device, network
  change, VPN/mobile data, and when permissions are denied. Tests here prove
  local transport primitives only, not device, firewall, UI or Android Wi-Fi gate.

## Platform-adapter groundwork

The crate now contains a Windows native selection, a pre-TLS peer route
check, and managed host revocation. It retains exactly the selected Windows
LUID, index, IPv4 address, prefix, NIC GUID and network GUID. Adapters lacking
explicit physical/operational status fail closed. The Windows IP Helper best
route must win on that NIC and be on-link (no gateway); checks repeat at
connection and during an independent 250 ms lease monitor. This does not
modify the OS firewall or its network profile. Reject Wi-Fi Direct, VPN or
routed guests that do not prove the exact native direct route.

The Android Kotlin plugin probes the current default Wi-Fi handle, rejects
VPN/cellular/Ethernet or ambiguous/routed links, and confirms the most-specific
on-link IPv4 path. Only app-native code invokes this probe. The Rust socket
adapter binds the handle using `android_setsocknetwork` before TCP connect,
then retains a monitor lease; new WifiRoute snapshots must match exactly or
the descriptor is shut down. No process-wide route binding or fallback.
The Tauri probe times out rather than keep an unchecked lease.

`get_lan_native_capability` is false unconditionally. No start/connect/approve
command is registered, and the crate is intentionally not linked from the app
manifest yet. Next integration: attach the Tauri event/worker lifecycle and
bounded session projection, add Windows private-profile/link cases and Android
real Wi-Fi/route/permission changes (API 26 through 37), then prove the exact
installed Windows + Android endpoints. A private address/proximity check is
not a guarantee about physical adjacency in centrally routed networks.

## Offline-by-default lifecycle worker

`lifecycle::StudioLink::new` requires an application payload validator, but its
reviewed native capability is explicitly false. The optional OS-native
host/dial entry points are source groundwork only; no Tauri commands call them.
Windows accepts only an opaque device selector looked up again by IP Helper.
Android accepts a trusted Rust callback that queries the app-owned Wi-Fi probe;
the renderer cannot choose a handle, local address, prefix or fallback.

When enabled after installed-device QA, the native owner must manage a single
run generation and call `app_closing()` at app shutdown (and stop when required
on Android lifecycle changes). Approved role, peer ID, replay cursor and queued
payloads are generation-bound. Host offers are retrieved from a separate
one-time native result, never the event log. Tauri should pass only
run-scoped approved JSON payloads from the pure product protocol and display a
bounded event page. Poll advances acknowledgments only to a cursor returned
by that run; invalid cursors, queue overflow, protocol failure and revoked
routes close the sockets and tell the client to discard pending events.
One can only replace a stopped worker after it has actually exited.

## Tauri QA registry (hard disabled)

The isolated app feature `studio-link-native-qa` compiles an IPC plugin, but
the installed-platform capability remains hard-coded false, including when
that feature is selected. The normal build does not link this optional crate
or install its IPC handlers. No UI mount, local HTTP service, tunnel, relay,
or localhost fallback is provided. Do not change the hard gate until the
approved installed-device matrix passes.

The `studio-link` plugin ACL only allows bundled `main` on Windows/Android.
The plugin independently checks the trusted URL and rejects detached/remote
windows. Each selector is a native remapped, expiring one-use token; application
IPC never accepts a renderer-chosen interface address, LUID, prefix, or Android
network handle. Only a valid pairing code may specify a remote private peer,
and the transport/platform checks still apply before the socket connects.
Windows origin must retain the same received run ID to approve exactly the
pending peer and retrieve a lease; declining simply stops that run and voids
the code. Native approves an action, not the renderer.

The QA IPC surface is `plugin:studio-link|{get_lan_native_capability,
lan_list_private_interfaces,lan_start_host,lan_connect,lan_approve_peer,lan_poll,
lan_send,lan_stop}`. All JS keys use camelCase. Start/connect return opaque
`runId`; host start additionally returns the private `pairingCode` and expiry.
Poll takes `{runId,afterSeq}` and returns the event batch, next acknowledged
cursor, and an opaque `leaseId` only while host-approved. Send requires both
`runId` and `leaseId`. Approval requires its exact opaque `peerId`.
Push and poll both validate the product schema (allowed host/session fields,
qualified aliases, five guest edit operations, four absolute transport operations
when advertised, and valid revisions/receipts). Record and relative transport
commands are not accepted.
The pathless view and product edit authority are not mounted by this branch.

Native window navigation, close, process exit, and Android Activity stop
revoke the run independently of the renderer. Re-entering the foreground
cannot resume a link: start a new pairing.
