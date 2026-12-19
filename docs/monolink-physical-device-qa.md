# Opt-in physical MonoLink test (not a release)

The ordinary Android and Windows capability stay off. Only independently
identified debug QA binaries may use the alternate native transport constructor.
The Android tester installs as **MonoLink QA** (`com.monolith.monolink.lanqa`)
and the Windows tester uses its separately identified QA app and local app data.
Neither replaces a standard installation. Leave both in-app update paths off
for tester builds. Do not send these debug binaries to Releases or upload them
unencrypted as artifacts in the public repository. Private delivery may use the
separate delivery ref with an operator-supplied ephemeral **public** recipient
certificate. After the installed gate passes it publishes only AES-256-GCM CMS
ciphertext pieces and a receipt. Keep the private key away from the repository,
runner and telemetry. Verify piece order, hashes, and the recombined ciphertext
hash against the receipt before decrypting; check the exact commit and installer
hash again before delivery to the authorized tester.
This is QA only, not a publishing or long-lived sharing channel.

Android builder (from root with the established Android SDK/NDK installed):
```sh
npm ci
npm run build:monolink
cd apps/monolink
ORG_GRADLE_PROJECT_monolinkPhysicalQa=true npm run tauri -- android build \
  --debug --apk --target aarch64 x86_64 --ci \
  --features monolink-physical-qa --config src-tauri/tauri.physical-qa.conf.json
```

QA activation needs **all** of the debug Cargo opt-in, the OS-installed package
identity from Android, the local bundled main WebView guest ACL, and foreground
activity. Building from the staging ref does not upload or enable a public app.
The separately named manual-build ref verifies a compiled APK and emulator form
without uploading APK bytes. Verify package metadata using
`tests/monolink/verify_apk.py --phase lan --allow-debug --physical-qa`.
The normal verifier still expects the normal package and launcher name.

## Real Wi-Fi acceptance (a tester assists; not yet proven by CI)

1. Put Windows and the physical Android phone on the **same trusted Wi-Fi**
   and existing private IPv4 subnet. Retain Windows' normal firewall. Do not
   add a public-profile firewall rule, forward ports, turn on any relay, or use
   cellular, VPN, or adjoining/upstream routed subnets as a workaround.
2. Use a fresh disposable Windows session with a synthetic track. Confirm the
   phone does not already contain the DAW as a dependency; launch MonoLink QA.
   Run Studio Link on the Windows tester, choose the current private Wi-Fi
   interface, start a one-use offer, and enter it in MonoLink QA. Don't copy
   the offer code into screenshots, telemetry, Discord, CI output, or chat.
3. Before Windows approval the phone must receive no session data. Reject one
   offer explicitly, confirm it cannot be reused, then start a new one and
   approve the named phone. Test host tempo change reflected on the phone and
   phone tempo/track mute/fader change reflected and acknowledged on Windows.
   Only test playback controls if both exact binaries advertise them and
   the host is not recording. No real audio, credentials or projects.
4. Close the panel, change the active Windows project, and put the phone in
   the background in separate sessions. Each must revoke the old lease;
   no automatic reconnection or late write to a different project. Also
   separately test Wi-Fi loss, mobile data only, a VPN, and the adjacent
   subnet if available; joining must fail closed, never use another route.
5. Record only redacted observations, versions and digests. An emulator UI
   pass or mock round trips do not establish physical Wi-Fi interoperability.
