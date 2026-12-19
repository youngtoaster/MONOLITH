# Local Wi-Fi Studio Link

**Studio Link** connects an Android phone to an open Windows MONOLITH session on
the same trusted Wi-Fi network. It is separate from self-hosted Studio browser
rooms, Discord invites, and the Android port test preview. It does not use a
cloud service, public rendezvous, internet relay, UPnP or port forwarding.

## User workflow

1. In the Windows app, open the session you want to control and choose
   **Studio Link → Start link**. The app shows a short-lived pairing QR or an
   equivalent copyable invitation. It contains only connection proof and is
   treated as a secret; do not paste it into public chats.
2. On Android, choose **Link to Windows**, scan or paste the invitation, then
   approve the named phone on the Windows app. A connection waiting for approval
   receives no project details. Both devices must use the same trusted Wi-Fi.
   Wired Ethernet is not eligible.
3. Choose **Session** to see the current song timeline, track list, playhead, and
   supported editing actions. Choose **Companion** for larger touch controls:
   play/stop, seek, tempo, track selection, mute, solo and level. On a cover
   screen, companion is the compact default; the inner display can use the
   larger session layout. Both views drive the same Windows session.
4. To end the link, choose **Disconnect** on the phone or **Stop link** on
   Windows. Turning off Wi-Fi or switching networks must stop commands rather
   than route them over cellular, a VPN, or an internet fallback.

## Release requirements

- Windows opts in each time, binds a selected physical Wi-Fi interface on a Private Windows network profile only, verifies
  actual same-prefix peers, and stops on adapter/profile change. Do not bind
  all interfaces, route to a discovery address, open a public firewall
  profile, or silently change firewall policy.
- Android uses a per-socket Wi-Fi binding, verifies an active eligible subnet,
  does not fall back to cellular/VPN, and handles current local-network runtime
  permissions. Pairing uses an established TLS implementation with a
  host-authenticated certificate pin in the invitation, single-use
  high-entropy pairing material, expiry, and explicit host approval. Do not
  transmit secrets through application logs, URLs, analytics or persisted
  browsing history. See the Android [network selection] and [local
  permission] guidance and Windows [firewall profile guidance].
- Windows is authoritative. A snapshot contains logical IDs, display labels,
  bounded geometry and allowed control values, never local file paths, audio
  bytes or plug-in binary state. One approved phone is enough for the first
  release. Do not load files or native plug-ins from remote input.
- Commands have an explicit allowlist, session identity, bounded values and
  operation IDs. Reject stale revisions, previous project identities,
  unavailable capabilities, duplicate commands, and mutations blocked by
  normal recording/project barriers. Never queue edits during disconnect or
  silently reopen/replace a Windows project. A reconnect gets fresh state
  after explicit consent. Destructive edits, media transfer, full plug-in
  editing and audio streaming are not in the first slice.
- Verify two-device Windows and Android operation on the same local router,
  including Fold cover/inner switch while linked, transport and an audible
  mix adjustment, editor consistency, packet loss, unrelated same-LAN peers,
  expired/reused invitations, revocation, pause/resume, and no connection on
  cellular, VPN, separate Wi-Fi, guest-isolated Wi-Fi, or public interfaces.
  Browser layout and loopback fixtures do not replace the two-device test.

[network selection]: https://developer.android.com/reference/android/net/Network
[local permission]: https://developer.android.com/privacy-and-security/local-network-permission
[firewall profile guidance]: https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall
