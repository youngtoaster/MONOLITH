# Standalone MONOLINK Android acceptance

Use a separately built APK from `apps/monolink/src-tauri`, not an Android DAW APK or an installer with altered packaging metadata. Capture the APK SHA-256, commit, version, signer fingerprint and emulator/device OS version. Do not publish test keys, pairing codes, session files, or screenshots containing live codes.

```sh
python -m unittest discover -s tests/monolink -p 'test_*.py'
python tests/monolink/verify_native_graph.py --phase lan
python tests/monolink/verify_apk.py --phase lan --apk "$APK" --aapt2 "$AAPT2" --apksigner "$APKSIGNER"
"$ZIPALIGN" -c -P 16 4 "$APK"
python tests/monolink/installed_smoke.py --phase lan --apk "$APK" --serial emulator-5554 --artifacts /tmp/monolink-ui
```

For shell-only development, use `--phase shell`: no permissions and an explicit unavailable state. That is not LAN readiness. Add `--allow-debug` only for a disposable build; use `--signer-sha256` to insist on a known signer. Offline APK checks enforce exact app ID `com.monolith.monolink`, launcher label **MONOLINK**, independent Activity namespace, exact requested permissions (LAN build: internet/network state only), disabled cleartext, signed v2/v3, two intended 16 KB aligned JNI libraries, and no obvious DAW classes/assets. Cargo tree checks disallow the DAW, native audio, third-party plug-in backends and codecs on both Android targets. The launcher smoke uses the exact installed APK on a fresh emulator with neither DAW app installed. The initial page and local pairing prompt must actually exist in the WebView; starting an Activity alone is insufficient.

## LAN security behavior: independent fixture vs. installed devices

Run the exact shared transport fixtures before the hardware walkthrough:

```sh
cargo test --locked --manifest-path crates/monolith-lan-transport/Cargo.toml --lib
```

These fixtures verify private interface gating before dialing, matching certificate, host approval before payload, replay/expiry revocation, concurrent invitation consumption, and wrong-token/certificate failure. These aren't evidence that the installed Android app reached Windows, that Android can pair over its real Wi-Fi network, or that the app surface preserves all of those boundaries. They do not prove a Windows firewall exception, down-level device behavior, or release usability.

1. On a trusted private physical network, pair an installed MONOLINK test APK with the exact Windows MONOLITH QA build. Use synthetic project metadata. Windows selects one private interface, then displays one-use code. Verify no session preview or edit control before host approves named Android device. Accept once, verify real snapshot and bounded edit ACK on both ends. Stop Windows host; assert Android locks editing immediately and requires fresh pairing.
2. Use a fresh code for each deny/expiry/replay case, and do not put codes in diagnostic output. Disconnect/change Wi-Fi on Android or switch to cellular; the named Android peer must disconnect and not automatically reconnect or publish the pending edits. Test guest Wi-Fi isolation separately; surface an actionable no-connection state rather than fallback to public services.
3. Confirm both Android apps can coexist (different app IDs and launcher entries), MONOLINK starts when the DAW is absent, and MONOLINK never requests microphone, media, camera or audio permissions. Check Galaxy cover/inner display, rotation, keyboard/IME, background/foreground, and UI scaling. Compare with Windows firewall private-profile behavior. Emulator tests are not proof of Samsung, AArch64 physical runtime, or network switching.
