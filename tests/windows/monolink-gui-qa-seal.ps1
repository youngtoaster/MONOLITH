$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_REPOSITORY -cne 'youngtoaster/MONOLITH' -or $env:GITHUB_REF -cne 'refs/heads/qa/monolink-windows-gui-sealed') { throw 'Private Windows GUI QA workflow only.' }
$product = '78716589d3f0d03154dd837ec0ebc06e5176def8'
$productTree = '71152176ec9fd68336f27b76fc76c22744b64ed6'
git merge-base --is-ancestor $product HEAD
if ((git rev-parse "${product}^{tree}") -cne $productTree) { throw 'Unexpected verified product source.' }
git diff --exit-code $product -- src/components/MonoLinkInAppListingQa.tsx src-tauri/src/monolink_listing_qa.rs crates/monolith-lan-transport src-tauri/Cargo.lock package-lock.json
$recipient = Join-Path $env:GITHUB_WORKSPACE '.github/monolink-windows-gui-qa-recipient.pem'
$openssl = Join-Path $env:ProgramFiles 'OpenSSL/bin/openssl.exe'
if (!(Test-Path $openssl)) { $openssl = 'openssl' }
$out = Join-Path $env:RUNNER_TEMP 'monolink-windows-gui-qa'
$stage = Join-Path $env:RUNNER_TEMP 'monolink-windows-gui-qa-payload'
New-Item -ItemType Directory $out,$stage | Out-Null
$der = Join-Path $out 'recipient.der'
& $openssl x509 -in $recipient -outform DER -out $der
if ((Get-FileHash -Algorithm SHA256 $der).Hash.ToLowerInvariant() -cne '728c022b736b5b01862786797a2dc5bff97552f263391ba437775e3650fcfa5f') { throw 'Private recipient mismatch.' }
Remove-Item $der

# Build a distinct GUI identity: no DAW main, projects, audio, or update commands.
Copy-Item tests/windows/monolink-gui-qa-main.rs src-tauri/src/main.rs -Force
Copy-Item tests/windows/monolink-gui-qa-config.json src-tauri/tauri.conf.json -Force
Copy-Item tests/windows/monolink-gui-qa.html index.html -Force
Copy-Item tests/windows/monolink-gui-qa.tsx src/monolink-gui-qa.tsx
Copy-Item tests/windows/monolink-gui-qa.css src/monolink-gui-qa.css
Copy-Item tests/windows/monolink-gui-qa-vite.ts monolink-gui-qa-vite.ts
npm ci
npx --no-install vite build --config monolink-gui-qa-vite.ts
npx --no-install tauri build --debug --no-bundle --features monolink-windows-in-app-qa
git diff --exit-code -- src-tauri/Cargo.lock package-lock.json
$exe = Join-Path $stage 'MONOLINK-Nearby-GUI-QA.exe'
Copy-Item src-tauri/target/debug/monolith-daw.exe $exe
$buf = [IO.File]::ReadAllBytes($exe)
$pe = [BitConverter]::ToInt32($buf, 60)
if ([BitConverter]::ToUInt16($buf, $pe + 4) -ne 0x8664 -or [BitConverter]::ToUInt16($buf, $pe + 24 + 68) -ne 2) { throw 'Expected x64 Windows GUI PE with no console.' }
$buf = $null

# Observe the exact distributable entry point without starting a discovery lease on hosted CI.
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$proc = Start-Process -FilePath $exe -PassThru -WorkingDirectory $stage
try {
  $end = [DateTime]::UtcNow.AddSeconds(50)
  $verified = $false
  while ([DateTime]::UtcNow -lt $end) {
    Start-Sleep -Milliseconds 500
    $proc.Refresh()
    if ($proc.HasExited) { throw 'GUI exited before it showed native controls.' }
    if ($proc.MainWindowHandle -eq 0 -or $proc.MainWindowTitle -ne 'MONOLINK Nearby QA') { continue }
    $root = [Windows.Automation.AutomationElement]::FromHandle($proc.MainWindowHandle)
    $scope = [Windows.Automation.TreeScope]::Descendants
    $name = [Windows.Automation.AutomationElement]::NameProperty
    $start = $root.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($name,'Start discovery test'))
    $stop = $root.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($name,'Stop discovery'))
    $off = $root.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($name,'Discovery is off.'))
    if ($start -and $stop -and $off -and $start.Current.IsEnabled -and !$stop.Current.IsEnabled) { $verified = $true; break }
  }
  if (!$verified) { throw 'Did not observe active Start, disabled Stop, and Discovery is off in actual WebView2 UI.' }
  Start-Sleep -Seconds 2
  $proc.Refresh()
  if ($proc.HasExited -or !$proc.CloseMainWindow() -or !$proc.WaitForExit(10000) -or $proc.ExitCode -ne 0) { throw 'Windows GUI did not stay open and exit cleanly on title-bar Close.' }
  Write-Output 'PASS exact Windows GUI: launch without console, native capability-backed Start, discovery off and Stop disabled until explicitly started, and title-bar Close exits normally. No discovery started on hosted CI.'
} finally {
  $proc.Refresh()
  if (!$proc.HasExited) { Stop-Process -Id $proc.Id -Force }
}
@'
MONOLINK Nearby QA (Windows x64)
This is a private discovery test, not the DAW or a public update.
Extract the ZIP, then open MONOLINK-Nearby-GUI-QA.exe normally. No terminal or installation.
On Android open the separate MONOLINK Nearby QA app and tap Connect.
On Windows click Start discovery test. Leave the Windows tester in front; the test stops when closed, when it loses focus, or after 25 seconds.
Check whether a generic MONOLITH Studio label appears in Android. Windows confirmation alone does not mean the phone saw it.
Tap Stop discovery in Windows and check whether the row disappears. Do not try to pair; no guest link or project data is active.
Use trusted local Wi-Fi. Leave Windows network profiles, firewall, router, and protections unchanged. Cancel any firewall prompts.
'@ | Set-Content (Join-Path $stage 'START HERE.txt') -Encoding utf8
$zip = Join-Path $env:RUNNER_TEMP 'monolink-windows-gui-testing.zip'
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
$sealed = Join-Path $out 'tester.zip.cms'
& $openssl cms -encrypt -binary -aes-256-gcm -recip $recipient -keyopt rsa_padding_mode:oaep -keyopt rsa_oaep_md:sha256 -in $zip -outform DER -out $sealed
@{
  source_commit=$product; source_tree=$productTree; package_commit=$env:GITHUB_SHA; run_id=$env:GITHUB_RUN_ID;
  recipient_der_sha256='728c022b736b5b01862786797a2dc5bff97552f263391ba437775e3650fcfa5f'; zip_sha256=(Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant();
  exe_sha256=(Get-FileHash $exe -Algorithm SHA256).Hash.ToLowerInvariant();
  cms_sha256=(Get-FileHash $sealed -Algorithm SHA256).Hash.ToLowerInvariant();
  gui_launch_verified=$true; discovery_started=$false; pairing_supported=$false
} | ConvertTo-Json | Set-Content (Join-Path $out 'receipt.json') -Encoding utf8
Remove-Item $stage,$zip -Recurse -Force
