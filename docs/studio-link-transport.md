# Studio Link guarded transport (QA only)

This branch does not enable discovery or provide a physical Android-to-Windows
connection. Use the synthetic tests to prove the local command path only.

An approved companion may submit absolute `play`, `pause`, `stop`, and
`seek` actions (the last carries a finite absolute beat in the current
timeline). The host advertises only the applicable commands: Play when
stopped/paused, Pause when playing, Stop in either phase, and Seek only
when not playing. Stop always returns to beat zero. Pause preserves position.
These actions never arm a track, open or save a project, end a recording,
move a clip, add a marker, load a plug-in, or queue a command for reconnect.

The already accepted Windows graph and reported playback phase must match
the current renderer. The native command itself uses a nonblocking graph
lock and refuses a stale graph epoch. A short-lived one-shot receipt is
confirmed or rejected by the audio callback. The callback checks hardware
output, expected playback state, count-in, and the recording fence before
doing anything. Expired or cancelled receipts cannot act after the callback
recovers. No mutex, allocation, or IPC is needed in the receipt path inside
the callback. A stop or seek is cleanly rejected while recording or the
graph is transitioning.

The authority consumes request IDs, rejects concurrent work without queuing,
and advances the revision even for an acknowledged action with no display
change. The pairing coordinator must await the receipt, recheck the exact
approved native lease, and never forward a late result to a successor.
Transport status changes only after Windows acknowledges the action. A
command already accepted by the native audio callback cannot be undone
merely by disconnecting; no command is retained for replay after disconnect.

See `.github/workflows/studio-link-transport-qa.yml` for the restricted
Windows test run. Real device pairing and audio listening are separate.
