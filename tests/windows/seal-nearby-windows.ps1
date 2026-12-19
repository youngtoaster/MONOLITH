$ErrorActionPreference = 'Stop'
$sourceSha = '76d34b03853a33e033fac501cb933032ab137600'
$recipientHash = 'd1e52fd61e22a6fc222054182659bd0f22ec26957662a9b8ed236ce795fa9331'
$source = Join-Path $env:GITHUB_WORKSPACE 'verified-windows-proof'
$recipient = Join-Path $env:GITHUB_WORKSPACE '.github/monolink-nearby-qa-recipient.pem'
$target = 'x86_64-pc-windows-msvc'
$basename = 'monolink-nearby-windows-qa.exe'
$asset = 'monolink-nearby-windows.zip.cms'
if ($env:GITHUB_REPOSITORY -cne 'youngtoaster/MONOLITH' -or
    $env:GITHUB_REF -cne 'refs/heads/qa/monolink-windows-nearby-sealed' -or
    $env:GITHUB_ACTIONS -cne 'true') { throw 'Use only the isolated Windows QA packaging workflow.' }
if ((& git -C $source rev-parse HEAD) -cne $sourceSha -or $LASTEXITCODE -ne 0) {
    throw 'Windows proof checkout is not the verified revision.'
}
$openssl = Join-Path $env:ProgramFiles 'OpenSSL/bin/openssl.exe'
if (!(Test-Path -LiteralPath $openssl -PathType Leaf)) { throw 'Trusted runner OpenSSL not found.' }
if ((& $openssl version) -notmatch '^OpenSSL 3\.' -or $LASTEXITCODE -ne 0) { throw 'OpenSSL 3 required.' }

$work = Join-Path $env:RUNNER_TEMP ('monolink-nearby-build-' + [guid]::NewGuid())
$out = Join-Path $env:RUNNER_TEMP 'monolink-windows-nearby-sealed'
New-Item -ItemType Directory -Path $work,$out | Out-Null
$sealedOk = $false
try {
    $der = Join-Path $work 'recipient.der'
    & $openssl x509 -in $recipient -outform DER -out $der
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $der -Algorithm SHA256).Hash.ToLowerInvariant() -cne $recipientHash) {
        throw 'Public recipient pin mismatch.'
    }
    & $openssl verify -CAfile $recipient $recipient
    if ($LASTEXITCODE -ne 0) { throw 'Public recipient certificate not currently valid.' }
    & $openssl x509 -in $recipient -checkend 0 -noout
    if ($LASTEXITCODE -ne 0) { throw 'Public recipient certificate expired.' }

    $manifest = Join-Path $source 'crates/monolith-lan-transport/Cargo.toml'
    $cargoTarget = Join-Path $work 'target'
    & cargo build --locked --manifest-path $manifest --target $target --target-dir $cargoTarget --features windows-discovery-physical-proof --example monolink-nearby-windows-qa
    if ($LASTEXITCODE -ne 0) { throw 'Windows fixture build failed.' }
    $exe = Join-Path $cargoTarget "$target/debug/examples/$basename"
    $proof = & $exe --verify-no-network
    if ($LASTEXITCODE -ne 0 -or $proof -cne 'No listener, DNS service or production capability invoked.') {
        throw 'No-network gate was not verified on exact exe.'
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($LASTEXITCODE -ne 0 -or !$vs) { throw 'Trusted MSVC tools unavailable.' }
    $version = (Get-Content -Raw -LiteralPath (Join-Path $vs 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt')).Trim()
    if ($version -notmatch '^14\.\d+\.\d+$') { throw 'Unexpected runtime tools version.' }
    $dumpbin = Join-Path $vs "VC/Tools/MSVC/$version/bin/Hostx64/x64/dumpbin.exe"
    $pe = & $dumpbin /headers /dependents $exe
    if ($LASTEXITCODE -ne 0 -or ($pe -join "`n") -notmatch '(?im)^\s*8664 machine \(x64\)\s*$') { throw 'EXE did not verify as x64.' }
    $imports = @($pe | ForEach-Object {
        if ($_ -match '^\s+([A-Za-z0-9_.-]+\.dll)\s*$') { $Matches[1].ToLowerInvariant() }
    } | Sort-Object -Unique)
    if ($imports.Count -lt 2 -or $imports -notcontains 'dnsapi.dll') { throw 'Could not confirm inbox DNS dependency.' }

    $payload = Join-Path $work 'payload'
    New-Item -ItemType Directory -Path $payload | Out-Null
    Copy-Item -LiteralPath $exe -Destination (Join-Path $payload $basename)
    @'
MONOLINK Nearby | private Windows discovery-only test
======================================================
Same trusted private Wi-Fi as the Samsung Nearby tester. This does not pair or edit projects.
Extract both tester files locally. Open ordinary PowerShell in the extracted Windows folder:
  & .\monolink-nearby-windows-qa.exe --supervised-private-wifi
Do not run as administrator. If Windows requests a firewall exception, elevation, or a
security/protection override, cancel and stop. Do not change firewall, router or route settings.
Select the intended Wi-Fi. Type START, then the displayed ADVERTISE command. Compare the
suffix shown on the Samsung. Enter stops; 25 seconds is the limit. No removed/stale listing
is proof of connectivity; this test only checks discovery. Do not share this executable.
'@ | Set-Content -Encoding UTF8 (Join-Path $payload 'START HERE.txt')

    $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifestData = [ordered]@{
        sourceSha = $sourceSha; sourceQaRun = 50554480971; sourceQaJob = 155990686404
        packagingSha = $env:GITHUB_SHA; packageRun = $env:GITHUB_RUN_ID
        asset = $basename; target = $target; machine = '0x8664'; imports = $imports
        bytes = (Get-Item -LiteralPath $exe).Length; sha256 = $hash
        build = 'debug test only'; execute = '--verify-no-network'; noNetworkPassed = $true
        physicalDiscoveryVerified = $false; pairingEnabled = $false
    }
    $manifestData | ConvertTo-Json -Depth 5 | Set-Content -Encoding UTF8 (Join-Path $payload 'receipt.json')
    $zip = Join-Path $work 'monolink-nearby-windows.zip'
    Compress-Archive -Path (Join-Path $payload '*') -DestinationPath $zip
    $sealed = Join-Path $out $asset
    & $openssl cms -encrypt -binary -aes-256-gcm -in $zip -outform DER -out $sealed $recipient
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $sealed -PathType Leaf)) { throw 'Sealing failed.' }
    # No plaintext or archive assets under the only uploaded directory.
    [ordered]@{
        cipher = 'CMS AES-256-GCM DER'; ciphertext = $asset; recipientSha256 = $recipientHash
        sha256 = (Get-FileHash -LiteralPath $sealed -Algorithm SHA256).Hash.ToLowerInvariant()
        bytes = (Get-Item -LiteralPath $sealed).Length; sourceSha = $sourceSha
        packagingSha = $env:GITHUB_SHA; runId = $env:GITHUB_RUN_ID; runAttempt = $env:GITHUB_RUN_ATTEMPT
    } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $out 'sealed-receipt.json')
    $sealedOk = $true
} finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -Recurse -Force -LiteralPath $work }
    if (!$sealedOk -and (Test-Path -LiteralPath $out)) { Remove-Item -Recurse -Force -LiteralPath $out }
}
