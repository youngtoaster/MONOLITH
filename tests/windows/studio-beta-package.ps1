$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_REF -ne 'refs/heads/qa/studio-sessions' -or
    $env:MONOLITH_STUDIO_BETA_ORIGIN -ne 'https://studio.example.invalid') {
  throw 'Run this disposable HKCU test only on the isolated Studio QA workflow and synthetic origin.'
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

$installers = @(Get-ChildItem src-tauri/target/studio-beta/release/bundle/nsis/ -Filter '*.exe' -File)
if ($installers.Count -ne 1) { throw 'Expected one exact beta installer.' }
$installer = $installers[0].FullName
$dest = Join-Path $env:RUNNER_TEMP ('Monolith Studio Beta QA ' + [Guid]::NewGuid().ToString('N'))
$env:APPDATA = Join-Path $dest 'appdata'
New-Item -ItemType Directory -Path $env:APPDATA | Out-Null
$key = 'Registry::HKEY_CURRENT_USER\Software\Classes\monolith-studio'
$commandKey = Join-Path $key 'shell\open\command'
$foreign = '"C:\Not a real Studio executable.exe" "%1"'
$exe = $null
$app = $null

function Current-Handler {
  if (Test-Path -LiteralPath $commandKey) {
    return (Get-Item -LiteralPath $commandKey).GetValue('')
  }
}

function Install-Beta {
  $p = Start-Process -FilePath $installer -ArgumentList "/S /D=$dest" -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw "Installer exit code: $($p.ExitCode)" }
}

function Uninstall-Beta {
  $uninstaller = Join-Path $dest 'uninstall.exe'
  if (!(Test-Path -LiteralPath $uninstaller)) { throw 'Expected beta uninstaller at exact destination.' }
  # NSIS uninstaller ordinarily forks a temporary copy; _?= keeps invocation in
  # its original process so -Wait can verify registry changes deterministically.
  $p = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$dest" -PassThru -Wait
  if ($p.ExitCode -ne 0) { throw "Uninstaller exit code: $($p.ExitCode)" }
  Remove-Item -LiteralPath $uninstaller -Force -ErrorAction SilentlyContinue
}

function Named-Control($Root, [string]$Name) {
  $condition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
  foreach ($entry in $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
    if ($entry.Current.IsEnabled -and !$entry.Current.IsOffscreen) { return $entry }
  }
}

function Dismiss-KnownDialog($Root) {
  foreach ($dialog in @(
    @{Name='MONOLITH Workspace Setup'; Action='Skip Setup'},
    @{Name='MONOLITH Projects & Templates'; Action='Close modal'}
  )) {
    $container = Named-Control $Root $dialog.Name
    if (!$container) { continue }
    $button = Named-Control $container $dialog.Action
    if ($button) {
      $invoke = $null
      if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
        $invoke.Invoke()
      }
    }
    return
  }
}

if (Test-Path -LiteralPath $key) { throw 'The runner already has a registered Studio handler; refusing to touch it.' }
try {
  Install-Beta
  $exeFiles = @(Get-ChildItem -LiteralPath $dest -Filter '*.exe' -File | Where-Object { $_.Name -ne 'uninstall.exe' })
  if ($exeFiles.Count -ne 1) { throw 'Expected one installed beta executable.' }
  $exe = $exeFiles[0].FullName
  # Tauri temporarily patches the EXE's bundle marker for NSIS and restores
  # the raw Cargo artifact afterward. Compare against the packaged bytes.
  $sevenZip = Join-Path $env:ProgramFiles '7-Zip\7z.exe'
  if (!(Test-Path -LiteralPath $sevenZip)) { throw '7-Zip is required to verify the packaged PE.' }
  $extract = Join-Path $env:RUNNER_TEMP ('Studio payload QA ' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $extract | Out-Null
  try {
    $leaf = [IO.Path]::GetFileName($exe)
    & $sevenZip e -y -bso0 -bsp0 "-o$extract" $installer "-ir!$leaf"
    if ($LASTEXITCODE -ne 0) { throw "Could not extract the NSIS test payload (exit $LASTEXITCODE)." }
    $payload = Join-Path $extract $leaf
    if (!(Test-Path -LiteralPath $payload) -or (Get-FileHash $exe).Hash -ne (Get-FileHash $payload).Hash) {
      throw 'Installed beta executable differs from the exact bundled payload.'
    }
    Write-Host 'PASS installed beta executable matches the extracted NSIS payload.'
  } finally {
    Remove-Item -LiteralPath $extract -Recurse -Force
  }
  $owned = '"' + $exe + '" "%1"'
  if ((Current-Handler) -cne $owned -or (Get-Item -LiteralPath $key).GetValue('URL Protocol') -cne '') {
    throw 'The beta handler does not point at the exact installed executable and quoted URI argument.'
  }
  Write-Host 'PASS installed beta handler: exact executable, quoted URI, current user.'
  $code = 'MONO-00112233445566778899AABB'
  $origin = $env:MONOLITH_STUDIO_BETA_ORIGIN
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.UseShellExecute = $true
  $start.Verb = 'open'
  $start.FileName = 'monolith-studio://join#origin=' + [Uri]::EscapeDataString($origin) + '&session=' + $code
  [void][Diagnostics.Process]::Start($start)

  $clock = [Diagnostics.Stopwatch]::StartNew()
  $confirmed = $false
  while ($clock.Elapsed.TotalSeconds -lt 35) {
    $app = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -ceq $exe -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (!$app) { Start-Sleep -Milliseconds 250; continue }
    try {
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
      $field = Named-Control $root 'Invite link or code'
      if ($field) {
        $value = $null
        if ($field.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value) -and
            $value.Current.Value -ceq "$origin/studio-join.html#session=$code" -and
            (Named-Control $root 'Join session')) {
          $confirmed = $true
          break
        }
      }
      Dismiss-KnownDialog $root
    } catch [System.Windows.Automation.ElementNotAvailableException] {
      # The UIA tree can be replaced during the splash transition.
    }
    Start-Sleep -Milliseconds 250
  }
  if (!$confirmed) { throw 'Shell opening the URI did not expose the prefilled, unsubmitted Join confirmation.' }
  Write-Host 'PASS installed beta ShellExecute reached prefilled Join confirmation; no internet connection attempted by the test.'
  Stop-Process -Id $app.Id
  $app = $null
  Uninstall-Beta
  if (Test-Path -LiteralPath $key) { throw 'Uninstall left the beta-owned association behind.' }

  $created = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Classes\monolith-studio\shell\open\command')
  try { $created.SetValue('', $foreign) } finally { $created.Dispose() }
  Install-Beta
  if ((Current-Handler) -cne $foreign) { throw 'Beta install replaced an association it did not own.' }
  Uninstall-Beta
  if ((Current-Handler) -cne $foreign) { throw 'Beta uninstall removed an association it did not own.' }
  Write-Host 'PASS installed beta unregisters only its own handler and preserves an existing foreign handler.'
} finally {
  if ($app -and !$app.HasExited) { Stop-Process -Id $app.Id -ErrorAction SilentlyContinue }
  $remaining = Current-Handler
  if ($remaining -ceq $foreign -or ($exe -and $remaining -ceq ('"' + $exe + '" "%1"'))) {
    Remove-Item -LiteralPath $key -Recurse -Force
  }
}
