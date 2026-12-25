# Windows Portable Build Guide (`LabMate.exe`)

This document describes how to package **LabMate** (`agent/` + `chatbox/` + `assets/`) into a standalone single-file Windows executable (`LabMate.exe`) and release archive.

---

## 1. Prerequisites

- **OS:** Windows 10 or Windows 11 (64-bit)
- **Package Manager:** [uv](https://astral.sh) installed and available in `PATH`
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
  │   └── logo.ico           # Multi-DPI executable & window icon (16–256 px)
  └── scripts/
      └── build.ps1          # Automated build & packaging script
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

To specify a custom release version:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build.ps1 -Version "1.0.1"
```

### What `scripts/build.ps1` Does
1. **Validates Files:** Verifies `agent/main.py`, `agent/desktop.py`, `agent/tools/__init__.py`, `chatbox/*`, and `assets/logo.ico`.
2. **Stops Running Instances:** Terminates any open `LabMate.exe` process to prevent file-lock errors.
3. **Syncs Dependencies:** Runs `uv sync` and ensures `pyinstaller` is installed in `agent/`.
4. **Packages Executable:** Invokes PyInstaller with `--onefile --noconsole --noupx`, bundles `chatbox/` and `assets/logo.ico`, and collects `webview`, `tools`, `clr`, and `pythonnet`.
5. **Assembles Portable Release:** Creates `dist/LabMate-Portable/LabMate.exe` + an empty `data/` folder, then compresses everything into `dist/LabMate-v<Version>-win64.zip`.

---

## 4. Acceptance Testing Checklist

After building, test `LabMate.exe` in a clean directory outside the repository:

1. Copy `dist\LabMate-Portable\LabMate.exe` to a clean temporary directory outside the repository (e.g., `%TEMP%\LabMateTest\`) and double-click to launch.
2. Confirm the native `pywebview` window opens (`1180×820`, `#F6F0E1` background) with no console window and crisp icons on both the title bar and Windows Taskbar.
3. Drag window edges to verify minimum dimensions lock smoothly at `640×480` without flickering.
4. Confirm `data\config.json` (without password) and `data\webview_profile\` are created next to `LabMate.exe`.
5. Connect to an SSH server via **Settings**, send a test prompt, restart `LabMate.exe`, and verify chat history persists.
6. Run a `download_file` tool call and verify the downloaded file lands inside `data\download\`.
7. Close the window (`X` button) and verify in **Task Manager** that `LabMate.exe` exits completely.

---

## 5. Troubleshooting

- **Missing Module / Startup Crash in `.exe`:** Run PyInstaller manually without `--noconsole` from `agent/` (`uv run pyinstaller --onefile --noupx ... main.py`) and launch `dist\LabMate.exe` from PowerShell to inspect the Python traceback.
- **Stale UI After Rebuilding:** Ensure `chatbox/index.html` was saved before running `scripts\build.ps1`, and delete `data\webview_profile\` if cached assets persist.
