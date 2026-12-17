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
function Trace([string]$Line) {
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
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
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
function Find-Control([IntPtr]$Window, [string]$Name) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($Window)
    $property = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    $matches = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $property)
    foreach ($item in $matches) {
      if ($item.Current.IsEnabled -and !$item.Current.IsOffscreen) { return $item }
    }
  } catch [System.Windows.Automation.ElementNotAvailableException] {}
  return $null
}
function Show-ControlNames([IntPtr]$Window) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($Window)
    $elements = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $names = for ($i = 0; $i -lt [Math]::Min($elements.Count, 80); $i++) {
      if ($elements[$i].Current.Name) { $elements[$i].Current.ControlType.ProgrammaticName + ':' + $elements[$i].Current.Name }
    }
    Trace "UIA descendants ($($elements.Count)): $($names -join ' | ')"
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
  foreach ($entry in (Windows).GetEnumerator()) {
    if ($entry.Value -eq $editorTitle -and $entry.Key -ne $main) { return $entry.Key }
  }
}
function Open-Editor {
  $button = Wait-For { Find-Control $main 'Pop out editors' } 12 'RUNTIME NOT VERIFIED: WebView2 did not expose Pop out editors to UI Automation'
  Activate $main $button
  try { return (Wait-For { Editor-Window } 4 'No HWND after UIA Invoke') } catch {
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
  $app = [Diagnostics.Process]::Start($settings)
  Trace "Native process started; test session=$($app.SessionId), interactive=$([Environment]::UserInteractive), no CDP."
  $main = Wait-For {
    foreach ($entry in (Windows).GetEnumerator()) {
      if ($entry.Value -eq 'Monolith DAW') { return $entry.Key }
    }
  } 25 'RUNTIME NOT VERIFIED: no visible Monolith DAW HWND'
  Trace "Main native HWND=$main"
  $initial = Wait-For {
    foreach ($name in @('Skip Setup', 'Close modal', 'Pop out editors')) {
      $item = Find-Control $main $name
      if ($item) { return $item }
    }
  } 16 'RUNTIME NOT VERIFIED: no app controls in the installed WebView2 accessible tree'
  if ($initial.Current.Name -eq 'Skip Setup') {
    Activate $main $initial
    $initial = Wait-For {
      foreach ($name in @('Close modal', 'Pop out editors')) {
        $item = Find-Control $main $name
        if ($item) { return $item }
      }
    } 8 'Workspace setup did not dismiss'
  }
  if ($initial.Current.Name -eq 'Close modal') { Activate $main $initial }
  $child = Open-Editor
  Trace "Distinct editor HWND=$child, same Monolith process"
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
  if ($main -and $app -and !$app.HasExited) { Show-ControlNames $main }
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
