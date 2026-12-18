# Optional Studio Sessions Rich Presence

Windows Studio beta builds can opt into Discord desktop Rich Presence.
Build an authorized beta with `MONOLITH_BUILD_STUDIO_BETA=1` and set
`MONOLITH_DISCORD_APPLICATION_ID` to the registered application's public
decimal Application ID. Never supply a bot token, client secret, webhook
URL, or interaction-verification key. Regular builds and builds without
a valid public ID cannot opt in.

Once enabled and connected to a Studio Session, the app only publishes
generic text and occupancy (for example, “3/6 collaborators”) to the
running Discord desktop client's local named pipe. No project, track,
user, audio, session code, URL or Join credential is included. Leaving
or disabling sends a clear and stops publishing. If Discord is not
reachable, clear is best effort; the DAW does not depend on Discord.

This uses the documented [desktop RPC IPC](https://docs.discord.com/developers/topics/rpc).
It does not authenticate to any public API. A signed-in Discord desktop
client and authorized App ID are needed to verify live display. An
isolated fixture does not establish that Discord accepts the command
or displays presence; if rejected, the app stops that update without
attempting authentication or other endpoints.

For now share private join links in Discord messages. A native Discord
Join button remains off until its supported invite flow and a separately
scoped, short-lived join credential are verified. Never use the room
bearer as a public Rich Presence link.
