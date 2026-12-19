# MonoLink Windows host bridge (isolated QA)

The Windows launcher only constructs an inert Studio Link adapter for the native
bundled main window. The separately registered app-level capability still returns
`false`; this change does not activate LAN hosting. Neither a normal browser nor a
detached editor offers pairing. The native plugin ACL/worker is a second fence,
not an activation fallback.

A local gesture chooses an opaque native interface selection and starts a
one-use offer. A second gesture explicitly approves the exact pending peer.
Session data remains private until the matching native run emits its paired event
with an active lease. The adapter uses that same run and lease for every outgoing
snapshot/result; it never sends a full project, audio, plug-in state, or private
track identity. Project generation change, app/panel close, declined approval,
expiry, sequence/lease rejection, or transport failure stops the run.
There is no background reconnect or new authority after replacement.

This branch exposes the five edits accepted by its exact native product wire:
track focus, tempo, mute, solo, and fader level. Play/Pause/Stop/Seek were validated
separately at the audio/store boundary, but must remain unadvertised here until
the matching native wire integration and end-to-end tests are in place. The host
does not save or open files or start/stop recording on behalf of a peer.

TypeScript tests use a mock native bridge and synthetic session; they do not
prove Windows network behavior, physical Android Wi-Fi, or an installed
end-to-end live edit.

Use `npm run build && python tests/layout/lan-host-adapter.py` to run the
production renderer through the File menu with a synthetic Windows native
bridge. The same build is tested with and without an available capability;
the paired case checks real UI approval, the authoritative tempo receipt, and
that closing the panel sends a stop. The mock does not enable production IPC.

### Private physical test host

This is a separate debug test build, not a release or updater. On Windows, build it with
`npm run tauri -- build --debug --no-bundle --features monolink-windows-physical-qa --config src-tauri/tauri.windows-lanqa.conf.json`.
Its app identifier and project profile are separate (`com.monolith.daw.lanqa`).
Use a fresh synthetic project, a Windows Wi-Fi connection with a Private network profile, and a Samsung
device on the same trusted Wi-Fi (wired Ethernet is not supported). In the host, choose File → MonoLink Studio
Link, choose the eligible Wi-Fi interface, then click Start link. Paste the temporary
code into the separate MonoLink Android tester and approve the displayed phone on
Windows. Stop the link when finished. Do not change firewall policy, forward
ports, use a public network, or use your only copy of a project.

Check that no session is shown before approval, an allowed phone transport or
mixer change reaches Windows, both views survive fold/unfold, and disconnect or
Wi-Fi loss immediately disables controls. Windows CI launches the QA app and
checks the menu without starting a listener. It does not replace the two-device
test or publish the debug host. The release profile cannot build this feature;
the normal app identity remains disabled even in a debug build with the feature.

### Discovery availability boundary

The Windows availability UI is separate from manual pairing. Its injected native
adapter retains the user's explicit opt-in and selected verified Wi-Fi interface,
but must only advertise while the app is open, that interface still qualifies,
and the active project can be shared safely. Turning availability off stops it;
forgetting a phone revokes remembered authorization and any active link to it.

The discovery hint is standard DNS-SD service type `_monolink._tcp`, an instance
named `MONOLITH Studio <random 6–8 ASCII alphanumeric suffix>`, and TXT `v=1`
only. Keep the suffix unique to the live announcement. Never publish the
project name, device name, user name, pair comparison value, token, fingerprint,
or other secret in discovery. Discovery is a locator hint, not evidence of
host identity. The first request's bounded comparison display and dual approval
are provided by the native pairing flow. The UI neither derives credentials nor
stores or reuses them.

The default app has no injected discovery adapter. Existing native capability
gates remain unchanged; this UI alone implements no advertisement, sockets,
trusted reconnection, or device persistence.
