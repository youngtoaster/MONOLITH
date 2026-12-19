# Android QA and paired release gate

The Android port uses the existing MONOLITH Android package ID `com.monolith.daw`.
The Android download uses the shared version and changelog and is named
`Monolith-Setup-<version>-android.apk`. It is a single universal APK for
ARM64 Galaxy phones and x86-64 Android emulators. The Windows installer name is
unchanged: `Monolith-Setup-<version>.exe`.

## Test without publishing

A push to a `qa/android-*` branch that changes `src-tauri/gen/android/**` or
`tests/android/**` runs **Android installable QA (non-publishing)**. Once the
workflow is on the default branch it can also be dispatched explicitly for
that QA ref. The complete generated Gradle project and
`tests/android/installed-smoke.py` are required. The workflow compiles the debug
APK from the exact commit, verifies its identity/version and both ABIs, then
installs the same APK on a phone AVD and a separate Pixel Fold AVD. It does not
use any release secrets. The phone test rotates the app; the Fold test invokes
the emulator's actual fold/unfold state instead of resizing a phone. Save/reopen
is required on both. The debug artifact is for test use only.

An AVD is not a Samsung Galaxy or a physical Fold7. The installed QA does not
prove real-device audio I/O/latency, OEM microphone behavior or hardware MIDI.
Complete representative physical phone and Fold checks before enabling first
stable Android distribution.

## Configure stable signing and publication

Use the repository owner's established Android app signing key for this
identity, or provision a dedicated stable signing key before the first public
build. Once installed on user devices, future sideloaded updates must keep that
signing identity; a debug key is never acceptable. Configure Actions secrets
in GitHub directly, not in source, chat, build artifacts or logs:

- `MONOLITH_ANDROID_KEYSTORE_BASE64`
- `MONOLITH_ANDROID_KEYSTORE_PASSWORD`
- `MONOLITH_ANDROID_KEY_ALIAS`
- `MONOLITH_ANDROID_KEY_PASSWORD`

Set repository Actions variable `MONOLITH_ANDROID_SIGNER_SHA256` to the expected
64-character lowercase certificate fingerprint, with no separators. The
keystore is only materialized in a private temporary folder at the isolated
signing step and removed. It is not available to npm, Gradle or the emulator
step. No release is attempted if any required signing input is missing or if
the signed APK certificate differs.

For the first controlled paired release, bump the existing stable metadata
and changelog together, then dispatch **Paired Windows and Android release** on
`main` with `publish_paired` enabled. Do this only after signing is in place
and after the initial phone/Fold hardware checklist. The opt-in avoids
accidentally distributing an unprovisioned, untested first Android build.
After that, set repository Actions variable `MONOLITH_ENABLE_PAIRED_RELEASE`
to `1` to restore automatic publication on eligible version-bump pushes to
`main`. A push that has no new version skips publication. Without this
variable, ordinary pushes run the existing Windows QA but publish neither.
There is no Windows-only fallback after this workflow is adopted.

Both jobs must pass independently on the same commit. The publish job compares
receipts and file digests, rejects existing tags and drafts, uploads both
binaries to one draft, checks the uploaded digests and only then publishes.
If a failed network/upload attempt left an unpublished draft, inspect it
before retrying rather than moving or overwriting a previously released tag.
