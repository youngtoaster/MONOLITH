# Android Keystore signer smoke - isolated QA only

The disposable Android API 36 emulator installs a separate no-permissions,
launcher-free instrumentation APK. It is not a MonoLink or MONOLITH build
and is never uploaded. There is no Tauri, WebView, network, camera, real user
credential, pairing implementation, or fallback key storage in this harness.

Using [Android Keystore](https://developer.android.com/privacy-and-security/keystore)
and [KeyGenParameterSpec](https://developer.android.com/reference/android/security/keystore/KeyGenParameterSpec),
it creates a fresh namespaced P-256 signing-only alias with the AndroidKeyStore
provider, signs and verifies a synthetic message using `SHA256withECDSA`, and
rejects a changed message. The signature is not emitted. Only the SHA-256
fingerprint of the public X.509 SubjectPublicKeyInfo is compared. The private-key
object has neither an encoding nor an export format. A device or provider whose
Keystore fails these checks is not given a fallback key.

The workflow force-stops the test process, resolves the same entry without
regenerating it, and repeats signing with a different synthetic message and an
independently initialized process token. It then deletes the alias and verifies
absence using a fresh store and another process. On failure it also attempts
alias cleanup on the same disposable emulator, then uninstalls the test package
and destroys the emulator. The ephemeral APK signing key is a distinct build
fixture and is deleted with runner temporary files; it is never an app key.

[KeyInfo.getSecurityLevel](https://developer.android.com/reference/android/security/keystore/KeyInfo#getSecurityLevel())
is reported as emulator metadata only. This does not prove physical TEE or
StrongBox backing, attestation, persistence across OS reboot, backups or app
reinstall, nor does it establish production trust/consent policy. Check a
physical representative device separately before making any hardware claim.
