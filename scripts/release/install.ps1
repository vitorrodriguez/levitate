# Levitate installer (Windows).
# Run by "Install Levitate.cmd" from the folder extracted from the zip.
# It does what only PowerShell can do (missing Node, copying files, opening Chrome).
# Configuration, registration in the agents, start with Windows and the daemon belong to the "setup" command.

$ErrorActionPreference = 'Stop'
$Src = $PSScriptRoot
$Dest = Join-Path $env:LOCALAPPDATA 'Levitate'
$Meta = Get-Content -Raw -Encoding UTF8 (Join-Path $Src 'levitate-release.json') | ConvertFrom-Json

function Write-Step([string]$text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Cyan }
function Write-Ok([string]$text) { Write-Host "    OK: $text" -ForegroundColor Green }
function Write-Warn([string]$text) { Write-Host "    WARNING: $text" -ForegroundColor Yellow }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $user = [Environment]::GetEnvironmentVariable('Path', 'User')
  $env:Path = "$machine;$user"
}

function Get-NodeMajor {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return 0 }
  $v = (& node --version) -replace '^v', ''
  return [int]($v.Split('.')[0])
}

function Find-Chrome {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )
  foreach ($c in $candidates) { if ($c -and (Test-Path $c)) { return $c } }
  return $null
}

Write-Host "Levitate $($Meta.version) - installer" -ForegroundColor White

# 1. Node.js
Write-Step 'Checking Node.js (version 20 or newer)'
if ((Get-NodeMajor) -lt 20) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    throw 'Node.js 20+ was not found and winget is not available. Install Node.js LTS from https://nodejs.org and run the installer again.'
  }
  $answer = Read-Host '    Node.js 20+ was not found. Install Node.js LTS now with winget? (Y/N)'
  if ($answer -notmatch '^[yYsS]') { throw 'Installation canceled: Levitate needs Node.js 20+.' }
  & winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
  Update-SessionPath
  if ((Get-NodeMajor) -lt 20) {
    throw 'Node.js was installed, but this window cannot see it yet. Close this window and run the installer again.'
  }
}
$NodeExe = (Get-Command node).Source
Write-Ok "Node.js $(& node --version)"

# 2. Copy the files ("setup" restarts the old daemon later, if there is one)
Write-Step "Copying Levitate to $Dest"
New-Item -ItemType Directory -Force -Path $Dest | Out-Null
# Old versions installed the dependencies with npm, which creates folder links: robocopy would copy through
# them. rmdir deletes the link without going in.
$OldModules = Join-Path $Dest 'node_modules'
if (Test-Path $OldModules) {
  & cmd.exe /d /c rmdir /s /q "$OldModules"
  if (Test-Path $OldModules) { throw "Could not delete $OldModules. Close Chrome and the agents and try again." }
}
# /MIR also deletes the versions brought by the update button: the one in this package takes over.
& robocopy (Join-Path $Src 'app') $Dest /MIR /R:2 /W:2 /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Could not copy the files (robocopy $LASTEXITCODE). Close Chrome and the agents and try again." }
Write-Ok 'Files copied'

$Cli = Join-Path $Dest 'packages\bridge\dist\src\cli.js'
$ExtensionDir = Join-Path $Dest 'extension'

# 3. Configuration, MCP, start with Windows and daemon
Write-Step 'Setting up Levitate'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
& $NodeExe $Cli setup --restart-daemon --extension-id $Meta.extensionId --startup-dir ([Environment]::GetFolderPath('Startup'))
if ($LASTEXITCODE -ne 0) { Write-Warn 'The setup ended with an error (see the [error] lines above).' }

# 4. Open Chrome with the path of the extension copied
Set-Clipboard -Value $ExtensionDir
Write-Host ''
Write-Host "    The path of the extension folder is already copied (paste it with Ctrl+V in the folder window)." -ForegroundColor White
$Chrome = Find-Chrome
if ($Chrome) { Start-Process $Chrome 'chrome://extensions' } else { Write-Warn 'Google Chrome was not found. Open chrome://extensions by hand.' }

# 5. Wait for the extension to connect
Write-Host "    Waiting for the extension to connect in version $($Meta.version) (up to 5 minutes; Ctrl+C to skip)..." -ForegroundColor White
$connected = $false
for ($i = 0; $i -lt 150; $i++) {
  try {
    $status = (& $NodeExe $Cli status | Out-String) | ConvertFrom-Json
    if ($status.extensionConnected -and $status.extensionVersion -eq $Meta.version) { $connected = $true; break }
  } catch {}
  Start-Sleep -Seconds 2
}
if ($connected) {
  Write-Host ''
  Write-Host "  READY! Levitate $($Meta.version) is connected." -ForegroundColor Green
  Write-Host '  (If Antigravity or Claude Code was open, restart it.)' -ForegroundColor White
} else {
  Write-Warn "The extension did not connect in version $($Meta.version) yet. In chrome://extensions, click Reload (or remove the old card and load $ExtensionDir)."
  Write-Host "    Diagnosis: node `"$Cli`" doctor"
}
