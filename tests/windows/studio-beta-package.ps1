$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:GITHUB_REF -notin @('refs/heads/qa/studio-sessions', 'refs/heads/qa/studio-discord-presence') -or
    $env:MONOLITH_STUDIO_BETA_ORIGIN -ne 'https://studio.example.invalid') {
  throw 'Run this disposable HKCU test only on the isolated Studio QA workflow and synthetic origin.'
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class StudioBetaUiaWindows {
  private delegate bool Callback(IntPtr hwnd, IntPtr unused);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr unused);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint owner);

  public static IntPtr[] VisibleWindows(uint expectedOwner) {
    var windows = new List<IntPtr>();
    EnumWindows((hwnd, unused) => {
      uint owner;
      if (IsWindowVisible(hwnd) && GetWindowThreadProcessId(hwnd, out owner) != 0 && owner == expectedOwner) {
        windows.Add(hwnd);
      }
      return true;
    }, IntPtr.Zero);
    return windows.ToArray();
  }
}
'@

$installers = @(Get-ChildItem src-tauri/target/studio-beta/release/bundle/nsis/ -Filter '*.exe' -File)
if ($installers.Count -ne 1) { throw 'Expected one exact beta installer.' }
$installer = $installers[0].FullName
$dest = Join-Path $env:RUNNER_TEMP ('Monolith Studio Beta QA ' + [Guid]::NewGuid().ToString('N'))
$env:APPDATA = Join-Path $dest 'appdata'
# QA observes the real WebView2 UIA tree, without enabling a debugger or changing the binary.
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--force-renderer-accessibility'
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

function Find-ExactApp {
  # Path case is not significant on the Windows runner. Do not inspect or
  # stop processes merely because their image name matches ours.
  $name = [IO.Path]::GetFileNameWithoutExtension($exe)
  Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe }
}

function Record-SyntheticArgv([int]$processId, [string]$expectedUri) {
  try {
    $command = (Get-CimInstance Win32_Process -Filter "ProcessId=$processId" -ErrorAction Stop).CommandLine
    $normalized = $expectedUri.Replace('monolith-studio://join#', 'monolith-studio://join/#')
    $decoded = [Uri]::UnescapeDataString($expectedUri)
    Write-Host "Launch argv probe: commandLine=$([bool]$command) original=$($command -and $command.Contains($expectedUri)) slashVariant=$($command -and $command.Contains($normalized)) decodedVariant=$($command -and $command.Contains($decoded)) scheme=$($command -and $command.Contains('monolith-studio://')) fragment=$($command -and $command.Contains('#origin='))"
  } catch { Write-Host 'Launch argv probe: Windows did not return the process command line.' }
}

function Dismiss-KnownDialog($Root) {
  # The invitation-specific action only surfaces for a validated startup URI.
  $review = Named-Control $Root 'Review Studio Invite'
  if ($review) {
    $invoke = $null
    if ($review.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
      $invoke.Invoke()
      return 'Review Studio Invite'
    }
  }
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
        return $dialog.Action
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
  $shell = [Diagnostics.Process]::Start($start)
  Write-Host "ShellExecute accepted synthetic handoff: processHandle=$([bool]$shell)"
  Start-Sleep -Milliseconds 150

  $clock = [Diagnostics.Stopwatch]::StartNew()
  $confirmed = $false
  $seenPids = [Collections.Generic.HashSet[int]]::new()
  $lastSummary = ''
  while ($clock.Elapsed.TotalSeconds -lt 60) {
    $all = @(Find-ExactApp)
    $windowsSeen = 0
    $docSeen = $false
    $prefillField = $false
    $prefillPattern = $false
    $prefillExact = $false
    $joinButton = $false
    $dialogAction = ''
    foreach ($candidate in $all) {
      if ($seenPids.Add($candidate.Id)) { Record-SyntheticArgv $candidate.Id $start.FileName }
      foreach ($hwnd in [StudioBetaUiaWindows]::VisibleWindows($candidate.Id)) {
        $windowsSeen += 1
        try {
          $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
          $docCondition = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::Document)
          $docSeen = $docSeen -or $null -ne $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $docCondition)
          $field = Named-Control $root 'Invite link or code'
          $btn = Named-Control $root 'Join session'
          $joinButton = $joinButton -or $null -ne $btn
          if ($field -and $btn) {
            $prefillField = $true
            # WebView2 can expose the visible label and the HTML input with
            # the same name. The label does not implement ValuePattern.
            $editCondition = [System.Windows.Automation.PropertyCondition]::new(
              [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
              [System.Windows.Automation.ControlType]::Edit)
            foreach ($edit in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCondition)) {
              if (!$edit.Current.IsEnabled -or $edit.Current.IsOffscreen) { continue }
              $value = $null
              $text = $null
              $prefill = $null
              if ($edit.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
                $prefill = $value.Current.Value
              } elseif ($edit.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$text)) {
                $prefill = $text.DocumentRange.GetText(2049).TrimEnd([char[]]"`r`n")
              }
              if ($null -ne $prefill) { $prefillPattern = $true }
              if ($prefill -ceq "$origin/studio-join.html#session=$code") {
                $prefillExact = $true
                $confirmed = $true
                $app = $candidate
                break
              }
            }
            if ($confirmed) { break }
          }
          $dialogAction = Dismiss-KnownDialog $root
        } catch [System.Windows.Automation.ElementNotAvailableException] {
          # The UIA provider can change during splash and setup transitions.
        } catch [System.ArgumentException] {
          # A transient HWND can close between EnumWindows and UIA access.
        }
      }
      if ($confirmed) { break }
    }
    $summary = "exactProcesses=$($all.Count) visibleWindows=$windowsSeen document=$docSeen inviteControl=$prefillField valuePattern=$prefillPattern exactPrefill=$prefillExact joinButton=$joinButton setupAction=$dialogAction"
    if ($summary -ne $lastSummary) { Write-Host "Installed beta UIA: $summary"; $lastSummary = $summary }
    if ($confirmed) { break }
    Start-Sleep -Milliseconds 250
  }
  if (!$confirmed) {
    if ($shell) {
      try { if ($shell.HasExited) { Write-Host "ShellExecute returned process exited: $($shell.ExitCode)" } } catch {}
    }
    throw 'Shell opening the URI did not expose the prefilled, unsubmitted Join confirmation.'
  }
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
  if ($exe) {
    @(Find-ExactApp) | Stop-Process -ErrorAction SilentlyContinue
  }
  $remaining = Current-Handler
  if ($remaining -ceq $foreign -or ($exe -and $remaining -ceq ('"' + $exe + '" "%1"'))) {
    Remove-Item -LiteralPath $key -Recurse -Force
  }
}
