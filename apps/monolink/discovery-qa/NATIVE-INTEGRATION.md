# Native Connect listing integration (unshared emulator QA)

Android native discovery gate is an explicit extra debug Cargo feature
`monolink-nearby-qa` plus a Gradle QA source set, separate local bundled main
WebView ACL and exact installed debug-only `com.monolith.monolink.lanqa`
identity. This branch uses that package ID **only** on a new disposable
emulator. Never distribute an APK from this ref or replace a shared manual
tester. The default app ACL, Android manifest permissions and shared native
transport code are unchanged. Stock/manual pairing stays behind its existing
gate; a debug nearby list still offers the separate manual-code workflow.

`studio-nearby` offers only capability, start, bounded poll, and exact scan-ID
stop. No select/dial, approval, trust, or reconnect command is registered. The
UI clearly labels listing as QA and disables candidate enrollment and
auto-reconnect. Scoped Android NSD runs only on the selected active Wi-Fi
network. Platform scope changes and callback loss/expiry close stale hints.
The Android lifecycle stops on pause/stop/destroy; navigation, app exit and JS
background/dismissal also stop. Closed IDs cannot revive delayed native starts.

The bounded public payload contains status and at most 8 opaque IDs, generic
labels, and relative TTLs. Rust/JS reject malformed or unexpected fields.
Android measures expiry with elapsedRealtime, rechecks the remaining TTL
when polled, and JS subtracts the complete monotonic IPC elapsed time before
converting to the local Unix expiry required by the existing Connect UI.
Addresses, ports and DNS records never cross IPC. Discovery does not
authenticate a host. Manual pairing and network permissions are unchanged.

The emulator and mock tests do not establish Android-to-Windows mDNS
visibility, permission handling on physical Android 17+, transport auth,
mutual code comparison, or trusted reconnect.
