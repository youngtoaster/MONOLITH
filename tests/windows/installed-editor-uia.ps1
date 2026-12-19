param(
  [Parameter(Mandatory=$true)][string]$InstalledExe,
  [switch]$AssertMonoLinkUnavailable,
  [switch]$AssertMonoLinkAvailable,
  [string]$MainTitle = 'Monolith DAW'
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'This automation uses real desktop controls; run only in a disposable Windows Actions runner.'
}
function Trace([string]$Line) { Write-Host $Line }

Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class MonolithWindowProbe {
  [StructLayout(LayoutKind.Sequential)] private struct Point { public int x; public int y; }
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static bool ClickWithinOwnedRoot(IntPtr root, uint owner, int x, int y) {
    uint ownerCheck;
    if (GetWindowThreadProcessId(root, out ownerCheck) == 0 || ownerCheck != owner || !IsWindowVisible(root)) return false;
    var point = new Point { x = x, y = y };
    if (GetAncestor(WindowFromPoint(point), 2) != root || !SetCursorPos(x, y) ||
        GetAncestor(WindowFromPoint(point), 2) != root) return false;
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    return true;
  }
  private delegate bool Callback(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Callback cb, IntPtr state);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  public static Dictionary<IntPtr, string> Windows(uint owner) {
    var windows = new Dictionary<IntPtr, string>();
    EnumWindows((h, _) => {
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (pid == owner && IsWindowVisible(h)) {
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
function Windows { return ,([MonolithWindowProbe]::Windows([uint32]$app.Id)) }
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
# WebView2 exposes the HTML File menu trigger as a menu button in some
# runtime versions. Its text element need not offer Invoke/keyboard focus.
# Click only a point verified by Windows to be inside the exact app HWND.
function Activate-LanQaControl([IntPtr]$Root, $Element) {
  if (!$Element) { throw 'The expected native QA control was unavailable.' }
  $bounds = $Element.Current.BoundingRectangle
  if ($bounds.IsEmpty -or $bounds.Width -lt 1 -or $bounds.Height -lt 1) {
    throw 'Native QA control had no clickable screen bounds.'
  }
  $x = [int][Math]::Round($bounds.Left + $bounds.Width / 2)
  $y = [int][Math]::Round($bounds.Top + $bounds.Height / 2)
  [void][MonolithWindowProbe]::SetForegroundWindow($Root)
  Trace "Native QA hit-test: HWND=$Root, type=$($Element.Current.ControlType.ProgrammaticName), center=($x,$y)."
  if (![MonolithWindowProbe]::ClickWithinOwnedRoot($Root, [uint32]$app.Id, $x, $y)) {
    throw 'Native QA pointer target was not inside the owned visible Windows app.'
  }
}
function Verify-TabSelection([IntPtr]$Window, [string]$Label) {
  $tab = Wait-For { Find-Control $Window $Label } 4 "Missing editor control in actual native child: $Label"
  $pattern = $null
  if (!$tab.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
    throw "Installed child did not expose UI Automation selection for tab: $Label"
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
  foreach ($entry in (Windows).GetEnumerator()) {
    if ($entry.Value -eq $editorTitle -and $entry.Key -ne $main) { return $entry.Key }
  }
}
function Open-Editor {
  $button = Wait-For { if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Pop out editors' } } 12 'RUNTIME NOT VERIFIED: WebView2 did not expose Pop out editors to UI Automation'
  Trace 'Requesting editor via UIA'
  Activate $main $button
  try { return (Wait-For { Editor-Window } 8 'No adopted, visible HWND after UIA Invoke') } catch {
    # Some providers' Invoke does not grant popup activation. Try a real,
    # focused Enter only when this app's HWND and control own foreground.
    $existing = Editor-Window
    if ($existing) { return $existing }
    $button = Find-Control $main 'Pop out editors'
    if (!$button) { throw 'RUNTIME NOT VERIFIED: editor activation failed and its button disappeared.' }
    Activate $main $button -Keyboard
    return (Wait-For { Editor-Window } 8 'Installed app did not create a distinct native editor HWND')
  }
}
try {
  $settings = New-Object Diagnostics.ProcessStartInfo($exe)
  $settings.WorkingDirectory = Split-Path -Parent $exe
  $settings.UseShellExecute = $false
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
  $identifier = if ($AssertMonoLinkAvailable) { 'com.monolith.daw.lanqa' } else { 'com.monolith.daw' }
  $appSettings = Join-Path $profile ('roaming/' + $identifier)
  New-Item -ItemType Directory -Path $appSettings -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $appSettings 'app_settings.json') -Encoding Ascii -Value '{"auto_check_updates":false}'
  $app = [Diagnostics.Process]::Start($settings)
  Trace "Native process started; test session=$($app.SessionId), interactive=$([Environment]::UserInteractive), no CDP."
  $main = Wait-For {
    foreach ($entry in (Windows).GetEnumerator()) {
      if ($entry.Value -eq $MainTitle) { return $entry.Key }
    }
  } 25 'RUNTIME NOT VERIFIED: no visible Monolith DAW HWND'
  Trace "Main native HWND=$main"
  # The workspace button can already be in the UIA tree before the startup
  # dialog appears. RIFF is only offered after boot and when dialogs are clear.
  $enableRiff = Wait-For {
    if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Enable RIFF' }
  } 24 'Fresh installed app did not offer RIFF after startup'
  Activate $main $enableRiff
  $null = Wait-For {
    if (!(Find-Control $main 'Enable RIFF')) { Find-Control $main 'Say hi to RIFF' }
  } 8 'Enabling RIFF did not replace the startup question with the interactive avatar'
  Trace 'PASS installed native WebView2 RIFF first-launch choice and live avatar.'
  if ($AssertMonoLinkUnavailable -or $AssertMonoLinkAvailable) {
    $file = Wait-For { Find-Control $main 'File' } 8 'Native File menu button not found'
    Activate-LanQaControl $main $file
    $library = 'Project library' + [char]0x2026
    $null = Wait-For {
      $menu = Find-Control $main 'File menu'
      if ($menu) { return $menu }
      Find-Control $main $library
    } 8 'Native File menu did not open'
    $hostEntry = Find-Control $main 'MonoLink Studio Link...'
    if ($AssertMonoLinkAvailable) {
      if (!$hostEntry) { throw 'Separate tester app did not expose MonoLink hosting' }
      Activate-LanQaControl $main $hostEntry
      $dialog = Wait-For { Find-Control $main 'Studio Link' } 8 'Native MonoLink pairing dialog did not open'
      if (Find-Named $dialog 'Private pairing code') { throw 'Opening the panel unexpectedly started a host link' }
      $closeHost = Wait-For { Find-Control $main 'Close' } 5 'Native Studio Link close control missing'
      Activate-LanQaControl $main $closeHost
      $null = Wait-For { !(Find-Control $main 'Studio Link') } 5 'Native Studio Link dialog did not close'
      Trace 'PASS tester displays the native host panel but does not start a link automatically.'
    } else {
      if ($hostEntry) { throw 'Disabled Windows app exposed MonoLink hosting' }
      Activate-LanQaControl $main (Find-Control $main 'File')
      Trace 'PASS native WebView2 File menu keeps public MonoLink hosting unavailable.'
    }
    return
  }
  $null = Wait-For {
    if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Pop out editors' }
  } 24 'RUNTIME NOT VERIFIED: setup/update dialogs did not clear or workspace controls were unavailable'
  $child = Open-Editor
  Trace "Distinct editor HWND=$child, same Monolith process"
  $null = Wait-For { if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Focus editor window' } } 8 'Distinct native HWND exists, but the main renderer never reported successful editor adoption'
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
  $null = Wait-For { if (!(Dismiss-BlockingDialog)) { Find-Control $main 'Focus editor window' } } 8 'The second editor HWND was not adopted'
  $null = Wait-For { Find-Control $second 'Dock editors' } 8 'The second editor HWND did not expose its Dock editors control'
  Trace "Repeat editor HWND=$second; requesting WM_CLOSE on verified owned child only."
  if (![MonolithWindowProbe]::CloseOwned($second, [uint32]$app.Id)) { throw 'Could not close the verified editor HWND' }
  $null = Wait-For { ![MonolithWindowProbe]::IsWindow($second) } 8 'Native title-bar close did not destroy the captured editor HWND'
  $null = Wait-For { Find-Control $main 'Pop out editors' } 8 'Native child close did not re-dock'
  Trace 'PASS installed native WebView2 separate editor HWND, visible editor tabs, Re-dock and repeat native close.'
  $null = Wait-For { Find-Control $main 'Say hi to RIFF' } 8 'The enabled RIFF avatar did not stay available after re-docking'
} catch {
  $failed = $_
  Trace "FAIL: $($_.Exception.Message)"
} finally {
  try {
    if ($app -and !$app.HasExited) {
      & taskkill.exe /PID $app.Id /T /F 2>&1 | Out-Null
      if (!$app.WaitForExit(8000)) { throw 'Owned app did not exit after cleanup request.' }
    }
  } catch { Trace "Cleanup advisory (test outcome preserved): $($_.Exception.Message)" }
  for ($retry = 0; $retry -lt 5 -and (Test-Path -LiteralPath $profile); $retry++) {
    try { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 400 }
  }
  if (Test-Path -LiteralPath $profile) { Trace 'Cleanup advisory: disposable profile still temporarily locked; runner will discard it.' }
}
if ($failed) { throw $failed }
