$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$cliPath = Join-Path $RepoRoot "packages\bridge\dist\src\cli.js"
if (-not (Test-Path $cliPath)) {
  Write-Host "Building workspace first..." -ForegroundColor Yellow
  Push-Location $RepoRoot
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "Build failed" }
  } finally {
    Pop-Location
  }
}
& node $cliPath daemon
