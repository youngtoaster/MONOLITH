# MonoLink nearby discovery Android QA primitives

This source set is not in the MonoLink Gradle project, included in any stock APK,
registered with Tauri, or exposed through IPC. It does not start a scan or open
a socket on launch. Manual pairing and all product capability gates are unchanged.

The intended entry is an explicit **Find nearby** action in the foreground. Pass
the exact active Wi-Fi `Network` obtained from the native Android connectivity
provider (never a renderer-supplied address, network handle or hostname). Use the
network-pinned Android NSD browse overload and a bounded OS resolver subscription.
Only one Wi-Fi transport is allowed, and every update/handoff needs a direct route
on the same private IPv4 subnet, prefix 16–30, no gateway, current foreground,
unchanged active network and current permission. No other route is tried.
Prefer calling `stop()` synchronously from the eventual Activity stop lifecycle;
the default-network callback and bounded pulse also invalidate changed state.
The browser is stopped after 20 seconds and rows expire after 12 seconds unless
refreshed by the same native NSD subscription; lost/changed endpoints invalidate
their old opaque candidate ID immediately.

- Local DNS-SD type: `_monolink._tcp`.
- Service instance: `MONOLITH Studio <6–8 ASCII alphanumeric suffix>`, a
  fresh short suffix per open Windows host, displayed in uppercase.
- TXT: exactly the one byte value `v=1`; no other fields.
- Prospective renderer rows: `{candidateId,label,ttlMs}` only (at most 8).
  `label` is the literal generic prefix with the validated suffix. Address,
  port, hostname, DNS records and Android network handles are native-only.
- An explicitly selected row produces at most one in-memory hint, and
  closes discovery. It is not a peer identity, authentication, or approval.
  Any later pairing transport must independently revalidate network, endpoint
  and scope at the actual socket and compare/approve on both screens. A fresh
  advertised suffix or remembered local IP is never a reconnect credential.

## API notes

On API 34+ use the Network-scoped API introduced in API 33 and modern
`ServiceInfoCallback` / `getHostAddresses()` introduced in API 34; skip
discovery on earlier devices instead of falling back to unscoped resolution or
adding a multicast-lock permission. Android documents foreground multicast
management from T Extensions 7:
[Android NsdManager](https://developer.android.com/reference/android/net/nsd/NsdManager),
[Android NsdServiceInfo](https://developer.android.com/reference/android/net/nsd/NsdServiceInfo).

Android 16 target/API 36 does not generally impose the forthcoming runtime
permission; its opt-in test mode can restrict direct local sockets and does not
imply discovery authorizes a connection. Android 17 / target API 37+ generally
requires `ACCESS_LOCAL_NETWORK` for app-owned listing and direct local sockets.
The helper fails closed if that permission is missing, does not prompt itself
or modify the manifest, and does not fall back to the platform picker or an
alternate transport automatically. A future integrated app must request that
permission only from user intent, or deliberately implement the separate
system-picker compatibility path:
[Android local-network permission](https://developer.android.com/privacy-and-security/local-network-permission).

The isolated CI compiles the Java helper against API 36 and tests pure
policy/row handling in a JVM. Physical Windows advertiser/Android NSD delivery,
target 37 approval UI, VPN/cellular transitions, background cancellation and
subnet enforcement on representative Android devices are still hardware QA
requirements. No discovery result is a trusted peer until the separately
reviewed pairing/approval layer succeeds.
