# ═══════════════════════════════════════════════════════════════════
#  LabMate — Build Script (Step 4) + Package Release (Step 5)
#
#  USAGE — run from repository root:
#      powershell -ExecutionPolicy Bypass -File scripts\build.ps1
#
#  Directory layout:
#      <repo>/
#      ├── agent/
#      │   ├── main.py            <- primary entry point
#      │   ├── tools/             <- IoC @tool registry & built-in tools
#      │   └── pyproject.toml
#      ├── chatbox/
#      │   ├── index.html         <- Paperbot UI
#      │   ├── favicon.ico        <- multi-DPI icon (16–256px)
#      │   └── favicon.svg        <- vector icon
#      ├── assets/
#      │   └── logo.ico           <- multi-DPI app icon (16–256px)
#      └── scripts/
#          └── build.ps1          <- this file
# ═══════════════════════════════════════════════════════════════════
param([string]$Version = "1.0.0")
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$ErrorActionPreference = 'Stop'

# Resolve repository root (one level up from /scripts)
$root = Split-Path -Parent $PSScriptRoot

# ── [1/6] Verify directory structure before building ───────────────
Write-Host "`n[1/6] Checking directory structure..." -ForegroundColor Cyan

$agentDir   = Join-Path $root 'agent'
$mainPy     = Join-Path $agentDir 'main.py'
$toolsInit  = Join-Path $agentDir 'tools\__init__.py'
$chatbox    = Join-Path $root 'chatbox'
$logo       = Join-Path $root 'assets\logo.ico'
$index      = Join-Path $chatbox 'index.html'
$favicon    = Join-Path $chatbox 'favicon.svg'
$favIco     = Join-Path $chatbox 'favicon.ico'

if (-not (Test-Path $mainPy))    { throw "Missing agent/main.py. Ensure build.ps1 is inside <repo>/scripts/ (next to agent/)." }
if (-not (Test-Path $toolsInit)) { throw "Missing agent/tools/__init__.py (IoC tool registry)." }
if (-not (Test-Path $index))     { throw "Missing chatbox/index.html." }
if (-not (Test-Path $favIco))    { throw "Missing chatbox/favicon.ico (referenced by index.html via ./favicon.ico)." }
if (-not (Test-Path $favicon))   { throw "Missing chatbox/favicon.svg (referenced by index.html via ./favicon.svg)." }
if (-not (Test-Path $logo))      { throw "Missing assets/logo.ico (used for .exe icon and pywebview window)." }
if (-not (Test-Path (Join-Path $agentDir 'pyproject.toml'))) {
    Write-Host "  WARNING: agent/ is missing pyproject.toml — uv will not know which dependencies to install." -ForegroundColor Yellow
}
Write-Host "  OK: agent/ (main.py + tools/) + chatbox/ (index.html + favicons) + assets/logo.ico" -ForegroundColor Green

# Stop any running LabMate.exe instance before rebuilding to prevent file lock errors
Get-Process -Name "LabMate" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

# ── [2/6] Sync dependencies & install PyInstaller ──────────────────
Write-Host "`n[2/6] Syncing dependencies & ensuring PyInstaller is installed..." -ForegroundColor Cyan
Push-Location $agentDir
try {
    uv sync
    uv add --dev pyinstaller
}
finally {
    Pop-Location
}

# ── [3/6] Build LabMate.exe via PyInstaller (entry point: main.py) ──
Write-Host "`n[3/6] Building LabMate.exe from agent/main.py..." -ForegroundColor Cyan
Push-Location $agentDir
try {
    # Clean previous build artifacts to ensure fresh module & asset bundling
    Remove-Item -Recurse -Force (Join-Path $agentDir 'build') -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force (Join-Path $agentDir 'dist') -ErrorAction SilentlyContinue
    Remove-Item -Force (Join-Path $agentDir 'LabMate.spec') -ErrorAction SilentlyContinue

    uv run pyinstaller --noconfirm --clean --onefile --noconsole --noupx --name "LabMate" `
      --icon "../assets/logo.ico" `
      --add-data "../chatbox;chatbox" `
      --add-data "../assets/logo.ico;assets" `
      --collect-all webview `
      --collect-submodules tools `
      --hidden-import clr `
      --hidden-import pythonnet `
      main.py
}
finally {
    Pop-Location
}

$exe = Join-Path $agentDir 'dist\LabMate.exe'
if (-not (Test-Path $exe)) {
    throw "Build failed — dist/LabMate.exe not found. Re-run pyinstaller without --noconsole to inspect the traceback."
}
$size = [math]::Round((Get-Item $exe).Length / 1MB, 1)
Write-Host "  OK: agent\dist\LabMate.exe ($size MB)" -ForegroundColor Green

# ── [4/6] Assemble LabMate-Portable folder ─────────────────────────
Write-Host "`n[4/6] Assembling LabMate-Portable folder..." -ForegroundColor Cyan
$rel = Join-Path $root 'LabMate-Portable'
if (Test-Path $rel) { Remove-Item $rel -Recurse -Force }
New-Item -ItemType Directory -Path (Join-Path $rel 'data') -Force | Out-Null
Copy-Item $exe (Join-Path $rel 'LabMate.exe')
Write-Host "  OK: LabMate-Portable\LabMate.exe + data\" -ForegroundColor Green

# ── [5/6] Compress Release zip ─────────────────────────────────────
Write-Host "`n[5/6] Compressing LabMate-v$Version-win64.zip..." -ForegroundColor Cyan
$zip = Join-Path $root "LabMate-v$Version-win64.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
Compress-Archive -Path (Join-Path $rel '*') -DestinationPath $zip -CompressionLevel Optimal
Write-Host "  OK: $zip" -ForegroundColor Green

# ── [6/6] Print Step 5 Acceptance Testing Checklist ────────────────
Write-Host @"

[6/6] DONE! Step 5 Acceptance Testing Checklist:
  1. Copy LabMate-Portable\LabMate.exe to a CLEAN folder and double-click to run.
  2. Wait 3–8 seconds on first launch (onefile extracts runtime to temp).
  3. Native pywebview desktop window opens automatically (1180x820, #F6F0E1 background)
     with crisp title bar & taskbar icons and zero console window.
  4. Verify window resizing stops smoothly at 640x480 minimum without flickering.
  5. Verify data/config.json (without password) and data/webview_profile/ are auto-created.
  6. Settings modal opens automatically (SSH disconnected) -> enter details -> Connect & Save
     -> verify chat history persists after closing and reopening the app.
  7. Test download_file tool -> verify downloaded file lands strictly inside data\download\.
  8. CLEAN EXIT: Closing the window (X button) automatically closes SSH/SFTP and terminates
     LabMate.exe completely (verify in Task Manager).

"@ -ForegroundColor Yellow
Write-Host "Build + zip ready at: $rel and $zip" -ForegroundColor Green
