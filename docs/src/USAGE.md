# LabMate User Guide

This guide explains how to configure, run, and manage data in **LabMate** across **Windows**, **macOS**, and **Linux** (both in development mode and as standalone releases) — using either a **100% local LLM (`llama.cpp`)** or **frontier cloud models via the standalone `proxy/` gateway**.

---

## 1. Prerequisites

1. **LLM Backend (Choose Option A or Option B):**
   - **Option A — Local LLM Server (`llama.cpp` / Ollama / LM Studio):**
     - Must expose an OpenAI-compatible `/v1/chat/completions` endpoint with tool-calling (`--jinja`) enabled (default: `http://127.0.0.1:8080/v1`).
     - **For `llama.cpp` with Qwen3 / Qwen3.5 models:** Use **`llama.cpp` build `b10700` or newer** with `--jinja --reasoning on`. Earlier builds had a `peg-native` streaming parser bug that misrouted `<tool_call>` blocks into `reasoning_content` during multi-turn tool calls.
     - If using the bundled `llm/run_llm.bat`, update `LLAMA_DIR` and `MODELS_DIR` to match your local environment and start the server.
   - **Option B — Cloud Models via Built-in Proxy Gateway (`proxy/`):**
     - Requires **Node.js `18.17+`** (zero `npm install` needed).
     - Copy `proxy/.env.example` to `proxy/.env`, add your `GEMINI_API_KEY` (or `OPENAI_API_KEY` / compatible provider URL) and optional `PROXY_*` tunnel settings, then run `node proxy/server.js` (default: `http://127.0.0.1:8000/v1`). See [`proxy/README.md`](https://github.com/ScorpioNov2/labmate/blob/main/proxy/README.md) for full details.

2. **Remote UNIX/Linux/BSD Server:**
   - Accessible over SSH (`port 22` or custom port).
   - For PostgreSQL tools (`inspect_pg_dump`, `run_psql`), ensure `pg_restore` and `psql` are installed on the remote host.

3. **Windows Runtime:**
   - Windows 10/11 with **Microsoft Edge WebView2 Runtime** (pre-installed on modern Windows).

---

## 2. Launching LabMate

### Option A: Standalone Releases
- **Windows (Portable):** Extract `LabMate-v<Version>-win64.zip` to any folder and double-click **`LabMate.exe`**.
- **Windows (Installer):** Run `LabMate-Setup-v<Version>-win64.exe` to install into `%LocalAppData%\Programs\LabMate`.
- **macOS:** Open `LabMate-v<Version>-macos-<arch>.dmg`, drag **LabMate.app** into **Applications**, and launch it.
- **Linux:** Install via `sudo apt install ./LabMate-v<Version>-linux-<arch>.deb` and run `labmate` (or extract `LabMate-v<Version>-linux-<arch>.tar.gz`).

> **Note:** On first launch of the Windows Portable executable, wait 3–8 seconds while the single-file bundle extracts its runtime.

### Option B: Development Mode (`uv`)
If using cloud models via `proxy/`, start the proxy gateway in a separate terminal first (`node proxy/server.js`), then launch the desktop app:
```powershell
cd agent
uv sync
uv run python main.py
```

---

## 3. Configuring LLM & SSH Connections

On first launch, SSH starts disconnected (`SSH: DISCONNECTED` badge in the top bar) and the **Settings** modal opens automatically. You can also open it anytime via the **gear icon** in the toolbar.

### LLM Settings
- **Base URL:** Local or proxy OpenAI-compatible inference endpoint:
  - **Local `llama.cpp`:** `http://127.0.0.1:8080/v1`
  - **Cloud `proxy/` Gateway:** `http://127.0.0.1:8000/v1`
  - *Important:* Do **not** point this to LabMate's own FastAPI backend port (`8001`), as self-looping requests will be rejected.
- **API Key:** Any placeholder string (e.g., `sk-no-key`) when connecting to local `llama.cpp` or `proxy/` (since `proxy/` injects your real `GEMINI_API_KEY` / `OPENAI_API_KEY` from `proxy/.env`).
- **Model:**
  - **Local mode:** Model identifier served by your local backend (e.g., `qwen3.5-9b`).
  - **Cloud `proxy/` mode:** Model name with optional provider prefix (e.g., `gemini-2.5-flash`, `gemini/gemini-2.5-pro`, or `openai/gpt-4o-mini`). Unprefixed models automatically route to `DEFAULT_PROVIDER` configured in `proxy/.env`.
- **Real-Time Thinking:** When using reasoning models (e.g., Qwen3/3.5, DeepSeek-R1), LabMate streams `reasoning_content` live inside collapsible **Thinking** blocks alongside tool execution logs.

### SSH & PostgreSQL Settings
- **SSH Host / Port / Username:** Remote server login details.
- **SSH Password:** Held in **RAM only** for the active session and **never saved to disk**. You will re-enter it when restarting the app.
- **DB Host / Default DB:** Target PostgreSQL host (from the remote server's perspective, usually `localhost`) and default database name.

Click **Connect & Save** to persist non-sensitive settings and establish the SSH/SFTP session.

---

## 4. Portable `data/` Directory Layout

LabMate stores all runtime files inside a single **`data/`** folder created next to `LabMate.exe` (or inside `agent/data/` in dev mode, and `~/.local/share/LabMate` when installed system-wide via `.deb` on Linux):

```text
LabMate-Portable/
├── LabMate.exe
└── data/
    ├── config.json          # Saved LLM & SSH/DB settings (excludes password)
    ├── webview_profile/     # Persistent WebView2 storage (chat history, UI theme, language)
    ├── download/            # Destination folder for files downloaded via `download_file`
    └── skills/              # Local Markdown skill guides synced to `~/skills/` on the remote host
```

- **100% Portable:** Copy the entire `LabMate-Portable/` folder to another drive or Windows machine to carry your settings, chat history, and downloaded files with you.
- **Safe Downloads:** When asking the AI to download remote files, they are always saved inside `data/download/` with path-traversal protection enforced.

---

## 5. Remote Skill Library (`sync_skills`, `scan_skills`, `read_skill`)

LabMate supports modular Markdown skill guides (`SKILL.md` plus helper scripts or templates) authored locally in **`data/skills/`** and synced to **`~/skills/`** on the remote server. Instead of bloating the system prompt, the agent discovers and reads relevant guides on demand before executing specialized tasks.

### Directory Structure
Organize skills either as flat folders or grouped into two-level category folders:

```text
data/skills/
├── pdf/
│   ├── SKILL.md             # Primary skill guide (auto-resolved when reading 'pdf')
│   └── FORMS.md             # Optional supplementary guide
└── database/                # Optional category grouping (auto-grouped when > 15 skills exist)
    └── pg-tuning/
        ├── SKILL.md
        └── analyze.sh       # Shell scripts automatically receive `chmod +x` on sync
```

### Workflow
1. **Author Locally:** Place your `SKILL.md` (and any helper scripts) inside `data/skills/<skill-name>/` (or `data/skills/<category>/<skill-name>/`).
2. **Incremental Sync (`sync_skills`):** Ask LabMate to *"sync skills"* (or *"sync the pdf skill"*). LabMate computes SHA-256 hashes, uploads **only new or modified files** via SFTP, prunes deleted files, normalizes `CRLF` to `LF` for `.sh` scripts, and maintains `~/skills/.manifest.json` (self-healing automatically if the manifest is missing). Pass `force=true` to re-upload everything.
3. **On-Demand Discovery & Paginated Reading (`scan_skills` & `read_skill`):** When you request a specialized task, the agent browses `~/skills/` via `scan_skills` (filtering by `category` or keyword `query`) and reads the matching `SKILL.md` via `read_skill`—automatically paginating large guides by line range (`start_line` / `end_line`) so no instructions are lost.

---

## 6. Extending with Custom Tools (`@tool` IoC — Development Mode Only)

> **Note:** Custom tool modules are supported when running LabMate from source in **Development Mode**. To bundle custom tools into a standalone executable, rebuild `LabMate.exe` after adding your module.

To add new capabilities in Development Mode:
1. Create a new Python module inside `agent/tools/` (e.g., `agent/tools/docker.py`).
2. Decorate your function with `@tool(name=..., description=..., parameters=..., primary_arg=...)` from `tools.registry`.
3. Declare runtime dependencies (`ssh: SSHSession`, `settings: Settings`) as function parameters — the IoC container automatically injects them at execution time.
4. Set `requires_ssh=False` in `@tool(...)` if the tool runs purely on the local machine without needing an active SSH session.

---

## 7. Clean Shutdown

Simply close the LabMate window using the **`X`** button. LabMate automatically closes active SFTP/SSH connections and terminates the background server process cleanly without leaving orphan processes in Task Manager. If running `proxy/server.js`, stop it with `Ctrl + C` for a graceful shutdown.
