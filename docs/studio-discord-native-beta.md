# Native Discord Join and Rich Presence: private Windows beta

This is an opt-in packaging path, not a switch for a public release. The ordinary
installer must remain independent of the Discord SDK and must not package it.

## Build

1. Use Windows x64 with Node 24, the MONOLITH Rust/Tauri toolchain, CMake 3.26 or later and
   Visual Studio 2022 C++ x64 build tools. Under the MONOLITH application in
   the [Discord Developer Portal](https://discord.com/developers/applications),
   verify that Discord authorizes the integration for MONOLITH as a DAW. Review
   the desktop public-client/PKCE setup against
   [Discord's C++ instructions](https://docs.discord.com/developers/discord-social-sdk/getting-started/using-c%2B%2B).
   This beta does not use an application secret, bot token, or release webhook.
2. Extract the official SDK 1.11.25943 outside the repository. Do not commit
   the archive, headers, static/import libraries, runtime or acquire links. The
   packager checks the SHA-256 of the five expected Windows release files
   against the reviewed package. If a file changes, re-review and update the
   pin rather than disabling verification.
3. Supply the exact trusted HTTPS DNS origin of the private Studio endpoint.
   The endpoint operator must enable the scoped Discord guest ticket feature
   for this beta. See [guest ticket scope](studio-discord-guest-ticket.md).
4. Run in PowerShell:

   ```powershell
   npm ci
   $env:MONOLITH_STUDIO_BETA_ORIGIN = 'https://studio.example.org'
   $env:MONOLITH_ENABLE_DISCORD_SOCIAL_BETA = '1'
   $env:MONOLITH_DISCORD_APPLICATION_ID = '1583610062252015788'
   $env:MONOLITH_STUDIO_DISCORD_SDK_ROOT = 'C:\private\discord_social_sdk'
   npm run studio:package:test
   npm run studio:package
   ```

   Replace the example path and hostname. The build produces a distinct
   Studio Beta package; do not attach the test installer to a stable release.
   The installed DLLs and notices go under `discord-social/` next to the app.

## Release checks

- In the ordinary opt-out package, the two SDK DLLs and their Notices must be
  absent. For the private opt-in package, compare exact installed resources
  against the installer and check the x64 bridge and official SDK bits.
- Verify Discord cold starts the exact installed Windows executable. The SDK
  registers this application's executable and a fixed launch marker, not the
  separate `monolith-studio` URI or the invite itself. Check coexistence with
  another install or a foreign URI handler, and ensure the regular private
  link registration is not overwritten. This is Discord's documented
  [executable launch command](https://discord.com/developers/docs/social-sdk/classdiscordpp_1_1Client.html),
  not a second custom Windows URL handler.
- Start with no Discord running, a fresh app profile and generic Rich Presence
  off. MONOLITH must remain usable. No activity should appear by default.
- Use two authorized separate Discord test accounts with Discord desktop
  installed and connected to a trusted Studio endpoint. In a live studio,
  turn on Rich Presence. The second account should see only generic activity
  and occupancy, never a project name, file or room identifier.
- With the host's explicit opt-in, publish one scoped invitation. From
  the second Discord account, click the real Join button once with MONOLITH
  open and once from a fresh invite while MONOLITH is closed. In each case,
  the app must offer review and not touch the open project or connect before
  Join. Verify a live edit reaches the host only after confirming.
- Verify the scoped ticket is refused after use or expiry, the seventh seat is
  refused, and Join disappears when the room fills or closes. Disable the
  feature and check that the activity and Join button clear.
- Check route selection over two independent Internet connections, the exact
  packaged WebView2 executable, plus the ordinary release gates. See
  [Discord's invite testing guide](https://docs.discord.com/developers/discord-social-sdk/development-guides/managing-game-invites).
  A fake Discord pipe, an isolated signaling test, or a successful C++ link
  is not evidence that Discord displays or delivers the real Join button.
