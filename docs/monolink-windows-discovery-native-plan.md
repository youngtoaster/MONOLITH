# Windows native discovery lifecycle plan

The QA lifecycle is inert and independent from manual Studio Link and device
trust. It builds a DNS-SD record only for a confirmed nonzero Wi-Fi interface
index and the exact private IPv4/port of an already live transport listener.
The app must source that proof from its current selected Windows WLAN,
adapter/route identity, Private profile and eligible active project; missing
proof means no announcement. App or project shutdown and interface/route loss
withdraw availability immediately. A replaced announcement must complete
cleanup and the selected Wi-Fi must be positively reconfirmed before another
registration. An uncertain cleanup is unavailable, with no wildcard retry.

Proposed Windows implementation: use the system Windows 10+ Win32 DNS-SD
functions via the `Win32_NetworkManagement_Dns` bindings in the existing
`windows-sys 0.59` dependency and system `dnsapi.dll`. For the OS request,
require the exact nonzero selected interface index and `unicastEnabled=false`:
zero or an empty interface choice is not accepted. Construct only the private
IPv4 record, no IPv6 address, service port, and one TXT property `v=1`. Supply
both an ephemeral `MONOLITH Studio <suffix>._monolink._tcp.local` and a synthetic
SRV target `monolink-<same-suffix>.local`, never the computer name as a
fallback. Treat failure as unavailable; leave manual pairing usable and
never change firewall policy.

Use one worker-owned registration generation and keep the Windows request,
cancellation data, callback context and service instance alive until the
documented terminal callback or a separately verified cancellation retirement.
The public cancellation docs do not promise a callback for every cancellation
race: never drop ownership or treat the registration as retired just because
the cancel API returned. Cancel a pending registration and deregister a
late success using its original exact scope; mirror teardown for a completed
registration. If cleanup cannot be confirmed, mark discovery unavailable and do not launch
another announcement. Retain the exact lease needed to remove a late success. The independent transport must still reject
commands and stop when eligibility changes. Handle process exit separately
using the OS lifetime guarantee and retained callback ownership. The initial platform-independent prototype does not itself call Win32.
The separate `windows-discovery-qa` crate feature now compiles the scoped
Windows adapter in debug builds only, with no product caller or feature
forwarder. Its adapter attests an already monitored host, exact socket's
current bound IPv4/port, and current private hardware Wi-Fi index. Windows CI
compiles the FFI and executes only fabricated callback/lease tests. It never
calls native registration in CI.

Before activation, verify the synthetic target actually resolves to exactly
the Windows Wi-Fi IPv4 from Android (with no machine hostname), and capture
DNS-SD packets on both the selected Wi-Fi and another active adapter. Assert
the exact instance/TXT, no IPv6 or unicast DNS, no record on another interface,
withdrawal on project close/unsafe state/network change/opt-out, stale-cache
fail-closed behavior, and manual pairing after registration failure. These
require a physical Windows and Samsung device; mocked effects cannot prove
system mDNS scoping, resolution or deregistration.

Microsoft references: [registration request](https://learn.microsoft.com/windows/win32/api/windns/ns-windns-dns_service_register_request),
[construct service instance](https://learn.microsoft.com/windows/win32/api/windns/nf-windns-dnsserviceconstructinstance),
[register](https://learn.microsoft.com/windows/win32/api/windns/nf-windns-dnsserviceregister),
[deregister](https://learn.microsoft.com/windows/win32/api/windns/nf-windns-dnsservicederegister),
[cancel registration](https://learn.microsoft.com/windows/win32/api/windns/nf-windns-dnsserviceregistercancel),
[callback ownership](https://learn.microsoft.com/windows/win32/api/windns/nc-windns-dns_service_register_complete).

Run the isolated adapter policy tests with
`cargo test --locked --manifest-path crates/monolith-lan-transport/Cargo.toml --test windows_discovery_policy`.
The test target imports the mock policy only; the normal transport library
does not link it.

The QA adapter requires an exact, non-wildcard callback echo before reporting
availability. Missing address, zero/wrong interface, replaced name, expanded
TXT or an unproven cancellation are not accepted. Microsoft's documentation
does not establish that all Windows versions echo every requested address
field, or that the custom SRV target really resolves as intended on a second
device. A fail-closed mismatch must remain unavailable pending physical
verification, not be bypassed by accepting the real hostname or broadening
the bind. Each operation retains the request and pointer storage; callback
dispatch uses a monotonically allocated opaque cookie. A lease without a
confirmed terminal event is not freed or replaced mid-process.

### Read-only private Windows planning harness

A separate feature `monolink-windows-discovery-dryrun-qa` compiles the app
harness in debug builds only. It is an unregistered native helper, not a
runtime toggle or command, and cannot run in the public app. A later
disposable tester action must explicitly invoke it in the bundled main view
of `com.monolith.daw.lanqa`, after the user chooses **Start link** on an actual
private Windows Wi-Fi NIC with a temporary project open. It resolves the
current host lease scoped to that view, then reads the existing guarded
listener's true local socket address, nonzero port and verified Wi-Fi index.
It requires the manual host still waiting for a guest and fresh route proof.
The random suffix is separate from the invitation secret; no project, user,
device name or invitation is taken into the record. This harness cannot
create a listener or issue a Windows DNS-SD API call.

No Windows/equivalent firewall, public profile, existing port or router
changes belong in the eventual physical verification. On a separately
approved private two-device test, confirm Android resolves
`MONOLITH Studio <suffix>._monolink._tcp.local` via the synthetic
`monolink-<same suffix>.local` target to only the expected Windows IPv4/port.
Capture selected Wi-Fi plus an alternate live adapter, prove no advertisement
before explicit opt-in and none on the alternate adapter, and observe
withdrawal on Stop, project switch, and Wi-Fi loss. Validate both real return
addresses/callback statuses and cancellation ownership before allowing a
live advertisement. Until then the implementation is compile-only and CI
neither launches a tester nor opens/binds a listener. The existing Android
listing QA does not establish a Windows advertisement, connection or trust.

### Windows inbox payload and custody proof (no advertisement)

Windows QA can call the real inbox constructor/free pair without making a
network call: its allocated body starts with interface index zero by contract;
the actual immutable multicast request contains the selected nonzero index.
The test checks the synthetic target, private IPv4 payload, port, names, sole
TXT value, absent IPv6, and both requests' nonzero index and mDNS-only flag.
A constructed DNS instance does not imply a registered DNS service.

Register and withdraw use separate stable native request objects and distinct
monotonic opaque cookies. An unexpected late or duplicate register callback
cannot satisfy the withdrawal mailbox, even while withdrawal is pending.
CI does not call register/cancel/deregister or bind a listener. It cannot
assert that the Windows networking stack honors the request on a physical
adapter or that Android resolves the target. The existing private project,
manual host, and selected protected Wi-Fi gates remain, with no active caller.
