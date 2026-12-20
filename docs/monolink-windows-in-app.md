# Windows MONOLINK in-app readiness

The Windows Studio Settings panel now checks the local adapter inside the DAW.
It does not start a listener, advertise DNS, pair a phone, modify Firewall or
request elevation. Public/Private Windows profile labels are intentionally not
used for this passive adapter check. Ready means one eligible local address on
a connected physical Wi-Fi interface; it does not mean Android can see Windows.

The test-only discovery lifecycle seam distinguishes verified advertisement,
registration refusal/mismatch/timeout, network change and unconfirmed removal.
No capability or worker currently attaches it to an actual advertiser.

Before enabling discovery:
- Confirm the selected interface is unchanged across registration, activity and
  withdrawal; keep exact nonzero interface, bind address, index and network
  identity checks. The native worker should own checked scope and process-local
  leases, not renderer arguments. Stop on opt-out, close, lost network, and
  uncertain withdrawal; don’t restart silently across networks.
- Add sanitized outcome categories for registration refusal, no native response,
  registration verification mismatch, network change, and unconfirmed removal.
  Keep addresses, IDs, room data, and keys out of diagnostic output.
- Microsoft documents `DNS_SERVICE_REGISTER_REQUEST.InterfaceIndex` as the
  advertisement scope and `DNS_SERVICE_INSTANCE.dwInterfaceIndex` as the index
  a service was **discovered** on. Don't assume a callback returning the former
  can attest to the latter. The observed failure did not identify which check
  failed. Test both actual Wi-Fi egress and withdrawal using the OS and a phone,
  with all interface/firewall policy unchanged. Keep a separate, authenticated
  pairing capability gate until real end-to-end pairing/denial passes.

This panel is groundwork, not a replacement for the physical acceptance test.
