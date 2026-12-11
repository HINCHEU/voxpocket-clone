# Copies uv.exe into engine/ so the installer can bundle it.
# The app uses uv on first run to install Python + PyTorch + the voice engine.
$ErrorActionPreference = "Stop"
$dest = Join-Path $PSScriptRoot "..\engine\uv.exe"
$uv = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uv) {
    Write-Host "uv not found - installing it with winget..."
    winget install --id astral-sh.uv -e --silent --accept-package-agreements --accept-source-agreements
    $env:Path += ";$env:USERPROFILE\.local\bin"
    $uv = Get-Command uv
}
Copy-Item $uv.Source $dest -Force
Write-Host "Copied $($uv.Source) -> $dest"
& $dest --version
