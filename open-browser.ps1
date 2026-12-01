param([Parameter(Mandatory = $true)][string] $Address)

$ErrorActionPreference = 'Stop'

function Open-BrowserWindow($Target, $BrowserArguments) {
    $options = @{ FilePath = $Target; WindowStyle = 'Normal'; PassThru = $true }
    if ($BrowserArguments) { $options.ArgumentList = $BrowserArguments }
    $browser = Start-Process @options
    if ($browser -and $browser.WaitForExit(1500) -and $browser.ExitCode -ne 0) {
        throw "The browser returned exit code $($browser.ExitCode)."
    }
}

try {
    Open-BrowserWindow $Address
    exit 0
} catch {
    $defaultError = $_.Exception.Message
}

$locations = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) |
    Where-Object { $_ } | Select-Object -Unique
$installedBrowsers = [ordered] @{
    'Microsoft\Edge\Application\msedge.exe' = '--new-window'
    'Google\Chrome\Application\chrome.exe' = '--new-window'
    'Mozilla Firefox\firefox.exe' = '-new-window'
}

foreach ($relativePath in $installedBrowsers.Keys) {
    foreach ($location in $locations) {
        $executable = Join-Path $location $relativePath
        if (!(Test-Path -LiteralPath $executable -PathType Leaf -ErrorAction SilentlyContinue)) { continue }
        try {
            Open-BrowserWindow $executable @($installedBrowsers[$relativePath], $Address)
            exit 0
        } catch {
            [Console]::Error.WriteLine("Could not open $([IO.Path]::GetFileName($executable)): $($_.Exception.Message)")
        }
    }
}

[Console]::Error.WriteLine("Windows could not open its default browser: $defaultError")
exit 1
