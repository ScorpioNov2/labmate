<div align="center"><a name="readme-top"></a>

<img src="assets/logo.svg" width="116" height="116" alt="LabMate Logo" />

# LabMate

**Your AI Study Buddy for Remote SSH Servers**

> *"Paperbot's secret: **give me a model smart enough, or I might bluff!**"*  
> Jot your task down in plain language — LabMate runs shell commands, transfers files, inspects databases, and automates deployments on your remote server. Run 100% locally via `llama.cpp`, or unleash the new **`proxy/`** module to summon giant cloud brains when your laptop's GPU waves the white flag.

[Overview](#overview--objectives) · [Architecture](#architecture) · [Features](#key-features) · [Built-in Tools](#built-in-tools) · [Quick Start](#quick-start) · [Live Site](https://scorpionov2.github.io/labmate/) · [Web Docs](https://scorpionov2.github.io/labmate/docs/)

[![Python](https://img.shields.io/badge/Python-3.11+-E25B3A?style=flat&logo=python&logoColor=white)](https://python.org)
[![Node.js](https://img.shields.io/badge/Node.js-18.17+-1A1A1A?style=flat&logo=nodedotjs&logoColor=FBF7EE)](https://nodejs.org)
[![uv](https://img.shields.io/badge/uv-package%20manager-F4C944?style=flat&logo=astral&logoColor=1A1A1A)](https://astral.sh)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-1A1A1A?style=flat&logo=fastapi&logoColor=FBF7EE)](https://fastapi.tiangolo.com)
[![pywebview](https://img.shields.io/badge/pywebview-Desktop%20UI-F4C944?style=flat)](https://pywebview.flowrl.com)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-Local%20LLM-E25B3A?style=flat)](https://github.com/ggml-org/llama.cpp)
[![Paramiko](https://img.shields.io/badge/SSH%20%2F%20SFTP-Paramiko-1A1A1A?style=flat&logo=linux&logoColor=FBF7EE)](https://www.paramiko.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-psql%20%2F%20pg__restore-E25B3A?style=flat&logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-1A1A1A?style=flat)](LICENSE)

</div>

<details>
<summary><kbd>Table of contents</kbd></summary>

- [Overview & Objectives](#overview--objectives)
- [Architecture](#architecture)
- [Key Features](#key-features)
- [Built-in Tools](#built-in-tools)
- [Quick Start](#quick-start)
  - [Prerequisites](#prerequisites)
  - [1. Choose Your Brain: Local LLM (`llm/`) OR Cloud Gateway (`proxy/`)](#1-choose-your-brain-local-llm-llm-or-cloud-gateway-proxy)
  - [2. Launch LabMate Desktop App (`agent/`)](#2-launch-labmate-desktop-app-agent)
  - [3. Connect via Settings UI](#3-connect-via-settings-ui)
- [Example Prompts](#example-prompts)
- [Documentation](#documentation)
- [License](#license)

</details>

<br/>

## Overview & Objectives

**LabMate** pairs a lightweight, paper-inspired desktop chat interface (`pywebview`) with Large Language Models to control remote UNIX/Linux/BSD servers over SSH. Instead of manually running repetitive shell commands or transferring files over SFTP, you simply describe your goal in plain language like chatting with a classmate.

- **Two Ways to Power Paperbot (Choose Your Trade-off):**
  - **Strict Local & Private (`llm/`):** Powered by local GGUF models via `llama.cpp` — everything stays safely on your computer for stress-free practice (as long as your hardware can keep up).
  - **Cloud Brain Boost (`proxy/`):** Your lab buddy is now supercharged with a standalone **`proxy/`** module! When a lab assignment requires heavyweight reasoning that your personal machine simply can't run, plug in `proxy/` to connect Paperbot to giant cloud models (Google Gemini, OpenAI, DeepSeek, Zhipu GLM, etc.) over an encrypted HTTP/HTTPS CONNECT tunnel. *(Fair trade: Paperbot stops bluffing and gets way smarter, though your prompts leave your local machine for the cloud!)*
- **Native Desktop & Portable Ready:** Launches a standalone WebView2 desktop window with persistent local chat history and zero external browser dependency.
- **In-App SSH Configuration:** Configure your LLM endpoint and SSH/PostgreSQL credentials directly inside the **Settings** modal — passwords stay in RAM only and are never written to disk.
- **Real-Time Observability:** Streams every tool call, command argument, exit code, and `STDOUT`/`STDERR` output inside clean collapsible blocks right in the chat UI.

---

## Architecture

`labmate` is organized into decoupled, lightweight modules:

```text
labmate/
├── assets/                 # Brand vector & multi-DPI application icons
│   ├── logo.ico
│   └── logo.svg
├── agent/                  # FastAPI backend, pywebview desktop shell & IoC tool engine
│   ├── main.py             # Primary entry point
│   ├── server.py           # Default configuration & application wiring
│   ├── api.py              # FastAPI routes (/api/config, /api/connect, /v1/chat/completions)
│   ├── agent.py            # LLM agent loop & SSE streaming
│   ├── config.py           # Portable config.json persistence
│   ├── desktop.py          # Native pywebview window & background Uvicorn runner
│   ├── paths.py            # Portable resource & data/ path resolver
│   ├── ssh.py              # Persistent Paramiko SSH/SFTP session manager
│   ├── tools/              # Extensible @tool decorator & IoC registry
│   │   ├── __init__.py
│   │   ├── registry.py
│   │   ├── shell.py
│   │   ├── postgres.py
│   │   ├── transfer.py
│   │   └── skills.py
│   ├── pyproject.toml
│   └── uv.lock
├── chatbox/                # Zero-build Paper-style Web UI rendering SSE & tool logs
│   ├── index.html
│   ├── favicon.ico
│   └── favicon.svg
├── llm/                    # Local LLM inference server launcher (llama.cpp)
│   └── run_llm.bat
├── docs/                   # Documentation Markdown sources & static site generator
│   ├── src/                # Markdown source files (USAGE.md, BUILD.md)
│   └── ssg-engine/         # Node.js static-site generator (Paperbot Docs UI)
├── landing-page/           # Interactive project landing page & simulated demo
│   └── index.html
├── proxy/                  # Standalone Node.js OpenAI-compatible gateway & CONNECT tunnel
│   ├── index.js            # Public module entrypoint
│   ├── server.js           # Standalone HTTP server & graceful shutdown
│   ├── config.js           # Unified .env configuration loader
│   ├── server/             # Inbound OpenAI-compatible HTTP router
│   ├── adapters/           # Protocol translators (Google Gemini, OpenAI-compatible)
│   ├── transport/          # Outbound HTTP/HTTPS CONNECT tunnel & multi-proxy failover
│   └── README.md           # Detailed proxy setup & API reference
├── scripts/                # Cross-platform build & packaging scripts
│   ├── build.ps1           # Windows Portable & Setup build script
│   ├── build.sh            # macOS (.dmg/.zip) & Linux (.deb/.tar.gz) build script
│   └── installer.iss       # Inno Setup 6 Windows installer config
├── LICENSE                 # MIT License
└── README.md
```

1. **`llm/` (Local Option — Default Port `8080`):** Runs `llama-server` with `--jinja` tool-calling support enabled for 100% offline inference.
2. **`proxy/` (Cloud Option — Default Port `8000`):** Zero-dependency Node.js gateway that translates OpenAI-compatible requests into Google Gemini or other upstream APIs over encrypted proxy tunnels. See [`proxy/README.md`](proxy/README.md) for full configuration and API details.
3. **`agent/` (Core Engine — Default Port `8001`):** Runs both the FastAPI middleware and the native `pywebview` desktop window. Intercepts chat completions, dispatches `@tool` actions over SSH/SFTP via an IoC container, and streams execution logs to the UI.
4. **`chatbox/`:** Embedded Paper-style Web UI (`index.html`) served directly by FastAPI with persistent `localStorage` chat history, light/dark themes, thinking toggle, and live Markdown/tool-log rendering.

---

## Key Features

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Hybrid Local & Cloud Brain</b><br/>
      Switch effortlessly between offline <code>llama.cpp</code> models and frontier cloud APIs via the standalone <code>proxy/</code> gateway without changing a single line of agent code.
    </td>
    <td width="50%" valign="top">
      <b>Autonomous Shell Execution</b><br/>
      Executes remote commands, inspects environments, installs user-space packages, and launches background services automatically.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>One-Command Folder Deployment</b><br/>
      Automatically archives local project directories into <code>.zip</code>, transfers via SFTP, and unpacks directly into your target remote directory.
    </td>
    <td width="50%" valign="top">
      <b>Remote Skill Library & Incremental Sync</b><br/>
      Syncs local <code>data/skills/</code> guides over SFTP using SHA-256 manifest diffing with self-healing recovery, two-level category grouping, and paginated reading.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Extensible IoC Registry & Display Contract</b><br/>
      Register tools cleanly with <code>@tool</code> and explicit <code>primary_arg</code> UI contracts — SSH sessions, settings, and formatted tool logs are cleanly decoupled and auto-injected.
    </td>
    <td width="50%" valign="top">
      <b>Loop & Safety Guardrails</b><br/>
      Built-in circuit breaker automatically detects and halts execution if an identical command repeats 3 times, preventing runaway loops.
    </td>
  </tr>
</table>

---

## Built-in Tools

| Tool Name | Purpose |
| :--- | :--- |
| `run_ssh` | Executes shell commands on the remote server for environment checks, process management, and service startup. |
| `upload_folder` | Compresses a local file or directory into `.zip`, uploads via SFTP, and extracts it on the remote host. |
| `download_file` | Downloads logs, configs, or generated artifacts from the remote server into `data/download/` with path-traversal protection. |
| `inspect_pg_dump` | Parses PostgreSQL custom `.dump` files using `pg_restore` to list schemas/tables or preview sample rows. |
| `run_psql` | Executes SQL queries directly against a remote PostgreSQL database using `psql`. |
| `sync_skills` | Incrementally syncs local Markdown skill guides from `data/skills/` to `~/skills/` via SFTP using a self-healing SHA-256 manifest. |
| `scan_skills` | Lists or searches remote skill guides under `~/skills/` with automatic two-level category grouping when > 15 skills exist. |
| `read_skill` | Reads remote `SKILL.md` guides with line-range pagination (`start_line`, `end_line`) to prevent middle-truncation on large files. |

---

## Quick Start

### Prerequisites
- **[uv](https://astral.sh)** installed (`pip install uv` or via system package manager) and **Python 3.11+**
- **For Local Mode:** A machine capable of running `llama.cpp`
- **For Cloud Proxy Mode:** **Node.js 18.17+** (zero `npm install` required)
- SSH access to a **remote UNIX/Linux/BSD server**

### 1. Choose Your Brain: Local LLM (`llm/`) OR Cloud Gateway (`proxy/`)

- **Option A — 100% Local (`llm/`):**
  Open `llm/run_llm.bat`, update `LLAMA_DIR` and `MODELS_DIR` to match your local setup, uncomment your preferred `.gguf` model, and launch:
  ```bat
  cd llm
  run_llm.bat
  ```
  *The local inference server will listen on `http://127.0.0.1:8080`.*

- **Option B — Cloud Models via Outbound Proxy (`proxy/`):**
  Copy `proxy/.env.example` to `proxy/.env`, configure your `GEMINI_API_KEY` (and optional `PROXY_*` tunnel settings), and start the gateway:
  ```powershell
  cd proxy
  Copy-Item .env.example .env
  node server.js
  ```
  *The proxy gateway will listen on `http://127.0.0.1:8000`. See [`proxy/README.md`](proxy/README.md) for detailed configuration, multi-provider routing, and E2E tests.*

### 2. Launch LabMate Desktop App (`agent/`)
Sync dependencies and start the desktop application from `agent/`:
```powershell
cd agent
uv sync
uv run python main.py
```
*LabMate starts the local backend on `http://127.0.0.1:8001` and opens the native desktop window automatically.*

### 3. Connect via Settings UI
Click the **Settings** (gear) icon in the top bar (or use the modal that opens automatically on first launch), enter your **LLM Endpoint** (`http://127.0.0.1:8080/v1` for local `llama.cpp` or `http://127.0.0.1:8000/v1` for cloud `proxy/`) along with your **SSH / PostgreSQL** details, and click **Connect & Save**.

---

## Example Prompts

- *"Check system resources, running processes, and open ports on the remote server."*
- *"Deploy my local project folder `C:\path\to\project` to `~/my-app` on the server and start it on port `8085`."*
- *"Download the application log file `~/my-app/app.log` into `data/download/app.log`."*
- *"Sync my local `data/skills/` to the server, read the PDF processing guide, and generate `~/summary.pdf`."*

---

## Documentation

- **[Online Documentation Portal (Paperbot Docs)](https://scorpionov2.github.io/labmate/index.html)** — Interactive web documentation with ruled-notebook index and `Ctrl + K` search.
- **[Proxy Gateway & Tunnel Guide (`proxy/README.md`)](proxy/README.md)** — Architecture, `.env` variables, multi-provider routing, and outbound proxy tunnel setup.
- **[User Guide (`docs/src/USAGE.md`)](docs/src/USAGE.md)** — Detailed walkthrough of the UI, Settings configuration, and portable `data/` directory.
- **[Build Guide (`docs/src/BUILD.md`)](docs/src/BUILD.md)** — Instructions for packaging LabMate into Portable and Installer releases for Windows, macOS, and Linux.

---

## License

This project is licensed under the [MIT License](LICENSE).

<div align="right"><a href="#readme-top">Back to top</a></div>
