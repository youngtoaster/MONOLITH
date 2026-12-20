param(
  [Parameter(Mandatory=$true)][string]$InstalledExe,
  [Parameter(Mandatory=$true)][string]$Evidence
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Run only on a disposable interactive Windows Actions desktop.'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms,System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AnnouncementsWindow {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [StructLayout(LayoutKind.Sequential)] private struct Point { public int x; public int y; }
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  public static bool ClickWithinOwnedRoot(IntPtr root, uint owner, int x, int y) {
    uint ownerCheck;
    if (GetWindowThreadProcessId(root, out ownerCheck) == 0 || ownerCheck != owner || !IsWindowVisible(root) || GetForegroundWindow() != root)
      return false;
    var point = new Point { x = x, y = y };
    if (GetAncestor(WindowFromPoint(point), 2) != root || !SetCursorPos(x, y) ||
        GetAncestor(WindowFromPoint(point), 2) != root) return false;
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    return true;
  }
}
'@
$profile = Join-Path $env:RUNNER_TEMP ('app-qr-' + [Guid]::NewGuid().ToString('N'))
$exe = (Resolve-Path -LiteralPath $InstalledExe).Path
$app = $null
$window = [IntPtr]::Zero
$qrTitle = 'MONOLITH Android download'
$companionTitle = 'MONOLINK Android download'
$expected = 'https://github.com/youngtoaster/MONOLITH/releases/download/v3.3.59-android-preview.1/Monolith-Setup-3.3.59-android-preview.1-android.apk'
function Wait-For([scriptblock]$Condition, [int]$Seconds, [string]$Reason) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  do {
    if ($app.HasExited) { throw "Installed app exited early: $Reason" }
    try {
      $found = & $Condition
      if ($found) { return $found }
    } catch [System.Windows.Automation.ElementNotAvailableException] {}
    Start-Sleep -Milliseconds 150
  } while ($clock.Elapsed.TotalSeconds -lt $Seconds)
  throw $Reason
}
function Find-Named([string]$Label, $Root, [switch]$Prefix, [switch]$Button, [switch]$Edit) {
  $scope = [System.Windows.Automation.TreeScope]::Descendants
  $predicate = [System.Windows.Automation.Condition]::TrueCondition
  if (!$Prefix) {
    $predicate = [System.Windows.Automation.PropertyCondition]::new(
      [System.Windows.Automation.AutomationElement]::NameProperty, $Label)
  }
  foreach ($item in $Root.FindAll($scope, $predicate)) {
    $prop = $item.Current
    if (!$prop.IsOffscreen -and $prop.IsEnabled -and
      (!$Button -or $prop.ControlType -eq [System.Windows.Automation.ControlType]::Button) -and
      (!$Edit -or $prop.ControlType -eq [System.Windows.Automation.ControlType]::Edit) -and
      (!$Prefix -or ($prop.Name -and $prop.Name.StartsWith($Label, [StringComparison]::Ordinal)))) {
      return $item
    }
  }
}
function Root { [System.Windows.Automation.AutomationElement]::FromHandle($window) }
function Invoke-Control($Element) {
  $pattern = $null
  if ($Element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
    $pattern.Invoke()
    return
  }
  $pattern = $null
  if ($Element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
    if ($pattern.Current.ToggleState -ne [System.Windows.Automation.ToggleState]::On) { $pattern.Toggle() }
    return
  }
  [void][AnnouncementsWindow]::SetForegroundWindow($window)
  try { $Element.SetFocus() } catch {}
  if ([AnnouncementsWindow]::GetForegroundWindow() -eq $window -and $Element.Current.HasKeyboardFocus) {
    [Windows.Forms.SendKeys]::SendWait('{ENTER}')
    return
  }
  $bounds = $Element.Current.BoundingRectangle
  if ($bounds.IsEmpty -or $bounds.Width -lt 10 -or $bounds.Height -lt 10 -or
      ![AnnouncementsWindow]::ClickWithinOwnedRoot($window, [uint32]$app.Id,
        [int]($bounds.X + $bounds.Width/2), [int]($bounds.Y + $bounds.Height/2))) {
    throw "Cannot activate app control within the owned, foreground WebView2 root: $($Element.Current.Name)"
  }
}

function Save-QrCrop($Element, [string]$Name = 'webview2-monolith-qr.png', [string]$Url = $expected) {
  $b = $Element.Current.BoundingRectangle
  if ($b.IsEmpty -or $b.Width -lt 140 -or $b.Height -lt 140 -or $b.Width -gt 450 -or $b.Height -gt 450) {
    throw "Invalid visible QR bounds: $b"
  }
  if ([AnnouncementsWindow]::GetForegroundWindow() -ne $window) { throw 'QR was not on the foreground app' }
  $rect = [Drawing.Rectangle]::new([int]$b.X, [int]$b.Y, [int]$b.Width, [int]$b.Height)
  if (![Windows.Forms.SystemInformation]::VirtualScreen.Contains($rect)) { throw 'QR was clipped by the desktop' }
  $img = [Drawing.Bitmap]::new($rect.Width,$rect.Height)
  $graphics = [Drawing.Graphics]::FromImage($img)
  $crop = Join-Path $Evidence $Name
  try { $graphics.CopyFromScreen($rect.Location, [Drawing.Point]::Empty, $rect.Size) }
  finally { $graphics.Dispose() }
  try { $img.Save($crop, [Drawing.Imaging.ImageFormat]::Png) }
  finally { $img.Dispose() }
  python tests/windows/verify-qr-png.py $crop $Url
  if ($LASTEXITCODE -ne 0) { throw 'Saved foreground native QR did not decode exact preview APK URL' }
}
try {
  New-Item -ItemType Directory -Path $Evidence -Force | Out-Null
  $settings = New-Object Diagnostics.ProcessStartInfo($exe)
  $settings.WorkingDirectory = Split-Path -Parent $exe
  $settings.UseShellExecute = $false
  foreach ($pair in @{APPDATA='roaming'; LOCALAPPDATA='local'; WEBVIEW2_USER_DATA_FOLDER='webview'}.GetEnumerator()) {
    $path = Join-Path $profile $pair.Value
    New-Item -ItemType Directory -Path $path -Force | Out-Null
    $settings.EnvironmentVariables[$pair.Key] = $path
  }
  foreach ($key in @('WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS','WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER')) {
    $settings.EnvironmentVariables.Remove($key)
  }
  $appSettings = Join-Path $profile 'roaming/com.monolith.daw.preview'
  New-Item -ItemType Directory -Path $appSettings -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $appSettings 'app_settings.json') -Encoding Ascii -Value '{"auto_check_updates":false}'
  $app = [Diagnostics.Process]::Start($settings)
  $window = Wait-For { $app.Refresh(); if ($app.MainWindowTitle -ceq 'MONOLITH') { $app.MainWindowHandle } } 30 'No actual app HWND'
  [void][AnnouncementsWindow]::ShowWindow($window, 3)
  [void][AnnouncementsWindow]::SetForegroundWindow($window)
  $announcements = Wait-For { Find-Named 'Announcements' (Root) -Button } 40 'No actual startup Announcements tab (WebView2 UIA)'
  Invoke-Control $announcements
  $card = Wait-For { Find-Named 'MONOLITH download' (Root) -Button } 20 'No MONOLITH Android release card in Announcements'
  Invoke-Control $card
  Write-Host 'Opened actual WebView2 MONOLITH download card.'
  $dialog = Wait-For { Find-Named $qrTitle (Root) } 10 'No MONOLITH Android download dialog'
  $asset = Wait-For { Find-Named 'QR code for the MONOLITH APK' (Root) } 25 'Live GitHub metadata did not produce a visible public Android QR'
  $null = Wait-For { Find-Named 'Android preview' (Root) } 8 'Installed WebView2 did not identify preview channel'
  $null = Wait-For { Find-Named 'v3.3.59-android-preview.1' (Root) } 8 'Installed WebView2 did not expose the expected preview version'
  Save-QrCrop $asset
  Write-Host 'Decoded exact public URL directly from the foreground native WebView2 QR.'
  $null = Wait-For { Find-Named 'Download MONOLITH Android APK from GitHub' (Root) } 8 'No accessible direct-download link in the installed app'
  $link = Find-Named 'Direct GitHub APK link' (Root) -Edit
  $value = $null
  if ($link -and $link.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$value)) {
    if ($value.Current.Value -cne $expected) { throw 'Installed WebView2 returned an unexpected APK URL from the named editable UIA control.' }
    Write-Host 'Actual read-only URL field ValuePattern matches the independently decoded QR.'
  } else {
    Set-Clipboard -Value 'MONOLITH QA waiting for the app Copy link action'
    $copy = Wait-For { Find-Named 'Copy link' (Root) -Button } 5 'No scoped Copy button when UIA ValuePattern is unavailable'
    Invoke-Control $copy
    $null = Wait-For { (Get-Clipboard -Raw) -ceq $expected } 8 'Actual app Copy link did not place the exact public APK URL on the disposable clipboard.'
    Write-Host 'Actual app clipboard action matches the independently decoded QR.'
  }
  $close = Wait-For { Find-Named 'Close' (Root) -Button } 6 'No Close control to focus for Escape'
  [void][AnnouncementsWindow]::SetForegroundWindow($window)
  $close.SetFocus()
  if ([AnnouncementsWindow]::GetForegroundWindow() -ne $window -or !$close.Current.HasKeyboardFocus) {
    throw 'Escape could not be scoped to the installed app and dialog'
  }
  [Windows.Forms.SendKeys]::SendWait('{ESC}')
  $null = Wait-For { !(Find-Named $qrTitle (Root)) } 6 'Escape did not close the QR dialog'
  $null = Wait-For {
    $return = Find-Named 'MONOLITH download' (Root) -Button
    $return -and $return.Current.HasKeyboardFocus
  } 5 'Scoped Escape did not restore the MONOLITH card trigger focus'
  $companion = Wait-For { Find-Named 'MONOLINK download' (Root) -Button } 6 'Announcements or MONOLINK card disappeared after Escape'
  Invoke-Control $companion
  $null = Wait-For { Find-Named $companionTitle (Root) } 8 'MONOLINK Android dialog did not open'
  $null = Wait-For {
    (Find-Named 'No verified public MONOLINK APK' (Root) -Prefix) -or
      (Find-Named 'This public preview has pairing disabled.' (Root))
  } 10 'No honest MONOLINK preview availability / disabled pairing description'
  if (Find-Named 'This public preview has pairing disabled.' (Root)) {
    $companionQr = Wait-For { Find-Named 'QR code for the MONOLINK APK' (Root) } 8 'Missing verified public MONOLINK QR'
    Save-QrCrop $companionQr 'webview2-monolink-qr.png' 'https://github.com/youngtoaster/MONOLITH/releases/download/monolink-v0.1.0-preview.1/MONOLINK-0.1.0-preview.1-android.apk'
  } else {
    foreach ($forbidden in @('QR code for the MONOLINK APK','Copy link','Download MONOLINK Android APK from GitHub')) {
      if (Find-Named $forbidden (Root)) { throw "Unpublished MONOLINK dialog exposed $forbidden" }
    }
  }
  $summary = "PASS installed native WebView2 Announcements: MONOLITH preview QR/URL, scoped Escape, honest MONOLINK availability. No downloads opened."
  $summary | Set-Content -LiteralPath (Join-Path $Evidence 'installed-announcements.txt') -Encoding Ascii
  Write-Host $summary
} finally {
  if ($app -and !$app.HasExited) {
    & taskkill.exe /PID $app.Id /T /F 2>&1 | Out-Null
    $null = $app.WaitForExit(8000)
  }
  for ($i=0; $i -lt 4 -and (Test-Path $profile); $i++) {
    try { Remove-Item -LiteralPath $profile -Recurse -Force } catch { Start-Sleep -Milliseconds 300 }
  }
}
