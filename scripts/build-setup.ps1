<#
  Builds the Klipno installer: one self-contained Klipno-Setup-<version>.exe.

    pnpm build-setup

  1. makes sure the bundled FFmpeg is present (pnpm fetch-ffmpeg),
  2. builds Klipno (no NSIS bundle),
  3. builds installer\ (its build.rs packs klipno.exe + FFmpeg into the setup exe).
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version

Push-Location $root
try {
  & (Join-Path $PSScriptRoot 'fetch-ffmpeg.ps1')
  pnpm tauri build --no-bundle
  if ($LASTEXITCODE -ne 0) { throw "Klipno build failed." }
  cargo build --release --manifest-path installer\Cargo.toml
  if ($LASTEXITCODE -ne 0) { throw "Installer build failed." }
} finally { Pop-Location }

$outDir = Join-Path $root 'release'
New-Item -ItemType Directory $outDir -Force | Out-Null
$out = Join-Path $outDir "Klipno-Setup-$version.exe"
Copy-Item (Join-Path $root 'installer\target\release\klipno-setup.exe') $out -Force
"Installer: $out ($([math]::Round((Get-Item $out).Length / 1MB, 1)) MB)"
