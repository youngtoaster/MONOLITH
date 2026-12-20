# Supervised Nearby proof: Windows and Samsung

Not the DAW, an installer, or a product pairing feature. The separate
debug console launcher contains no real project, paths, device names,
pairing prompt, listener for other networks, or accepted connection. No
browser/service account, package upload, router, firewall, or route changes.

1. On a Windows machine and Samsung tester on the same **trusted Wi-Fi** (Windows may label it Public or Private), use the private Nearby Android build. On Windows, build/run
   the exact branch in an interactive console:
   `cargo run --locked --manifest-path crates/monolith-lan-transport/Cargo.toml --features windows-discovery-physical-proof --example monolink-nearby-windows-qa -- --supervised-wifi`
2. Confirm Nearby is empty. Pick the checked Wi-Fi IPv4 entry, type
   **START**, check Nearby is still empty, then type the displayed
   **ADVERTISE <suffix>**. There are 25 seconds to check one matching
   **MONOLITH Studio <suffix>** listing and compare the synthetic SRV
   alias/IP/port in the console against the capture. The expected complete
   TXT is **v=1**. No actual MONOLINK connection or authentication is run.
3. Press Enter or Ctrl+C to stop. Repeat for Wi-Fi change/loss, window close
   and a fresh launcher. Check only the selected Wi-Fi shows publication;
   use a second simultaneously active adapter as the negative control.
   Record exact scope, registration status, target resolution, mDNS
   withdrawal, Android stale-list behavior, and verify a fresh randomized
   suffix. If the OS refuses the exact scoped record, report unavailable
   and stop; do not change firewall, add network rules or relax the scope.

The selected physical Wi-Fi and existing bound socket are
re-attested; ambiguous callbacks are unavailable, never assumed successful.
Stop, EOF, Ctrl+C/Break, 25-second expiry and loss all request withdrawal and
close the listener. Normal exit waits only briefly for a terminal callback.
Instant cache removal cannot be assumed after a terminated process or lost
Wi-Fi; do not treat cached entries as live or pair from them. Inspect
selected/alternate adapter capture and Android list reset/TTL after abrupt
termination. Do not claim production support from this lab run.

Hosted CI compiles and runs only `--verify-no-network`; no listener or
registration can occur in that mode. Hosted CI runs mock policy and inbox
allocation/free regressions and never uploads the executable.

## Private build receipt

Build with ordinary non-elevated developer PowerShell, using the locked
Windows MSVC Cargo toolchain and no external service or SDK:

`cargo build --locked --manifest-path crates/monolith-lan-transport/Cargo.toml --features windows-discovery-physical-proof --example monolink-nearby-windows-qa`

Cargo's default output is
`crates/monolith-lan-transport/target/debug/examples/monolink-nearby-windows-qa.exe`.
This is a console executable using Windows inbox networking/DNS/console APIs,
not WebView2 or the full DAW. A private archive may include only that exact
EXE, this runbook and a receipt with source SHA, target, executable SHA-256
and byte count. If privately transferred from CI, seal the archive to the
coordinator's approved public recipient before uploading any bytes. No PDB,
dependencies directory, project, network capture, certificate private key or
plaintext archive goes into any uploaded artifact.

Run in a normal interactive PowerShell window:
`& .\monolink-nearby-windows-qa.exe --supervised-wifi`.
Do not run as administrator. If Windows asks for a firewall exception,
administrator approval or a protection override, cancel the run. Do not
change settings for the test.

## If it does not start

Double-clicking the extracted EXE opens a native read-only preflight. It
cannot open a listener or start discovery. From an ordinary console, the
same status is available with `& .\monolink-nearby-windows-qa.exe --check-no-network`.
It reports only a reason, not adapter names, network addresses, or device IDs.
A Windows Public classification or an unavailable profile does not disqualify
a healthy physical Wi-Fi link from this supervised, synthetic listing test.
Do not use an untrusted hotspot or grant firewall, administrator, or protection
exceptions. The Windows firewall and the router's device-isolation rules still
apply; if either blocks local discovery, stop without changing settings.
Only the separately supervised command above can enter the unchanged
selection, START, and ADVERTISE confirmations.

## Windows profile association

The Windows test resolves the profile by matching the IP Helper interface
GUID against the connected NLM adapter ID. The NLM network ID and connection
ID are read from that object and retained separately from the NDIS network
GUID. Public, Private and unavailable Windows profile readings are allowed
only for this supervised synthetic listing test. Known Domain, stale and
ambiguous associations are refused. The physical Wi-Fi, preferred private
IPv4, immutable adapter/network identity, selection, lifetime, consent and
existing runtime routing checks still apply. The proof cannot accept pairing
connections, and ordinary guarded pairing retains its Private-only policy.
No setting, firewall rule or administrative privilege is changed.

Hosted Windows checks the inbox association with read-only properties, even
if its adapter is not a physical Wi-Fi adapter. That validates the lookup,
not the real hardware, discovery or pairing.
