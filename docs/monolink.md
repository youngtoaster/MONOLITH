# MonoLink for Android

MonoLink is the standalone Android companion for the Windows MONOLITH DAW.
It has its own launcher entry, application ID (`com.monolith.monolink`),
app data and APK. It does not install, embed or depend on the Android
MONOLITH DAW (`com.monolith.daw`), and it is not a second full DAW.
The Windows host and Android companion share the Studio Link protocol;
they do not share an installer, storage, release signing identity, or
privileged app access.

## What the companion does

- **Pair:** Start Studio Link on Windows, then enter or scan the
  short-lived Windows pairing invitation in MonoLink and approve the phone
  on Windows. Pairing is explicit; it never starts when either app launches.
- **Session:** View the active Windows session, tracks, clip placement,
  playhead and supported edits. Windows owns edits and persistence. MonoLink
  does not browse the PC's files or replace an open project.
- **Companion:** Use thumb-sized Play, Pause, Stop, tempo, seek and
  track-mixer controls where the Windows host advertises them. Both screens
  act on the same session and stay in sync after approval. Record safety
  belongs to Windows, not to the phone. Never queue offline edits.
- **Disconnect:** End the pairing from either side. Leaving the eligible
  local Wi-Fi network, PC lock/close, denied permission or lost transport
  shuts down the link. There is no cellular, cloud, port-forward, or
  Discord fallback.

## Application and QA boundaries

The MonoLink app uses a standalone Android shell and a small frontend with
only the pairing and companion views. It must not include the MONOLITH audio
engine, project manager, DAW update installer, mic permissions, or files
from a session. A QA build may show a clear unavailable state before
native capability is enabled; it must never pretend to be connected. The
native transport uses the same audited private-network pairing and
origin/lease checks described in [Local Wi-Fi Studio Link](./local-studio-link.md).

For a distributable APK, verify the MonoLink package, launcher, absence of
DAW/audio components, signer and version; install on a phone and Fold
emulator and exercise the visible UI. Verify separately on physical Windows
and Galaxy devices over the same Wi-Fi, including named approval, actual
transport/edit round-trip, private network scope, permission denial, Wi-Fi
loss, and revocation. Simulated pairings and a successful APK launch do not
prove a physical local link. The separate Android DAW preview must remain
unchanged while MonoLink is being built.
