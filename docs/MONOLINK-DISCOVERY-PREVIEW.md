## MONOLINK Discovery Preview 0.1.0-preview.1

**This is a discovery test only.** It does not pair devices, reconnect automatically, open MONOLITH projects on a phone, or control a session. Neither download replaces an existing MONOLITH or MONOLINK installation.

### Changelog

- **Android:** The Connect screen stays open when a search ends or finds nothing. Search again from the same screen, or tap Close to leave it.
- **Windows x64:** Open the separate MONOLINK Nearby QA window and start or stop a short discovery test there. No command prompt or installation. The test uses an eligible physical Wi-Fi connection on either the Public or Private Windows profile. It stops when the window loses focus, closes, or the 25-second test window ends.

### Try it

1. Use the same trusted local Wi-Fi on both devices. Extract the Windows ZIP and open `MONOLINK-Nearby-GUI-QA.exe`. This is an unsigned test utility. If a device blocks a download or launch, leave its protections enabled and stop the test. No firewall exception or network-profile change is required for the test.
2. Open **MONOLINK Connect QA** on Android. Keep the Windows test window in front, click **Start discovery test**, then tap **Connect** on Android.
3. Look for a generic **MONOLITH Studio** entry. Click **Stop discovery** on Windows and check whether the entry disappears. A Windows registration message alone doesn't mean the phone saw it.

### What was checked

The exact Android APK passed offline emulator tests for Connect, retry, and explicit close. The exact Windows executable passed a real launch into its idle WebView2 controls and normal close. The two devices have not yet been verified together on physical Wi-Fi. Not all Wi-Fi networks permit nearby discovery.

### Source used for these downloads

- [Windows QA source and build](https://github.com/youngtoaster/MONOLITH/actions/runs/50648470571)
- [Android QA source and build](https://github.com/youngtoaster/MONOLITH/actions/runs/50649228331)
