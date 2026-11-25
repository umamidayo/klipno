<#
  Downloads the FFmpeg that ships inside Klipno's installer into src-tauri\ffmpeg.

    pnpm fetch-ffmpeg          # once, before the first `pnpm tauri build`
    pnpm fetch-ffmpeg -Force   # replace it with the current build

  BtbN's GPL "shared" build: ffmpeg.exe + ffprobe.exe share one set of DLLs, so it's about
  a third of the size of a static full build. It has everything Klipno uses (ddagrab,
  NVENC/AMF/QSV, x264); the recorder/editor probe tests pass with it.
  The installer puts these files in <install dir>\bin, where Klipno looks first.
#>
param([switch]$Force)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is very slow with the progress bar
$root = Split-Path $PSScriptRoot -Parent
$dest = Join-Path $root 'src-tauri\ffmpeg'
$asset = 'ffmpeg-n9.0-latest-win64-gpl-shared-9.0.zip'
$base = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest'
$keep = @('ffmpeg.exe', 'ffprobe.exe', '*.dll')

if ((Test-Path (Join-Path $dest 'ffmpeg.exe')) -and -not $Force) {
  "FFmpeg is already in $dest (use -Force to replace it)."
  exit 0
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("klipno-ffmpeg-" + [guid]::NewGuid())
New-Item -ItemType Directory $tmp | Out-Null
try {
  $zip = Join-Path $tmp $asset
  "Downloading $asset ..."
  Invoke-WebRequest "$base/$asset" -OutFile $zip
  Invoke-WebRequest "$base/checksums.sha256" -OutFile (Join-Path $tmp 'checksums.sha256')

  # Never ship a download that doesn't match the published checksum.
  $line = Get-Content (Join-Path $tmp 'checksums.sha256') | Where-Object { $_ -match [regex]::Escape($asset) + '$' }
  if (-not $line) { throw "No checksum published for $asset." }
  $expected = ($line -split '\s+')[0].ToLower()
  $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if ($expected -ne $actual) { throw "Checksum mismatch for $asset (expected $expected, got $actual)." }

  Expand-Archive $zip (Join-Path $tmp 'x')
  $top = Get-ChildItem (Join-Path $tmp 'x') -Directory | Select-Object -First 1
  if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
  New-Item -ItemType Directory $dest | Out-Null
  foreach ($k in $keep) { Copy-Item (Join-Path $top.FullName "bin\$k") $dest }
  # GPL: the license travels with the binaries.
  Copy-Item (Join-Path $top.FullName 'LICENSE.txt') (Join-Path $dest 'FFMPEG-LICENSE.txt')

  $mb = [math]::Round(((Get-ChildItem $dest | Measure-Object Length -Sum).Sum / 1MB), 1)
  "FFmpeg ready in $dest ($mb MB): $(& (Join-Path $dest 'ffmpeg.exe') -hide_banner -version | Select-Object -First 1)"
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
