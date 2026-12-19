# Scoped Discord guest ticket (server protocol only)

This is a signaling-server prerequisite, not Discord Social SDK integration. It
is off by default. Set `MONOLITH_STUDIO_DISCORD_INVITES=1` on an intentionally
configured Studio service to opt into disposable tests. The public service
must still use the trusted Studio HTTPS/WSS deployment; do not treat local
WebSocket test success as live Discord or deployment success.

- An authenticated active primary host can explicitly send
  `{type:"room:discord-ticket",requestId:"opaque-request-id"}` on the existing
  room socket. The response is `room:discord-ticket` with that request ID,
  `ticket`, `issuedAt`, and `expiresAt` (Unix milliseconds), or
  `room:discord-ticket-denied`. Do not log or publicly show the ticket.
  `room:discord-ticket-revoke` cancels that host socket's unused tickets.
- Present only the one-time ticket through an accepted private native invite;
  never use a reusable Studio room code, host credential, resume token,
  project title, peer names, or a user-provided destination. A host must mint
  a separate ticket for each guest. The ticket expires after 90 seconds.
- On explicit guest confirmation in MONOLITH, open the preconfigured
  `/ws/collab` endpoint; the first frame is exactly
  `{type:"room:join-discord",ticket:"dj1.…",displayName:"…"}`.
  Possessing a ticket is necessary, not host ownership or persistent auth.
  A bad/expired/consumed ticket requires a fresh invite. A valid attempt is
  consumed even when the room fills before redemption.
- `room:init-discord` returns an opaque public `roomId`, peer ID, version,
  roster, and current portable project snapshot. Do not attempt reconnect
  with this capability. Restricted guests can use ordinary WSS edits and
  cursors but receive no reusable code, room epoch, resume credential, ICE
  details, RTC signaling, WAV offers, or host privileges. Host departure or
  replacement closes these guest sockets and invalidates outstanding tickets.

Run `node --import tsx tests/collab/studio-discord-guest.test.mjs` from the
repository root, plus the existing ordinary signaling and WAV tests.
