# Installs from source: dependencies, build and tests, then the CLI "setup" command.
# Extra arguments go to "setup" (for example: .\scripts\setup.ps1 --dry-run --no-claude).
$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Push-Location $RepoRoot
try {
  & npm.cmd install
  if ($LASTEXITCODE -ne 0) { throw "npm.cmd install failed" }
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw "Build failed" }
  & npm.cmd test
  if ($LASTEXITCODE -ne 0) { throw "Tests failed" }

  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  $cli = Join-Path $RepoRoot "packages\bridge\dist\src\cli.js"
  & node $cli setup --startup-dir ([Environment]::GetFolderPath('Startup')) @args
  if ($LASTEXITCODE -ne 0) { throw "Setup failed" }
} finally {
  Pop-Location
}
