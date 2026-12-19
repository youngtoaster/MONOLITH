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
