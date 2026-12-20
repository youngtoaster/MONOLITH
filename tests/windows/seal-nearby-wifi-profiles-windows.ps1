$ErrorActionPreference = 'Stop'
$sourceSha = 'e7830b6f8cabbad3746e0e2838e9926f25e8d508'
$sourceTree = '7f791e82a0ab69e1b2d1c992d690c3c07184a455'
$recipientHash = 'bb5862439107f95b7213fbe34805f0353e71367b6e3d1efb01a3c5e2ff62eaff'
$source = Join-Path $env:GITHUB_WORKSPACE 'verified-windows-proof'
$recipient = Join-Path $env:GITHUB_WORKSPACE '.github/monolink-nearby-wifi-profiles-recipient.pem'
$target = 'x86_64-pc-windows-msvc'
$basename = 'monolink-nearby-windows-qa.exe'
$asset = 'monolink-windows-wifi-profiles.zip.cms'
if ($env:GITHUB_REPOSITORY -cne 'youngtoaster/MONOLITH' -or
    $env:GITHUB_REF -cne 'refs/heads/qa/monolink-windows-wifi-profiles-sealed' -or
    $env:GITHUB_ACTIONS -cne 'true') { throw 'Use only the isolated Windows QA packaging workflow.' }
if ((& git -C $source rev-parse HEAD) -cne $sourceSha -or $LASTEXITCODE -ne 0 -or
    (& git -C $source rev-parse 'HEAD^{tree}') -cne $sourceTree -or $LASTEXITCODE -ne 0 -or
    (& git -C $source status --porcelain) -or $LASTEXITCODE -ne 0) {
    throw 'Windows proof checkout is not the clean verified revision and tree.'
}
$openssl = Join-Path $env:ProgramFiles 'OpenSSL/bin/openssl.exe'
if (!(Test-Path -LiteralPath $openssl -PathType Leaf)) { throw 'Trusted runner OpenSSL not found.' }
if ((& $openssl version) -notmatch '^OpenSSL 3\.' -or $LASTEXITCODE -ne 0) { throw 'OpenSSL 3 required.' }

$work = Join-Path $env:RUNNER_TEMP ('monolink-nearby-build-' + [guid]::NewGuid())
$out = Join-Path $env:RUNNER_TEMP 'monolink-windows-wifi-profiles-sealed'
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
    $beforeHash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    $proof = & $exe --verify-no-network
    if ($LASTEXITCODE -ne 0 -or $proof -cne 'No listener, DNS service or production capability invoked.') {
        throw 'No-network gate was not verified on exact exe.'
    }
    & (Join-Path $source 'tests/windows/monolink-nearby-startup-preflight.ps1') -Exe $exe
        $nlmProof = & $exe --verify-nlm-readonly
    if ($LASTEXITCODE -ne 0 -or $nlmProof -cne 'Windows NLM inbox returned an exact live adapter association. No listener or discovery started.') {
        throw 'Inbox NLM adapter association did not verify on the exact rebuilt EXE.'
    }
    Write-Output $nlmProof
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant() -cne $beforeHash -or
        (& git -C $source status --porcelain) -or $LASTEXITCODE -ne 0) {
        throw 'The exact EXE or source checkout changed while being verified.'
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
Extract the entire ZIP to a folder first. This tester does not pair devices,
open a DAW project, or modify network or security settings.

Double-click monolink-nearby-windows-qa.exe for a read-only check. It cannot
start discovery. In ordinary PowerShell the same check is:
  & .\monolink-nearby-windows-qa.exe --check-no-network

The read-only check verifies the physical Wi-Fi adapter; Windows Public or
Private labels are not required. Use a Wi-Fi network you trust, even if
Windows labels it Public. Leave Windows and router settings as they are.
If Windows requests a firewall exception or elevated access, cancel.
Some routers and firewalls prevent devices seeing each other on Wi-Fi.
Put both devices on the same Wi-Fi. Use MONOLINK Nearby QA on Android.

To try discovery, double-click START MONOLINK DISCOVERY QA.cmd or open
ordinary PowerShell in the extracted folder and run:
  & .\monolink-nearby-windows-qa.exe --supervised-wifi

Choose the eligible adapter, type START, then type the displayed ADVERTISE
confirmation. Nothing is advertised before those steps. It lasts at most
25 seconds; press Enter to stop sooner. Check only whether the matching
studio appeared on Android and cleared after stopping. Do not send network
names, addresses, codes, or screenshots. Do not share this executable.
'@ | Set-Content -Encoding UTF8 (Join-Path $payload 'START HERE.txt')
    @'
@echo off
setlocal
pushd "%~dp0" || (
  echo Could not open the extracted tester folder.
  pause
  exit /b 1
)
echo MONOLINK Nearby QA: no discovery until you choose an adapter and approve it.
".\monolink-nearby-windows-qa.exe" --supervised-wifi
set "tester_status=%errorlevel%"
echo Tester exit code: %tester_status%
popd
pause
exit /b %tester_status%
'@ | Set-Content -Encoding ASCII (Join-Path $payload 'START MONOLINK DISCOVERY QA.cmd')

    $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifestData = [ordered]@{
        sourceSha = $sourceSha; sourceTree = $sourceTree; sourceQaRun = 50568527583; sourceQaJob = 156034798045
        packagingSha = $env:GITHUB_SHA; packageRun = $env:GITHUB_RUN_ID
        asset = $basename; target = $target; machine = '0x8664'; imports = $imports
        bytes = (Get-Item -LiteralPath $exe).Length; sha256 = $hash
        build = 'debug test only'; execute = '--verify-no-network'; noNetworkPassed = $true
        actualBareExePopupPassed = $true; exactCmdReadOnlyPassed = $true; actualNlmAssociationPassed = $true; sourceProfilePolicyTestsPassed = $true
        physicalDiscoveryVerified = $false; pairingEnabled = $false
    }
    $manifestData | ConvertTo-Json -Depth 5 | Set-Content -Encoding UTF8 (Join-Path $payload 'receipt.json')
    $zip = Join-Path $work 'monolink-windows-wifi-profiles.zip'
    Compress-Archive -Path (Join-Path $payload '*') -DestinationPath $zip
    $sealed = Join-Path $out $asset
    & $openssl cms -encrypt -binary -aes-256-gcm -in $zip -outform DER -out $sealed $recipient
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $sealed -PathType Leaf)) { throw 'Sealing failed.' }
    # No plaintext or archive assets under the only uploaded directory.
    [ordered]@{
        cipher = 'CMS AES-256-GCM DER'; ciphertext = $asset; recipientSha256 = $recipientHash
        sha256 = (Get-FileHash -LiteralPath $sealed -Algorithm SHA256).Hash.ToLowerInvariant()
        bytes = (Get-Item -LiteralPath $sealed).Length; sourceSha = $sourceSha; sourceTree = $sourceTree
        packagingSha = $env:GITHUB_SHA; runId = $env:GITHUB_RUN_ID; runAttempt = $env:GITHUB_RUN_ATTEMPT
    } | ConvertTo-Json | Set-Content -Encoding UTF8 (Join-Path $out 'sealed-wifi-profiles-receipt.json')
    $sealedOk = $true
} finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -Recurse -Force -LiteralPath $work }
    if (!$sealedOk -and (Test-Path -LiteralPath $out)) { Remove-Item -Recurse -Force -LiteralPath $out }
}
