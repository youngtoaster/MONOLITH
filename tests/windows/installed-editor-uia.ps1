param(
  [Parameter(Mandatory=$true)][string]$InstalledExe,
  [Parameter(Mandatory=$true)][string]$Logs
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'This automation uses real desktop controls; run only in a disposable Windows Actions runner.'
}
New-Item -ItemType Directory -Path $Logs -Force | Out-Null
$Log = Join-Path $Logs 'installed-uia.log'
$Timeline = [Diagnostics.Stopwatch]::StartNew()
function Trace([string]$Line) {
  $Line = ('{0,6}ms {1}' -f $Timeline.ElapsedMilliseconds, $Line)
  Write-Host $Line
  try { Add-Content -LiteralPath $Log -Value $Line -Encoding UTF8 -ErrorAction Stop } catch {
    Write-Warning 'Could not persist native diagnostics; see the step log.'
  }
}

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class MonolithWindowProbe {
  private delegate bool Callback(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Callback cb, IntPtr state);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  public static Dictionary<IntPtr, string> Windows(uint owner, bool includeHidden) {
    var windows = new Dictionary<IntPtr, string>();
    EnumWindows((h, _) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid == owner && (includeHidden || IsWindowVisible(h))) {
        var title = new StringBuilder(512);
        if (GetWindowText(h, title, title.Capacity) > 0) windows.Add(h, title.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return windows;
  }
  public static bool CloseOwned(IntPtr hwnd, uint owner) {
    uint actual;
    return GetWindowThreadProcessId(hwnd, out actual) != 0 && owner == actual &&
      PostMessage(hwnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }
}
'@

$profile = Join-Path ([IO.Path]::GetTempPath()) ('monolith-installed-uia-' + [Guid]::NewGuid().ToString('N'))
$exe = (Resolve-Path -LiteralPath $InstalledExe).Path
$app = $null
$main = [IntPtr]::Zero
$failed = $null
$child = [IntPtr]::Zero
$second = [IntPtr]::Zero
$editorTitle = 'MONOLITH ' + [char]0x00b7 + ' Editors'
function Windows { return ,([MonolithWindowProbe]::Windows([uint32]$app.Id, $false)) }
$script:lastTopology = ''
function Trace-Topology {
  $windows = [MonolithWindowProbe]::Windows([uint32]$app.Id, $true)
  $snapshot = (@($windows.GetEnumerator() | Sort-Object { $_.Key.ToInt64() } | ForEach-Object {
    "$($_.Key):$($_.Value):visible=$([MonolithWindowProbe]::IsWindowVisible($_.Key))"
  }) -join ' | ') + "; foreground=$([MonolithWindowProbe]::GetForegroundWindow())"
  if ($script:lastTopology -ne $snapshot) {
    Trace "Owned titled HWND transition: $snapshot"
    $script:lastTopology = $snapshot
  }
}
function Wait-For([scriptblock]$Condition, [int]$Seconds, [string]$Reason) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  do {
    if ($app.HasExited) { throw "Installed app exited ($($app.ExitCode)): $Reason" }
    $value = & $Condition
    if ($value) { return $value }
    Start-Sleep -Milliseconds 125
  } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
  throw "$Reason. HWNDs: $((Windows).Values -join ', ')"
}
function Find-Named($Root, [string]$Name) {
  $condition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
  foreach ($item in $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)) {
    if ($item.Current.IsEnabled -and !$item.Current.IsOffscreen) { return $item }
  }
}
function Find-Control([IntPtr]$Window, [string]$Name) {
  try { Find-Named ([System.Windows.Automation.AutomationElement]::FromHandle($Window)) $Name }
  catch [System.Windows.Automation.ElementNotAvailableException] {}
}
function Dismiss-BlockingDialog {
  foreach ($dialog in @(
    @{Name='MONOLITH Software Update'; Action='Later'},
    @{Name='MONOLITH Workspace Setup'; Action='Skip Setup'},
    @{Name='MONOLITH Projects & Templates'; Action='Close modal'}
  )) {
    try {
      $root = Find-Control $main $dialog.Name
      if (!$root) { continue }
      $button = Find-Named $root $dialog.Action
      if (!$button) {
        # A background dialog may still be in the tree; never click past it.
        return $true
      }
      Trace "Dismissing $($dialog.Name) with exact scoped action $($dialog.Action)."
      Activate $main $button
      return $true
    } catch [System.Windows.Automation.ElementNotAvailableException] { return $true }
  }
  return $false
}
function Trace-EditorFailure {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($main)
    $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($item in $elements) {
      $name = $item.Current.Name
      if ($name -like 'The editor window could not open.*' -and $script:LastEditorFailure -ne $name) {
        Trace "Renderer fallback: $name"
        $script:LastEditorFailure = $name
      }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {}
}
$script:LastEditorFailure = ''
function Show-ControlNames([IntPtr]$Window, [string]$Label) {
  Trace "$Label diagnostics: HWND=$Window exists=$([MonolithWindowProbe]::IsWindow($Window)) foreground=$([MonolithWindowProbe]::GetForegroundWindow())"
  if (![MonolithWindowProbe]::IsWindow($Window)) { return }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($Window)
    $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $names = for ($i = 0; $i -lt [Math]::Min($elements.Count, 80); $i++) {
      if ($elements[$i].Current.Name) { $elements[$i].Current.ControlType.ProgrammaticName + ':' + $elements[$i].Current.Name }
    }
    Trace "$Label UIA descendants ($($elements.Count)): $($names -join ' | ')"
  } catch { Trace 'UIA diagnostic tree is inaccessible.' }
}
function Activate([IntPtr]$Window, $Element, [switch]$Keyboard) {
  if (!$Keyboard) {
    $pattern = $null
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
      $pattern.Invoke()
      return
    }
    if ($Element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
      $pattern.Select()
      return
    }
  }
  [void][MonolithWindowProbe]::SetForegroundWindow($Window)
  $Element.SetFocus()
  if ([MonolithWindowProbe]::GetForegroundWindow() -ne $Window -or !$Element.Current.HasKeyboardFocus) {
    throw 'Installed WebView2 did not allow scoped keyboard activation on this runner desktop.'
  }
  [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
}
function Verify-TabSelection([IntPtr]$Window, [string]$Label) {
  $tab = Wait-For { Find-Control $Window $Label } 4 "Missing editor control in actual native child: $Label"
  $pattern = $null
  if (!$tab.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
    Trace "Tab visible ($Label); WebView2 did not provide UIA SelectionItem, so selection is not verified."
    return
  }
  if (!$pattern.Current.IsSelected) { $pattern.Select() }
  $null = Wait-For {
    $currentTab = Find-Control $Window $Label
    $selection = $null
    if ($currentTab -and $currentTab.TryGetCurrentPattern(
      [System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selection)) {
      $selection.Current.IsSelected
    }
  } 4 "UI Automation did not report the child tab selected: $Label"
  Trace "Installed child tab selected via UI Automation: $Label"
}
function Editor-Window {
  Trace-Topology
  foreach ($entry in (Windows).GetEnumerator()) {
    if ($entry.Value -eq $editorTitle -and $entry.Key -ne $main) { return $entry.Key }
  }
}
function Open-Editor {
  $button = Wait-For { if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Pop out editors' } } 12 'RUNTIME NOT VERIFIED: WebView2 did not expose Pop out editors to UI Automation'
  Trace 'Requesting editor via UIA'
  Activate $main $button
  try { return (Wait-For { Trace-EditorFailure; Editor-Window } 8 'No adopted, visible HWND after UIA Invoke') } catch {
    # Some providers' Invoke does not grant popup activation. Try a real,
    # focused Enter only when this app's HWND and control own foreground.
    $existing = Editor-Window
    if ($existing) { return $existing }
    $button = Find-Control $main 'Pop out editors'
    if (!$button) { throw 'RUNTIME NOT VERIFIED: editor activation failed and its button disappeared.' }
    Activate $main $button -Keyboard
    return (Wait-For { Trace-EditorFailure; Editor-Window } 8 'Installed app did not create a distinct native editor HWND')
  }
}
try {
  $settings = New-Object Diagnostics.ProcessStartInfo($exe)
  $settings.WorkingDirectory = Split-Path -Parent $exe
  $settings.UseShellExecute = $false
  $settings.RedirectStandardOutput = $true
  $settings.RedirectStandardError = $true
  foreach ($pair in @{APPDATA='roaming'; LOCALAPPDATA='local'; WEBVIEW2_USER_DATA_FOLDER='webview'}.GetEnumerator()) {
    $path = Join-Path $profile $pair.Value
    New-Item -ItemType Directory -Path $path -Force | Out-Null
    $settings.EnvironmentVariables[$pair.Key] = $path
  }
  foreach ($debugFlag in @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER')) {
    $settings.EnvironmentVariables.Remove($debugFlag)
  }
  # This profile is disposable. Use the production preference, not a fake
  # updater endpoint or a change to global Windows/app settings.
  $appSettings = Join-Path $profile 'roaming/com.monolith.daw'
  New-Item -ItemType Directory -Path $appSettings -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $appSettings 'app_settings.json') -Encoding Ascii -Value '{"auto_check_updates":false}'
  $app = [Diagnostics.Process]::Start($settings)
  $nativeOutput = $app.StandardOutput.ReadToEndAsync()
  $nativeError = $app.StandardError.ReadToEndAsync()
  Trace "Native process started; test session=$($app.SessionId), interactive=$([Environment]::UserInteractive), no CDP."
  $main = Wait-For {
    foreach ($entry in (Windows).GetEnumerator()) {
      if ($entry.Value -eq 'Monolith DAW') { return $entry.Key }
    }
  } 25 'RUNTIME NOT VERIFIED: no visible Monolith DAW HWND'
  Trace "Main native HWND=$main"
  $null = Wait-For {
    if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Pop out editors' }
  } 24 'RUNTIME NOT VERIFIED: setup/update dialogs did not clear or workspace controls were unavailable'
  $child = Open-Editor
  Trace "Distinct editor HWND=$child, same Monolith process"
  Show-ControlNames $child 'First child immediately after HWND creation'
  $null = Wait-For { Trace-Topology; Trace-EditorFailure; if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Focus editor window' } } 8 'Distinct native HWND exists, but the main renderer never reported successful editor adoption'
  Trace 'Main UIA reports renderer adoption (Focus editor window).'
  if (Find-Control $main 'Pop out editors') { throw 'Original dock still exposes Pop out editors while detached.' }
  $dock = Wait-For { Find-Control $child 'Dock editors' } 12 'Separate editor exists, but its WebView2 does not expose Dock editors'
  foreach ($label in @('Mixer', 'Waveform', 'Piano roll', 'Lyrics', 'Master Rack')) {
    Verify-TabSelection $child $label
  }
  Activate $child $dock
  $null = Wait-For { ![MonolithWindowProbe]::IsWindow($child) } 8 'Re-docking did not destroy the captured native editor HWND'
  $null = Wait-For { Find-Control $main 'Pop out editors' } 8 'The editor did not return to the main dock'
  $second = Open-Editor
  Trace "Repeat editor HWND=$second; requesting WM_CLOSE on verified owned child only."
  if (![MonolithWindowProbe]::CloseOwned($second, [uint32]$app.Id)) { throw 'Could not close the verified editor HWND' }
  $null = Wait-For { ![MonolithWindowProbe]::IsWindow($second) } 8 'Native title-bar close did not destroy the captured editor HWND'
  $null = Wait-For { Find-Control $main 'Pop out editors' } 8 'Native child close did not re-dock'
  Trace 'PASS installed native WebView2 separate editor HWND, visible editor tabs, Re-dock and repeat native close.'
} catch {
  $failed = $_
  Trace "FAIL: $($_.Exception.Message)"
  if ($app -and !$app.HasExited) {
    if ($main) { Show-ControlNames $main 'Main on failure' }
    if ($child) { Show-ControlNames $child 'First child on failure' }
    if ($second) { Show-ControlNames $second 'Second child on failure' }
  }
} finally {
  try {
    if ($app -and !$app.HasExited) {
      & taskkill.exe /PID $app.Id /T /F 2>&1 | Out-Null
      if (!$app.WaitForExit(8000)) { throw 'Owned app did not exit after cleanup request.' }
    }
  } catch { Trace "Cleanup advisory (test outcome preserved): $($_.Exception.Message)" }
  try {
    foreach ($capture in @(@{Name='stdout'; Task=$nativeOutput}, @{Name='stderr'; Task=$nativeError})) {
      if ($capture.Task -and $capture.Task.Wait(1000) -and $capture.Task.Result) {
        Set-Content -LiteralPath (Join-Path $Logs "installed-native-$($capture.Name).log") -Value $capture.Task.Result -Encoding UTF8
      } else {
        Trace "No installed native $($capture.Name) available (a Windows GUI executable may have no console output)."
      }
    }
  } catch { Trace "Native output capture advisory: $($_.Exception.Message)" }
  for ($retry = 0; $retry -lt 5 -and (Test-Path -LiteralPath $profile); $retry++) {
    try { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 400 }
  }
  if (Test-Path -LiteralPath $profile) { Trace 'Cleanup advisory: disposable profile still temporarily locked; runner will discard it.' }
}
if ($failed) { throw $failed }
