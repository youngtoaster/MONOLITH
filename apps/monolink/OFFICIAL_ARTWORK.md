# Official MONOLINK artwork

Only the standalone `com.monolith.monolink` app uses these resources. The
DAW artwork and package are unchanged.

- In-app silver/cyan wordmark:
  `src/monolink/assets/monolink-official-wordmark.jpg`,
  SHA-256 `23e5a2066488854993973d4dfa494e3230184786ffc3990474534ec4ae8ac982`.
  The complete original square JPEG is bundled; the heading only frames its
  centered lettering with CSS. Accessible name stays “MONOLINK”.
- Android launcher linked-waveform symbol:
  `src-tauri/gen/android/app/src/main/res/drawable-nodpi/monolink_official_launcher.jpg`
  relative to this app, SHA-256
  `afa5f4ec125fee7cd7f6c7f47ca2b0095f18e31243114ab46d21344acff60055`.
  The Android 8+ adaptive layers use the original JPEG unmodified plus a
  matching solid background. The 9 dp foreground inset brings measured
  colored/silver art inside the central 66 dp safe diameter on a 108 dp
  layer. Standard and round launcher resources resolve to the same image.

MONOLINK reuses the existing silent RIFF avatar only while disconnected and
the pairing dialog is closed. Tap the docked avatar for a three-second lap
through the app's safe-area corners and back. On reduced motion, the same
button gives a static reply with no lap or timer. Hide/Show is a separate local
MONOLINK preference; backgrounding, opening pairing, or resizing stops the lap.
The animation is inside the app and cannot intercept controls. RIFF needs no
project, account, or network information.
