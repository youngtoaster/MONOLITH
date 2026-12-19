param(
  [Parameter(Mandatory=$true)][string]$RecipientPem,
  [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$RecipientFingerprint,
  [switch]$ToolPreflight
)
$ErrorActionPreference = 'Stop'
$branch = 'refs/heads/qa/monolink-windows-private-delivery-openssl'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_REPOSITORY -ne 'youngtoaster/MONOLITH' -or $env:GITHUB_REF -ne $branch) {
  throw 'Recipient encryption is restricted to the isolated hosted Windows QA delivery workflow.'
}
if ($env:GITHUB_SHA -notmatch '^[0-9a-f]{40}$') { throw 'Missing validated QA commit.' }

# Do not resolve through PATH, download an executable, or fall back to plaintext.
$candidates = @(
  # actions/runner-images Install-OpenSSL.ps1 pins this system install root.
  (Join-Path $env:ProgramFiles 'OpenSSL/bin/openssl.exe'),
  (Join-Path $env:ProgramFiles 'Git/mingw64/bin/openssl.exe'),
  (Join-Path $env:ProgramFiles 'Git/usr/bin/openssl.exe'),
  (Join-Path $env:ProgramFiles 'OpenSSL-Win64/bin/openssl.exe')
)
$openssl = $null
foreach ($candidate in $candidates) {
  if (!(Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
  $description = & $candidate version 2>$null
  if ($LASTEXITCODE -eq 0 -and $description -match '^OpenSSL 3\.') {
    $openssl = $candidate
    break
  }
}
if (!$openssl) { throw 'No supported OpenSSL 3 executable found in the trusted runner installation paths.' }
Write-Host "Using trusted installed OpenSSL: $description"

$recipient = (Resolve-Path -LiteralPath $RecipientPem).Path
if ($ToolPreflight) {
  $ciphers = & $openssl list -cipher-algorithms
  if ($LASTEXITCODE -ne 0 -or ($ciphers -join " ") -notmatch '(?i)\baes-256-gcm\b') {
    throw 'Trusted runner OpenSSL is missing AES-256-GCM; no packaging can proceed.'
  }
  $probe = Join-Path $env:RUNNER_TEMP ('monolink-recipient-' + [guid]::NewGuid().ToString('N') + '.der')
  try {
    & $openssl x509 -in $recipient -outform DER -out $probe
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $probe) -or
        (Get-FileHash -LiteralPath $probe -Algorithm SHA256).Hash -ine $RecipientFingerprint) {
      throw 'Preflight rejected the recipient SHA-256 DER fingerprint.'
    }
    & $openssl x509 -in $recipient -checkend 0 -noout
    if ($LASTEXITCODE -ne 0) { throw 'Preflight recipient certificate expired.' }
    Write-Host 'PASS trusted OpenSSL AES-256-GCM and exact pinned public recipient.'
  } finally {
    if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force }
  }
  return
}
$source = Join-Path $env:GITHUB_WORKSPACE 'src-tauri/target/debug/monolith-daw.exe'
if (!(Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Freshly tested host executable missing.' }
$plain = Join-Path $env:RUNNER_TEMP ('monolink-windows-plain-' + [guid]::NewGuid().ToString('N'))
$public = Join-Path $env:RUNNER_TEMP 'monolink-windows-ciphertext'
if (Test-Path -LiteralPath $public) { throw 'Unexpected existing public staging directory.' }
New-Item -ItemType Directory -Path $plain, $public | Out-Null
$success = $false
try {
  $certDer = Join-Path $plain 'recipient.der'
  & $openssl x509 -in $recipient -outform DER -out $certDer
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $certDer) -or
      (Get-FileHash -LiteralPath $certDer -Algorithm SHA256).Hash -ine $RecipientFingerprint) {
    throw 'Recipient certificate does not match the approved SHA-256 DER fingerprint.'
  }
  & $openssl x509 -in $recipient -checkend 0 -noout
  if ($LASTEXITCODE -ne 0) { throw 'The recipient certificate expired.' }

  $exe = Join-Path $plain 'MonoLink-Windows-Host-QA.exe'
  Copy-Item -LiteralPath $source -Destination $exe
  $instructions = Join-Path $plain 'START HERE.txt'
  @'
MonoLink Windows host, separate debug test build
Do not redistribute. This is not the stable MONOLITH build.

1. Extract the ZIP, then run MonoLink-Windows-Host-QA.exe.
2. Keep Windows and the Samsung phone on the same trusted private Wi-Fi.
3. Start a disposable song. Choose File > MonoLink Studio Link, select
   the eligible private interface, and click Start link.
4. Paste the private pairing code into the separate Android MonoLink
   tester. Approve the named phone on Windows.
5. Use Companion to try a mixer or transport change and Session to view
   the timeline. Fold/unfold or turn off Wi-Fi to check controls and loss.
6. Stop the link when finished. Do not forward ports, change firewall
   policy, or open the only copy of a real song in this tester.
'@ | Set-Content -LiteralPath $instructions -Encoding utf8
  $inner = Join-Path $plain 'build.json'
  @{
    schema=1; platform='windows'; kind='private-debug-tester'
    executable='MonoLink-Windows-Host-QA.exe'
    executable_sha256=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    commit=$env:GITHUB_SHA
  } | ConvertTo-Json | Set-Content -LiteralPath $inner -Encoding utf8
  $zip = Join-Path $plain 'MonoLink-Windows-Host-QA.zip'
  Compress-Archive -LiteralPath $exe, $instructions, $inner -DestinationPath $zip -CompressionLevel Optimal
  $cipher = Join-Path $public 'MonoLink-Windows-Host-QA.zip.cms'
  & $openssl cms -encrypt -binary -aes-256-gcm -in $zip -outform DER -out $cipher $recipient
  if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $cipher) -or (Get-Item -LiteralPath $cipher).Length -le 0) {
    throw 'Recipient encryption failed; no artifact can be uploaded.'
  }
  & $openssl cms -cmsout -inform DER -in $cipher -noout
  if ($LASTEXITCODE -ne 0) { throw 'The encrypted CMS object could not be parsed.' }
  @{
    schema=1; platform='windows'; kind='recipient-encrypted-debug-tester'
    commit=$env:GITHUB_SHA; artifact='MonoLink-Windows-Host-QA.zip.cms'
    bytes=(Get-Item -LiteralPath $cipher).Length
    sha256=(Get-FileHash -LiteralPath $cipher -Algorithm SHA256).Hash.ToLowerInvariant()
    recipient_sha256=$RecipientFingerprint.ToLowerInvariant()
  } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $public 'receipt.json') -Encoding utf8
  $success = $true
} finally {
  # The sole public artifact directory must never contain a plaintext file.
  Remove-Item -LiteralPath $plain -Recurse -Force
  if (!$success) { Remove-Item -LiteralPath $public -Recurse -Force }
}
