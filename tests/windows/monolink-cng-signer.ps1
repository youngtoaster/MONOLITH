[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Create','OpenAndSign','Cleanup')][string]$Mode,
  [Parameter(Mandatory)][ValidatePattern('^MonoLinkQa-Cng-[0-9a-f]{32}$')][string]$Alias,
  [Parameter(Mandatory)][string]$EvidenceRoot
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This QA requires a Windows CNG provider.' }
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Security.Cryptography;
public static class MonoLinkCngQa {
    private static readonly CngProvider Provider = CngProvider.MicrosoftSoftwareKeyStorageProvider;
    private static void Validate(CngKey key, string alias) {
        if (key.IsEphemeral || key.IsMachineKey ||
            !key.Provider.Equals(Provider) || key.KeyName != alias ||
            !key.Algorithm.Equals(CngAlgorithm.ECDsaP256) ||
            key.KeySize != 256 ||
            key.KeyUsage != CngKeyUsages.Signing ||
            key.ExportPolicy != CngExportPolicies.None) {
            throw new CryptographicException("Unexpected CNG identity attributes.");
        }
    }
    private static bool Exists(string alias) {
        return CngKey.Exists(alias, Provider, CngKeyOpenOptions.None);
    }
    public static void Create(string alias, string root) {
        if (Exists(alias)) throw new IOException("Refusing to overwrite a preexisting CNG alias.");
        if (!Directory.Exists(root) || Directory.GetFileSystemEntries(root).Length != 0)
            throw new IOException("Evidence directory must be new and empty.");
        var p = new CngKeyCreationParameters {
            Provider = Provider,
            KeyCreationOptions = CngKeyCreationOptions.None,
            KeyUsage = CngKeyUsages.Signing,
            ExportPolicy = CngExportPolicies.None,
        };
        using (var key = CngKey.Create(CngAlgorithm.ECDsaP256, alias, p)) {
            try {
                Validate(key, alias);
                using (var signer = new ECDsaCng(key)) {
                    var publicOnly = signer.ExportSubjectPublicKeyInfo();
                    var challenge = RandomNumberGenerator.GetBytes(32);
                    var signed = signer.SignData(challenge, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
                    if (!VerifyPublic(publicOnly, challenge, signed))
                        throw new CryptographicException("Process one signed or verified incorrectly.");
                    var request = new System.Security.Cryptography.X509Certificates.CertificateRequest(
                        "CN=MONOLITH isolated CNG signer QA", signer, HashAlgorithmName.SHA256);
                    using (var cert = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddMinutes(10))) {
                        File.WriteAllBytes(Path.Combine(root,"public-cert.der"), cert.RawData);
                    }
                    File.WriteAllBytes(Path.Combine(root,"public.spki"), publicOnly);
                    File.WriteAllBytes(Path.Combine(root,"challenge.bin"), challenge);
                    File.WriteAllBytes(Path.Combine(root,"signature.der"), signed);
                }
            } catch {
                key.Delete();
                throw;
            }
        }
    }
    private static bool VerifyPublic(byte[] spki, byte[] message, byte[] signature) {
        using (var verifier = ECDsa.Create()) {
            verifier.ImportSubjectPublicKeyInfo(spki, out int read);
            return read == spki.Length && verifier.KeySize == 256 && verifier.VerifyData(
                message, signature, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
        }
    }
    public static void OpenAndSign(string alias, string root) {
        var firstPublic = File.ReadAllBytes(Path.Combine(root,"public.spki"));
        var firstChallenge = File.ReadAllBytes(Path.Combine(root,"challenge.bin"));
        var firstSignature = File.ReadAllBytes(Path.Combine(root,"signature.der"));
        if (firstChallenge.Length != 32 || firstPublic.Length != 91 ||
            !VerifyPublic(firstPublic, firstChallenge, firstSignature))
            throw new CryptographicException("Invalid process one public evidence.");
        using (var key = CngKey.Open(alias, Provider, CngKeyOpenOptions.None)) {
            Validate(key, alias);
            using (var signer = new ECDsaCng(key)) {
                var newPublic = signer.ExportSubjectPublicKeyInfo();
                if (!CryptographicOperations.FixedTimeEquals(
                    SHA256.HashData(firstPublic), SHA256.HashData(newPublic)))
                    throw new CryptographicException("Persisted key fingerprint changed.");
                var fresh = RandomNumberGenerator.GetBytes(32);
                var freshSigned = signer.SignData(fresh, HashAlgorithmName.SHA256, DSASignatureFormat.Rfc3279DerSequence);
                if (!VerifyPublic(firstPublic, fresh, freshSigned))
                    throw new CryptographicException("Reopened key did not sign as the original identity.");
                fresh[0] ^= 1;
                if (VerifyPublic(firstPublic, fresh, freshSigned))
                    throw new CryptographicException("Mismatched challenge unexpectedly verified.");
                using (var other = ECDsa.Create(ECCurve.NamedCurves.nistP256)) {
                    if (VerifyPublic(other.ExportSubjectPublicKeyInfo(),firstChallenge,firstSignature))
                        throw new CryptographicException("Unrelated identity unexpectedly verified.");
                }
            }
        }
    }
    public static void Cleanup(string alias) {
        if (Exists(alias)) {
            using (var key = CngKey.Open(alias, Provider, CngKeyOpenOptions.None)) {
                Validate(key, alias);
                key.Delete();
            }
        }
        if (Exists(alias)) throw new CryptographicException("Disposable alias was not removed.");
    }
}
'@
switch ($Mode) {
  'Create'      { [MonoLinkCngQa]::Create($Alias, $EvidenceRoot); Write-Output 'Created user-scoped non-exportable CNG signer and verified signature.' }
  'OpenAndSign' { [MonoLinkCngQa]::OpenAndSign($Alias, $EvidenceRoot); Write-Output 'Reopened in a new process; public fingerprint stable, fresh and negative verification checks passed.' }
  'Cleanup'     { [MonoLinkCngQa]::Cleanup($Alias); Write-Output 'Disposable CNG alias absent.' }
}
