<#
  Updates the installed Klipno in place: no installer.

    pnpm update-app            # build, then swap in the new klipno.exe
    pnpm update-app -SkipBuild # swap in the last build

  Klipno is installed once with the NSIS installer (per user, in %LOCALAPPDATA%\Klipno).
  After that, an update is just a new klipno.exe: everything else (settings, clips, games)
  lives outside the install folder.
#>
param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json).version

if (-not $SkipBuild) {
  Push-Location $root
  try {
    # The app only: skip making the installer.
    pnpm tauri build --no-bundle
    if ($LASTEXITCODE -ne 0) { throw "Build failed." }
  } finally { Pop-Location }
}
$new = Join-Path $root 'src-tauri\target\release\klipno.exe'
if (-not (Test-Path $new)) { throw "No build found at $new - run without -SkipBuild." }

# Where the installer put Klipno.
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Klipno'
$entry = Get-ItemProperty $key -ErrorAction SilentlyContinue
if (-not $entry) { throw "Klipno isn't installed yet. Run the installer once (pnpm tauri build), then use this for updates." }
$dir = $entry.InstallLocation.Trim('"')
$exe = Join-Path $dir 'klipno.exe'

# Close the running copy. Since 0.5.0 its recorders exit with it (job object); for older
# versions, end its FFmpeg children explicitly so none are left running.
$running = @(Get-Process klipno -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
foreach ($p in $running) {
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $p.Id -Force
  $p.WaitForExit(5000) | Out-Null
}

# Swap the exe (retry briefly in case Windows still holds the file).
for ($i = 0; ; $i++) {
  try { Copy-Item $new $exe -Force; break }
  catch { if ($i -ge 20) { throw } ; Start-Sleep -Milliseconds 250 }
}
# Bundled FFmpeg (pnpm fetch-ffmpeg): installs from before it shipped get it here too.
$ffmpeg = Join-Path $root 'src-tauri\ffmpeg'
if (Test-Path (Join-Path $ffmpeg 'ffmpeg.exe')) {
  $bin = Join-Path $dir 'bin'
  New-Item -ItemType Directory $bin -Force | Out-Null
  Copy-Item (Join-Path $ffmpeg '*') $bin -Force
}
Set-ItemProperty $key -Name DisplayVersion -Value $version

if ($running.Count -gt 0) {
  Start-Process $exe -ArgumentList '--minimized'
  "Updated Klipno to $version and restarted it (in the tray)."
} else {
  "Updated Klipno to $version."
}
