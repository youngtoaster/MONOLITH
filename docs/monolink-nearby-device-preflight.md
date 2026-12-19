# MONOLINK local listing device preflight

Isolated Android application ID: `com.monolith.monolink.nearbyqa` (launcher: MONOLINK Nearby QA). This debug-only fixture cannot replace the stock app or the separate manual `.lanqa` tester. It has no pairing/transport entitlement, project data, reconnect, or tunnel. The automated APK workflow does not upload or release anything.

1. Use one authorized Windows QA advertiser and one Android 14–16 phone on the same trusted private Wi-Fi. Test with a disposable empty project; close any other MONOLITH sessions. The advertised label is `MONOLITH Studio <8 uppercase hexadecimal characters>`, `_monolink._tcp`, TXT `v=1` only. This public LAN label is not authentication.
2. Confirm there is no browse request or result before opening Connect. Open Connect on the phone. Match the generic suffix on both screens and confirm the found row is disabled. No share, tap-to-dial, pairing, editing, or credential prompt is expected.
3. Stop the Windows advertisement and confirm the entry disappears (up to 12 seconds of last validated data). Start a new Windows advertisement and use Search again; close or background the Android app, then resume and verify it does not resume the scan on its own. Test once with Android Wi-Fi switched off; there must be no cached candidate and no alternate-network fallback. Stop advertising when finished.
4. Do not grant undocumented permissions. Discovery uses the selected active Wi-Fi on Android 14+; OS restrictions can block it. API 37-target local network permission UI is separately gated and untested, and the fixture requests neither new permissions nor a wider network.

The emulator gates package identity, authentic APK signature schemes, permissions, and the installed local listing screen, not physical Windows mDNS interoperation. A scan with no visible entry is not a passing physical discovery test.
