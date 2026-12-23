# Levitate uninstaller (Windows).
# The "uninstall" command undoes the installation; this only deletes the copied files.

$ErrorActionPreference = 'Stop'
$Dest = Join-Path $env:LOCALAPPDATA 'Levitate'
$Cli = Join-Path $Dest 'packages\bridge\dist\src\cli.js'

Write-Host 'Removing Levitate...' -ForegroundColor Cyan

if (-not (Test-Path $Cli) -or -not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Could not find Node.js or $Cli. Run 'Install Levitate.cmd' and then uninstall."
}

$cliArgs = @('uninstall', '--startup-dir', [Environment]::GetFolderPath('Startup'))
$answer = Read-Host 'Delete the settings and the activity log too (~/.agy-chrome-bridge)? (Y/N)'
if ($answer -match '^[yYsS]') { $cliArgs += '--purge' }

[Console]::OutputEncoding = [Text.Encoding]::UTF8
& (Get-Command node).Source $Cli @cliArgs
if ($LASTEXITCODE -ne 0) {
  throw "The uninstall failed and the files in $Dest were kept. Solve the [error] lines above, or run 'Install Levitate.cmd' and uninstall again."
}

if (Test-Path $Dest) { Remove-Item $Dest -Recurse -Force -Confirm:$false }

Write-Host ''
Write-Host 'Levitate removed.' -ForegroundColor Green
