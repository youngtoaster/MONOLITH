# MONOLITH Studio Host: browser preview

Run a private room from your Windows PC. Up to six people, including you, can
work on the same Studio draft and see live edits and named cursors. Guests use
the invite in their browser; they don't install MONOLITH or create an account.

This preview isn't the Windows DAW installer. Native plug-ins, local recordings,
WAV sharing, native Discord Join, and native audio export are not part of the
browser pilot. Keep the normal Windows app for full project work and use a
disposable draft in the pilot. Discord can carry the private link; it does not
host the session.

## Host on your Windows PC

1. Install [Node.js 24 LTS](https://nodejs.org/en/download) once. Extract the
   **MONOLITH Studio Host** ZIP, then double-click **Start MONOLITH Studio.cmd**.
   No build tools, Docker, or administrator privileges are needed to run the kit.
2. Open the **Host controls** address shown in the launcher. It is local to your
   PC. Copy the host key there without sharing it. Open the **Studio** address
   to try it by yourself.
3. For friends on the internet, expose **only port 31955** through your own
   HTTPS tunnel. A host-only option that does not require router port forwarding
   is [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel).
   Install Tailscale, sign in on your PC, and choose to enable Funnel for this
   device. In a second terminal run:

   ```powershell
   tailscale funnel 31955
   ```

   Use the public HTTPS URL Tailscale prints. Do **not** expose the separate Host
   controls address or its port. The Funnel URL is public, but making a room
   requires your host key, and entering an existing room requires its private
   invite. Tailscale has its own account requirements and bandwidth limits.
   You can also use an owner-controlled reverse proxy with valid HTTPS and
   WebSocket forwarding. The launcher never turns on a tunnel for you.
4. Open the **public HTTPS Studio URL** in your browser before creating a room.
   Go to **Settings → Collaboration**, enter your display name and host key,
   then choose **Create session**. Copy the invite link directly from the app and
   send it to your friends privately. A room created from the local
   `127.0.0.1` address produces a local-only invite; if that happens, reopen
   the HTTPS URL and create a new room there.

Keep the launcher and tunnel running until everyone is done. Stop the tunnel
and close the launcher when you finish. Restarting the host ends the room and
generates a new host key. Do not use the room as a backup of your project.
Your host PC handles room edits and cursor traffic over WebSockets. It doesn't
need a separate TURN relay for this browser preview.

## What to send your friends

> Here’s our private MONOLITH Studio invite: [paste your invite link]. Open it
> and pick **Open in browser**, enter your display name, then choose **Join
> session**. No install, Discord sign-in, or host key needed. Please don’t
> forward the link.

The code stays in the link fragment and is not sent as part of an HTTP page
request. Anyone you forward the full link to can try to join, so treat it like
a password. If the browser can't connect, make sure the host and the HTTPS
tunnel are still running, or ask the host for a fresh invite. Never accept a
browser certificate warning. If the room is full, wait for a seat or use a
separate room.

## Build from source instead

From this version of MONOLITH with Node 24:

```text
npm ci
npm run studio:host:build
npm run studio:host
```

The ordinary MONOLITH build does not enable this same-origin browser-host
mode. The Host launcher binds both listeners to loopback and exposes nothing
to the internet by itself. The Studio listener serves the browser app and
room service; the separate control listener only reveals the host key on
this PC. Browser collaboration uses the exact origin serving the app, not
a network address embedded in a room invite.

See [the advanced self-host runbook](https://github.com/youngtoaster/MONOLITH/blob/624f9aaf65ad2efe0093a02211ca539836d910f9/docs/studio-sessions-self-host.md) if you
operate your own server and need a host-specific Windows beta or WebRTC/TURN.
