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

Every new stable version pushed to main automatically requests a paired
Windows and Android release. Missing signing configuration blocks publication
for both platforms. After provisioning, rerun the failed jobs or dispatch
**Paired Windows and Android release** on main with publish_paired enabled.
Existing version tags are never replaced. Keep the signing key backed up
offline for all future versions. Never commit it.

## Publish an Android GitHub Release from Actions

After this workflow is on `main`, open **Actions → Publish Android GitHub
Release → Run workflow** and choose the `main` branch. The workflow rebuilds
the same verified, stably signed APK as the paired release, then publishes a
GitHub Release with `GITHUB_TOKEN`. It does not fall back to a debug key.

| Input | Default | Purpose |
| --- | --- | --- |
| `tag` | empty | `v3.4.0` or `v3.4.0-android-preview.1`. Empty auto-derives `v<version>` or the next unused `v<version>-android-preview.N`. |
| `release_name` | empty | Release title. Empty uses `MONOLITH DAW <tag>`. |
| `prerelease` | `true` | Preview tags must stay prereleases. A stable `v<version>` tag requires this off. |
| `release_notes` | empty | Optional notes. Empty uses the current `CHANGELOG.md` section for this version. |

Stable `v<version>` tags remain the paired Windows and Android release
identity. Prefer an `android-preview` prerelease unless you intend this
Android-only publication to occupy that version tag. Existing tags and
releases are never replaced. `CHANGELOG.md` must start with the current
package version, matching `scripts/check-release.py`.

The stable app installs separately from preview2. Keep preview projects backed
up before uninstalling that preview. Settings → Updates controls automatic
startup checks. After selecting Install Android update, grant Android permission
to install from MONOLITH if prompted, then retry. Confirm the Android installer
to finish. The updater checks the APK size, digest, package, version and signer.

Both jobs must pass independently on the same commit. The publish job compares
receipts and file digests, rejects existing tags and drafts, uploads both
binaries to one draft, checks the uploaded digests and only then publishes.
If a failed network/upload attempt left an unpublished draft, inspect it
before retrying rather than moving or overwriting a previously released tag.

## Owner setup from a Windows checkout

Install Python 3, a JDK with keytool, and GitHub CLI. Sign in with
`gh auth login` using a repository administrator account. From the repository
root run the following in PowerShell with your existing private key and alias.

```powershell
python scripts/configure-android-signing.py "$HOME\MONOLITH-private\release.p12" --alias monolith
```

Only if there has **never** been a stable signing key for com.monolith.daw,
use this first-time command instead.

```powershell
python scripts/configure-android-signing.py "$HOME\MONOLITH-private\release.p12" --create
```

Keep a secure offline backup of the keystore and password. The tool asks for
confirmation before uploading to Actions and again before starting the release.
Use `--check-only` for local verification without GitHub access. If setup is
interrupted after creation, reuse that same file without `--create`.
