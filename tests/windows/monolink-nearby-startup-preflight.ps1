param([Parameter(Mandatory = $true)][string]$Exe)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement
$p = Start-Process -FilePath $Exe -PassThru
try {
    $dialog = $null
    $processCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$p.Id)
    $nameCondition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::NameProperty, 'MONOLINK Nearby QA - preflight')
    $condition = [System.Windows.Automation.AndCondition]::new($processCondition, $nameCondition)
    $until = [DateTime]::UtcNow.AddSeconds(20)
    while ([DateTime]::UtcNow -lt $until -and !$p.HasExited -and !$dialog) {
        $dialog = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
        if (!$dialog) { Start-Sleep -Milliseconds 250 }
    }
    if (!$dialog) { throw 'Actual bare EXE did not show its native preflight dialog.' }
    $text = $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) |
        ForEach-Object { $_.Current.Name }
    if (($text -join [Environment]::NewLine) -notmatch 'This read-only check did not start discovery') {
        throw 'No-network preflight text was not visible.'
    }
    $buttons = $dialog.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button))
    $dismiss = @($buttons | Where-Object { $_.Current.Name -eq 'OK' })
    if ($dismiss.Count -ne 1) { throw 'Read-only preflight did not expose its exact OK action.' }
    $dismiss[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    if (!$p.WaitForExit(5000) -or $p.ExitCode -ne 0) { throw 'Bare preflight did not close normally.' }
} finally {
    if (!$p.HasExited) { Stop-Process -Id $p.Id -Force }
}
$cmd = Join-Path $env:RUNNER_TEMP 'qa-readonly-preflight.cmd'
try {
    Set-Content -Path $cmd -Value ('@"' + $Exe + '" --check-no-network') -Encoding ASCII
    $rows = & cmd.exe /d /c $cmd
    if ($LASTEXITCODE -ne 0 -or @($rows).Count -ne 2 -or ($rows -join ' ') -notmatch 'No listener or discovery started') {
        throw 'Standalone cmd read-only gate failed.'
    }
    if (($rows -join ' ') -match '\b(?:\d{1,3}\.){3}\d{1,3}\b') { throw 'Diagnostic contained an address.' }
} finally { Remove-Item $cmd -Force -ErrorAction SilentlyContinue }
Write-Output 'Actual bare EXE dialog and read-only cmd preflight passed; no listener or discovery.'
