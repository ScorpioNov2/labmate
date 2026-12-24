<div align="center"><a name="readme-top"></a>

<img src="assets/logo.svg" width="116" height="116" alt="LabMate Logo" />

# LabMate

**Your Local AI Partner for Remote SSH Servers**

Jot your task down in plain language — LabMate runs shell commands, transfers files, inspects databases, and automates deployments on your remote server locally.

[Overview](#overview--objectives) · [Architecture](#architecture) · [Features](#key-features) · [Built-in Tools](#built-in-tools) · [Quick Start](#quick-start)

[![Python](https://img.shields.io/badge/Python-3.11+-E25B3A?style=flat&logo=python&logoColor=white)](https://python.org)
[![uv](https://img.shields.io/badge/uv-package%20manager-F4C944?style=flat&logo=astral&logoColor=1A1A1A)](https://astral.sh)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115+-1A1A1A?style=flat&logo=fastapi&logoColor=FBF7EE)](https://fastapi.tiangolo.com)
[![llama.cpp](https://img.shields.io/badge/llama.cpp-Local%20LLM-E25B3A?style=flat)](https://github.com/ggml-org/llama.cpp)
[![Paramiko](https://img.shields.io/badge/SSH%20%2F%20SFTP-Paramiko-1A1A1A?style=flat&logo=linux&logoColor=FBF7EE)](https://www.paramiko.org)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-psql%20%2F%20pg__restore-E25B3A?style=flat&logo=postgresql&logoColor=white)](https://www.postgresql.org)
[![Frontend](https://img.shields.io/badge/UI-Vanilla%20HTML%2FJS-F4C944?style=flat&logo=html5&logoColor=1A1A1A)](#3-launch-chatbox-ui-chatbox)
[![License: MIT](https://img.shields.io/badge/License-MIT-1A1A1A?style=flat)](LICENSE)

</div>

<details>
<summary><kbd>Table of contents</kbd></summary>

- [Overview & Objectives](#overview--objectives)
- [Architecture](#architecture)
- [Key Features](#key-features)
- [Built-in Tools](#built-in-tools)
- [Quick Start](#quick-start)
  - [1. Configure & Launch Local LLM (`llm/`)](#1-configure--launch-local-llm-llm)
  - [2. Configure & Start Agent Proxy (`agent/`)](#2-configure--start-agent-proxy-agent)
  - [3. Launch Chatbox UI (`chatbox/`)](#3-launch-chatbox-ui-chatbox)
- [Example Prompts](#example-prompts)
- [License](#license)

</details>

<br/>

## Overview & Objectives

**LabMate** pairs a lightweight, paper-inspired chat interface with local Large Language Models (`llama.cpp`) to control remote UNIX/Linux/BSD servers over SSH. Instead of manually running repetitive shell commands or transferring files over SFTP, you simply describe your goal in plain language.

- **100% Local & Private:** Powered by local GGUF models via `llama.cpp` — no external cloud APIs or third-party data sharing required.
- **Interactive SSH Session:** Prompts for your SSH password once at startup and maintains a persistent, secure Paramiko/SFTP connection.
- **Real-Time Observability:** Streams every tool call, command argument, exit code, and `STDOUT`/`STDERR` output inside clean collapsible blocks right in the chat UI.

---

## Architecture

`labmate` is organized into three decoupled, lightweight modules:

```text
labmate/
├── assets/
│   └── logo.svg            # Brand logo
├── agent/                  # FastAPI OpenAI-compatible proxy & SSH/SFTP tool executor
│   ├── .gitignore
│   ├── .python-version
│   ├── main.py
│   ├── pyproject.toml
│   ├── server.py
│   └── uv.lock
├── chatbox/                # Zero-build Paper-style Web UI rendering SSE & tool logs
│   └── index.html
├── llm/                    # Local LLM inference server launcher (llama.cpp)
│   └── run_llm.bat
├── LICENSE                 # MIT License
└── README.md
```

1. **`llm/` (Port `8000`):** Runs `llama-server` with `--jinja` tool-calling support enabled.
2. **`agent/` (Port `8001`):** Acts as an intelligent middleware proxy. It intercepts chat completions, injects operational system context, executes real SSH/SFTP actions on the remote host, and formats execution logs for the UI.
3. **`chatbox/`:** A standalone browser UI (`index.html`) with chat history, thinking toggle, and live Markdown/tool-log rendering.

---

## Key Features

<table>
  <tr>
    <td width="50%" valign="top">
      <b>One-Command Folder Deployment</b><br/>
      Automatically archives local project directories into <code>.zip</code>, transfers via SFTP, and unpacks directly into your target remote directory.
    </td>
    <td width="50%" valign="top">
      <b>Autonomous Shell Execution</b><br/>
      Executes remote commands, inspects environments, installs user-space packages, and launches background services automatically.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Loop & Safety Guardrails</b><br/>
      Built-in circuit breaker automatically detects and halts execution if an identical command repeats 3 times, preventing runaway loops.
    </td>
    <td width="50%" valign="top">
      <b>Isolated Environment</b><br/>
      Managed cleanly with <code>uv</code> — zero global package pollution, reproducible lockfile, and instant teardown.
    </td>
  </tr>
</table>

---

## Built-in Tools

| Tool Name | Purpose |
| :--- | :--- |
| `run_ssh` | Executes shell commands on the remote server for environment checks, process management, and service startup. |
| `upload_folder` | Compresses a local file or directory into `.zip`, uploads via SFTP, and extracts it on the remote host. |
| `download_file` | Downloads logs, configs, or generated artifacts from the remote server to your local machine. |
| `inspect_pg_dump` | Parses PostgreSQL custom `.dump` files using `pg_restore` to list schemas/tables or preview sample rows. |
| `run_psql` | Executes SQL queries directly against a remote PostgreSQL database using `psql`. |

---

## Quick Start

### Prerequisites
- **Local Machine** with GPU/CPU capable of running `llama.cpp`
- **[uv](https://astral.sh)** installed (`pip install uv` or via system package manager)
- SSH access to a **remote UNIX/Linux/BSD server**

### 1. Configure & Launch Local LLM (`llm/`)
Open `llm/run_llm.bat`, update `LLAMA_DIR` and `MODELS_DIR` to match your local setup, uncomment your preferred `.gguf` model, and run:
```bat
cd llm
run_llm.bat
```
*The inference server will listen on `http://127.0.0.1:8000`.*

### 2. Start Agent Proxy (`agent/`)
Open `agent/server.py`, configure your remote SSH variables (`SSH_HOST`, `SSH_PORT`, `SSH_USER`), then sync dependencies and launch the proxy:
```powershell
cd agent
uv sync
uv run python server.py
```
*Enter your SSH password when prompted. The Agent Proxy will listen on `http://127.0.0.1:8001`.*

### 3. Launch Chatbox UI (`chatbox/`)
Open `chatbox/index.html` in any modern browser, verify the API endpoint points to `http://127.0.0.1:8001`, and start assigning tasks.

---

## Example Prompts

- *"Check system resources, running processes, and open ports on the remote server."*
- *"Deploy my local project folder `C:\path\to\project` to `~/my-app` on the server and start it on port `8085`."*
- *"Download the application log file `~/my-app/app.log` to `C:\path\to\logs\app.log`."*

---

## License

This project is licensed under the [MIT License](LICENSE).

<div align="right"><a href="#readme-top">Back to top</a></div>
