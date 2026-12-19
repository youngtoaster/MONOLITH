# Supervised Nearby proof: Windows and Samsung

Not the DAW, an installer, or a product pairing feature. The separate
debug console launcher contains no real project, paths, device names,
pairing prompt, listener for other networks, or accepted connection. No
browser/service account, package upload, router, firewall, or route changes.

1. On a Windows machine and Samsung tester on the same **trusted private
   Wi-Fi**, use the private Nearby Android build. On Windows, build/run
   the exact branch in an interactive console:
   `cargo run --locked --manifest-path crates/monolith-lan-transport/Cargo.toml --features windows-discovery-physical-proof --example monolink-nearby-windows-qa -- --supervised-private-wifi`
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

The selected private physical Wi-Fi and existing bound socket are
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
