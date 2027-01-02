# Multi-Platform Build Guide (Windows, macOS & Linux)

This document describes how to package **LabMate** (`agent/` + `chatbox/` + `assets/`) into Portable archives and native installers across **Windows**, **macOS**, and **Linux**.

---

## 1. Prerequisites

- **Supported OS:**
  - **Windows:** Windows 10 or Windows 11 (64-bit)
  - **macOS:** macOS 12+ (`arm64` or `x86_64`)
  - **Linux:** Debian/Ubuntu-based 64-bit distributions (`x86_64` or `arm64`)
- **Package Manager:** [uv](https://astral.sh) installed and available in `PATH`
- **Installer Compiler (Optional — required for Setup `.exe`):** [Inno Setup 6](https://jrsoftware.org)
  ```powershell
  winget install --id JRSoftware.InnoSetup -e --accept-package-agreements --accept-source-agreements
  ```
  > **Note:** Restart your PowerShell terminal after installation if `ISCC.exe` is not immediately recognized in `PATH`.
- **Repository Structure:**
  ```text
  <repo>/
  ├── agent/
  │   ├── main.py            # Primary PyInstaller entry point
  │   ├── server.py          # App wiring & placeholder DEFAULT_CONFIG
  │   ├── desktop.py         # pywebview native window shell
  │   ├── tools/             # IoC @tool registry & built-in tools
  │   └── pyproject.toml
  ├── chatbox/
  │   ├── index.html         # Paperbot UI
  │   ├── favicon.ico        # Multi-DPI icon (16–256 px)
  │   └── favicon.svg        # Vector icon
  ├── assets/
  │   ├── logo.ico           # Multi-DPI Windows executable & window icon (16–256 px)
  │   └── logo-256x256.png   # macOS & Linux window/package icon
  ├── scripts/
  │   ├── build.ps1          # Windows automated build & packaging script
  │   ├── build.sh           # macOS & Linux automated build & packaging script
  │   └── installer.iss      # Inno Setup 6 configuration
  └── LICENSE
  ```

---

## 2. Pre-Build Security Check (Public Repo)

Before building a public release from the repository root, verify that `agent/server.py` contains only public placeholder values in `DEFAULT_CONFIG`:
- `host`: `"example.com"`
- `username`: `"your_username"`
- `db_host`: `"localhost"`
- `default_db`: `"postgres"`

Never embed personal server IP addresses, usernames, or passwords into `DEFAULT_CONFIG`.

---

## 3. Automated Build Command

Open **PowerShell** at the repository root and run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build.ps1
```

To specify a custom release version (defaults to `1.0.0` if omitted):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build.ps1 -Version "1.0.1"
```

### What `scripts/build.ps1` Does
1. **Validates Files:** Verifies `agent/main.py`, `agent/desktop.py`, `agent/tools/__init__.py`, `chatbox/*`, `assets/logo.ico`, and `LICENSE`.
2. **Stops Running Instances:** Terminates any open `LabMate.exe` process to prevent file-lock errors.
3. **Syncs Dependencies:** Runs `uv sync` and ensures `pyinstaller` is installed in `agent/`.
4. **Packages Executable:** Invokes PyInstaller with `--onefile --noconsole --noupx`, bundles `chatbox/` and `assets/logo.ico`, and collects `webview`, `tools`, `clr`, and `pythonnet`.
5. **Assembles Portable Release:** Creates `LabMate-Portable/LabMate.exe` + an empty `data/` folder at the repository root, then compresses everything into `LabMate-v<Version>-win64.zip`.
6. **Compiles Setup Installer:** Invokes Inno Setup 6 (`ISCC.exe`) with `scripts/installer.iss` to produce `LabMate-Setup-v<Version>-win64.exe` at the repository root (skips gracefully if Inno Setup 6 is not installed).

### macOS & Linux Build (`scripts/build.sh`)

On Linux, install WebKitGTK & PyGObject development libraries first:

```bash
sudo apt-get update && sudo apt-get install -y build-essential pkg-config python3-dev libcairo2-dev libgirepository1.0-dev python3-gi python3-gi-cairo gir1.2-gtk-3.0 gir1.2-webkit2-4.1
```

Then run from the repository root (works on both macOS and Linux):

```bash
bash scripts/build.sh 1.0.0
```
- **macOS outputs:** `LabMate-v<Version>-macos-<arch>.zip` and `LabMate-v<Version>-macos-<arch>.dmg`
- **Linux outputs:** `LabMate-v<Version>-linux-<arch>.tar.gz` and `LabMate-v<Version>-linux-<arch>.deb`

---

## 4. Acceptance Testing Checklist

After building, test both release artifacts in a clean environment outside the repository:

1. **Portable Release:** Copy `LabMate-Portable\LabMate.exe` to a clean temporary directory outside the repository (e.g., `%TEMP%\LabMateTest\`) and double-click to launch.
2. **Setup Installer:** Run `LabMate-Setup-v<Version>-win64.exe` and confirm it installs into `%LocalAppData%\Programs\LabMate` without requiring Administrator privileges, creating Start Menu and optional Desktop shortcuts.
3. **Window & Icons:** Confirm the native `pywebview` window opens (`1180×820`, `#F6F0E1` background) with no console window and crisp icons on both the title bar and Windows Taskbar.
4. **Minimum Dimensions:** Drag window edges to verify minimum dimensions lock smoothly at `640×480` without flickering.
5. **Persistence & Tools:** Confirm `data\config.json` (without password) and `data\webview_profile\` are created next to `LabMate.exe`.
6. **SSH & Chat History:** Connect to an SSH server via **Settings**, send a test prompt, restart `LabMate.exe`, and verify chat history persists.
7. **File Download Sandbox:** Run a `download_file` tool call and verify the downloaded file lands strictly inside `data\download\`.
8. **Clean Exit & Uninstall:** Close the window (`X` button) and verify in **Task Manager** that `LabMate.exe` exits completely; uninstalling via Windows Settings cleanly removes `{app}\data`.

---

## 5. Troubleshooting

- **Missing Module / Startup Crash in `.exe`:** Run PyInstaller manually without `--noconsole` from `agent/` (`uv run pyinstaller --onefile --noupx ... main.py`) and launch `agent\dist\LabMate.exe` from PowerShell to inspect the Python traceback.
- **Stale UI After Rebuilding:** Ensure `chatbox/index.html` was saved before running `scripts\build.ps1`, and delete `data\webview_profile\` if cached assets persist.
- **Setup `.exe` Not Generated:** Confirm Inno Setup 6 is installed and `ISCC.exe` is available in your system `PATH` (or in `C:\Program Files (x86)\Inno Setup 6\`).
