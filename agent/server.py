import getpass
import json
import os
import re
import shutil
import tempfile
import posixpath
import time
import uuid
import paramiko
from typing import List, Dict, Any
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from openai import AsyncOpenAI

# --- Configuration ---
SSH_HOST = "example.com"            # Remote SSH server hostname or IP address
SSH_PORT = 22                       # SSH port (default: 22)
SSH_USER = "your_username"          # Your SSH login username
DB_HOST = "localhost"               # PostgreSQL host accessible from the remote server
DEFAULT_DB = "postgres"             # Default PostgreSQL database name

LLM_HOST = "127.0.0.1"
LLM_PORT = 8000
LLM_BASE_URL = f"http://{LLM_HOST}:{LLM_PORT}/v1"
LLM_API_KEY = "sk-no-key"
DEFAULT_MODEL = "qwen3.5-9b"

PROXY_HOST = "127.0.0.1"
PROXY_PORT = 8001

MAX_STEPS = 100
MAX_OUTPUT_CHARS = 4500

# --- Interactive SSH Login ---
print(f"\n[SSH] Connecting to {SSH_USER}@{SSH_HOST}:{SSH_PORT}...")
ssh_password = getpass.getpass("Enter SSH password (input hidden): ")

ssh_client = paramiko.SSHClient()
ssh_client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
ssh_client.connect(SSH_HOST, port=SSH_PORT, username=SSH_USER, password=ssh_password)
sftp_client = ssh_client.open_sftp()
print("[SSH] Connected successfully! All DevOps & DB Skills loaded.\n")

# --- FastAPI & OpenAI Client Setup ---
client = AsyncOpenAI(base_url=LLM_BASE_URL, api_key=LLM_API_KEY)

app = FastAPI()
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- AGENT SKILLS DEFINITION ---
TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "run_ssh",
            "description": "General purpose shell execution on the remote UNIX/Linux/BSD server. Use for navigating, checking processes, running apps, or git.",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "Shell command to run"}
                },
                "required": ["command"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "inspect_pg_dump",
            "description": "Skill to inspect a PostgreSQL .dump file without needing a live database. Can list all tables/schemas OR preview sample rows of a specific table.",
            "parameters": {
                "type": "object",
                "properties": {
                    "dump_path": {"type": "string", "description": "Path to the .dump file on server (e.g., ~/backups/database.dump)"},
                    "table_name": {"type": "string", "description": "Optional. If provided, extracts sample data rows from this exact table name. Leave empty to list all schemas and tables."},
                    "limit": {"type": "integer", "description": "Number of sample lines to return when table_name is set (default 15)"}
                },
                "required": ["dump_path"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "run_psql",
            "description": "Skill to execute SQL queries or .sql files against the remote PostgreSQL database.",
            "parameters": {
                "type": "object",
                "properties": {
                    "sql": {"type": "string", "description": "SQL query string to execute"},
                    "dbname": {"type": "string", "description": f"Database name (defaults to '{DEFAULT_DB}' if omitted)"}
                },
                "required": ["sql"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "upload_folder",
            "description": "Skill to deploy a local Windows file or entire project folder to the remote server. Automatically zips, transfers via SFTP, and extracts on server.",
            "parameters": {
                "type": "object",
                "properties": {
                    "local_path": {"type": "string", "description": "Local Windows file or folder path"},
                    "remote_dir": {"type": "string", "description": "Target directory on server (e.g., ~/my-app)"}
                },
                "required": ["local_path", "remote_dir"]
            }
        }
    },
    {
        "type": "function",
        "function": {
            "name": "download_file",
            "description": "Download remote file to local 'download/' dir. Always report the exact full absolute local path returned.",
            "parameters": {
                "type": "object",
                "properties": {
                    "remote_path": {
                        "type": "string",
                        "description": "Remote file path (supports '~')."
                    },
                    "local_path": {
                        "type": "string",
                        "description": "Optional relative path inside 'download/'. Defaults to remote filename."
                    }
                },
                "required": ["remote_path"]
            }
        }
    }
]

def clean_output(text: str, max_chars: int = MAX_OUTPUT_CHARS) -> str:
    cleaned = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', text)
    if len(cleaned) > max_chars:
        cleaned = cleaned[:1000] + "\n... [OUTPUT TRUNCATED] ...\n" + cleaned[-3500:]
    return cleaned

def exec_remote(cmd: str, timeout: int = 60) -> str:
    stdin, stdout, stderr = ssh_client.exec_command(cmd, timeout=timeout)
    out = clean_output(stdout.read().decode("utf-8", errors="ignore"))
    err = clean_output(stderr.read().decode("utf-8", errors="ignore"))
    code = stdout.channel.recv_exit_status()
    res = f"Exit Code: {code}\n"
    if out.strip():
        res += f"STDOUT:\n{out.strip()}\n"
    if err.strip():
        res += f"STDERR:\n{err.strip()}\n"
    return res

def download_file(args, exec_remote, sftp_client):
    # 1. Resolve remote path (handle '~' using Linux/POSIX path rules)
    raw_remote_p = args.get("remote_path", "").strip()
    if not raw_remote_p:
        return "Error: 'remote_path' cannot be empty."

    home_dir = exec_remote("echo $HOME").split("STDOUT:\n")[-1].strip()
    if raw_remote_p == "~":
        remote_p = home_dir
    elif raw_remote_p.startswith("~/"):
        remote_p = posixpath.join(home_dir, raw_remote_p[2:])
    else:
        remote_p = raw_remote_p

    # 2. Define the strict single destination folder: <workspace>/download
    base_dir = os.path.abspath(os.getcwd())
    download_root = os.path.join(base_dir, "download")

    # 3. Clean up LLM's local_path (default to remote filename if omitted/empty)
    raw_local_p = args.get("local_path", "").strip()
    remote_filename = posixpath.basename(remote_p)

    if not raw_local_p or raw_local_p in (".", "./", ".\\", "~", "~/"):
        if not remote_filename:
            return f"Error: Invalid 'remote_path'. Cannot extract filename from '{remote_p}'."
        clean_rel_p = remote_filename
    else:
        if os.path.isabs(raw_local_p) or raw_local_p.startswith(("/", "\\")):
            return "Error: Access denied. Absolute paths are forbidden. Provide a relative path or filename."

        clean_rel_p = raw_local_p.replace("/", os.sep).replace("\\", os.sep)

        # Strip redundant leading prefixes if LLM passes '~/...', 'download/...', or 'downloads/...'
        parts = [p for p in clean_rel_p.split(os.sep) if p not in ("", ".")]
        while parts and parts[0].lower() in ("~", "download", "downloads"):
            parts.pop(0)

        # If nothing left (e.g. LLM passed "Downloads/"), use remote filename
        if not parts or raw_local_p.endswith(("/", "\\")):
            if not remote_filename:
                return f"Error: Invalid 'remote_path'. Cannot extract filename from '{remote_p}'."
            parts.append(remote_filename)

        clean_rel_p = os.sep.join(parts)

    # 4. Resolve final absolute destination inside <workspace>/download
    abs_local_p = os.path.abspath(os.path.join(download_root, clean_rel_p))

    # 5. Security Guard: Block path traversal ('../') escaping <workspace>/download
    try:
        is_safe = os.path.commonpath([download_root, abs_local_p]) == download_root
    except ValueError:
        is_safe = False

    if not is_safe or abs_local_p == download_root:
        return f"Error: Access denied. Destination path must stay inside '{download_root}'."

    # 6. Prevent overwriting an existing directory with a file
    if os.path.isdir(abs_local_p):
        if not remote_filename:
            return f"Error: Destination '{abs_local_p}' is a directory and no valid filename was found."
        abs_local_p = os.path.join(abs_local_p, remote_filename)

    # 7. Create 'download' folder (and subfolders if any) and execute SFTP download
    try:
        os.makedirs(os.path.dirname(abs_local_p), exist_ok=True)
        sftp_client.get(remote_p, abs_local_p)
    except FileNotFoundError:
        return f"Error: Remote file not found at '{remote_p}'. Verify the remote path and try again."
    except PermissionError:
        return f"Error: Permission denied when accessing remote file or writing to '{abs_local_p}'."
    except Exception as e:
        return f"Error: Failed to download file ({type(e).__name__}: {str(e)})."

    # 8. Return the full absolute path
    return f"Downloaded successfully: {remote_p} -> {abs_local_p}"

def execute_skill(name: str, args: dict) -> str:
    try:
        if name == "run_ssh":
            return exec_remote(args["command"])

        elif name == "inspect_pg_dump":
            dump_p = args["dump_path"].replace("~", "$HOME")
            table = args.get("table_name", "").strip()
            limit = int(args.get("limit", 15))
            if not table:
                cmd = f'pg_restore -l "{dump_p}" | grep -E "SCHEMA|TABLE "'
            else:
                cmd = f'pg_restore -f - --data-only -t "{table}" "{dump_p}" | grep -v "^--" | grep -v "^SET " | grep -v "^SELECT " | grep -v "^$" | head -n {limit + 2}'
            return exec_remote(cmd)

        elif name == "run_psql":
            db = args.get("dbname", DEFAULT_DB)
            sql = args["sql"].replace('"', '\\"')
            cmd = f'psql -h {DB_HOST} -d {db} -U {SSH_USER} -c "{sql}"'
            return exec_remote(cmd)

        elif name == "upload_folder":
            local_p = os.path.normpath(args["local_path"])
            remote_dir = args["remote_dir"].replace("~", "$HOME")
            home_dir = exec_remote("echo $HOME").split("STDOUT:\n")[-1].strip()
            if os.path.isfile(local_p):
                exec_remote(f'mkdir -p "{remote_dir}"')
                remote_file = f"{args['remote_dir'].rstrip('/')}/{os.path.basename(local_p)}"
                sftp_target = remote_file.replace("~", home_dir)
                sftp_client.put(local_p, sftp_target)
                return f"Uploaded single file: {local_p} -> {sftp_target}"
            elif os.path.isdir(local_p):
                tmp_zip = os.path.join(tempfile.gettempdir(), f"deploy_{uuid.uuid4().hex[:8]}")
                zip_path = shutil.make_archive(tmp_zip, 'zip', local_p)
                remote_zip = f"{home_dir}/_tmp_deploy.zip"
                sftp_client.put(zip_path, remote_zip)
                os.remove(zip_path)
                out = exec_remote(f'mkdir -p "{remote_dir}" && unzip -o "{remote_zip}" -d "{remote_dir}" && rm -f "{remote_zip}"')
                return f"Deployed folder {local_p} -> {remote_dir}\n{out}"
            return f"Error: Local path not found: {local_p}"

        elif name == "download_file":
            return download_file(args, exec_remote, sftp_client)

        return f"Error: Unknown skill '{name}'"
    except Exception as e:
        return f"Skill Execution Error: {str(e)}"

class ChatRequest(BaseModel):
    model: str = ""
    messages: List[Dict[str, Any]]
    stream: bool = False

def format_sse_chunk(content: str, model_name: str, finish_reason=None):
    chunk = {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model_name,
        "choices": [{"index": 0, "delta": {"content": content} if content else {}, "finish_reason": finish_reason}]
    }
    return f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"

@app.post("/v1/chat/completions")
async def chat_completions(req: ChatRequest):
    model_to_use = req.model if req.model else DEFAULT_MODEL
    messages = list(req.messages)

    system_prompt = (
        f"You are an intelligent DevOps & Database Assistant connected to {SSH_HOST} (UNIX/Linux/BSD OS, user: {SSH_USER}). "
        "Combine multiple short shell checks into 1–2 compound commands (using '&&' or ';') instead of making 10–20 separate tool calls. "
        "Prefer using specialized skills (`inspect_pg_dump`, `run_psql`, `upload_folder`, `download_file`) over raw `run_ssh` whenever applicable. "
        "Note: you do not have sudo privileges; work inside ~/ and use unprivileged ports (> 1024). "
        "Do NOT fake or manually write tool execution logs in your text response; only invoke real tool calls when needed. "
        "Always write your explanations and final response in asked language."
    )
    if messages and messages[0].get("role") == "system":
        messages[0]["content"] = system_prompt
    else:
        messages.insert(0, {"role": "system", "content": system_prompt})

    async def agent_stream():
        step = 0
        finished = False
        recent_calls = []

        while step < MAX_STEPS:
            step += 1
            response = await client.chat.completions.create(
                model=model_to_use,
                messages=messages,
                tools=TOOLS,
                tool_choice="auto"
            )
            msg = response.choices[0].message
            messages.append(msg.model_dump(exclude_none=True))

            if msg.content:
                yield format_sse_chunk(msg.content + "\n", model_to_use)

            if msg.tool_calls:
                for tc in msg.tool_calls:
                    fn_name = tc.function.name
                    fn_args = json.loads(tc.function.arguments)

                    call_sig = f"{fn_name}:{json.dumps(fn_args, sort_keys=True)}"
                    recent_calls.append(call_sig)
                    if len(recent_calls) >= 3 and len(set(recent_calls[-3:])) == 1:
                        yield format_sse_chunk("\n⚠️ *Repeated command detected 3 times. Stopping automatically to summarize.*\n", model_to_use)
                        step = MAX_STEPS
                        break

                    tool_output = execute_skill(fn_name, fn_args)
                    details_block = (
                        f"\n<details>\n"
                        f"<summary><b>Skill:</b> <code>{fn_name}</code></summary>\n\n"
                        f"**Args:** `{json.dumps(fn_args, ensure_ascii=False)}`\n"
                        f"```text\n{tool_output.strip()}\n```\n"
                        f"</details>\n\n"
                    )
                    yield format_sse_chunk(details_block, model_to_use)

                    messages.append({
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": tool_output
                    })
            else:
                finished = True
                break

        if not finished:
            messages.append({
                "role": "user",
                "content": "Stop calling tools and summarize the results in the asked language."
            })
            final_res = await client.chat.completions.create(model=model_to_use, messages=messages)
            if final_res.choices[0].message.content:
                yield format_sse_chunk("\n" + final_res.choices[0].message.content, model_to_use)

        yield format_sse_chunk("", model_to_use, finish_reason="stop")
        yield "data: [DONE]\n\n"

    if req.stream:
        return StreamingResponse(agent_stream(), media_type="text/event-stream")
    else:
        full_text = ""
        async for chunk_str in agent_stream():
            if chunk_str.startswith("data: {"):
                data = json.loads(chunk_str[6:])
                full_text += data["choices"][0]["delta"].get("content", "")
        return {
            "id": f"chatcmpl-{uuid.uuid4().hex}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model_to_use,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": full_text}, "finish_reason": "stop"}]
        }

if __name__ == "__main__":
    import asyncio
    import sys
    import uvicorn

    loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None

    config = uvicorn.Config(app, host=PROXY_HOST, port=PROXY_PORT)
    server = uvicorn.Server(config)

    try:
        asyncio.run(server.serve(), loop_factory=loop_factory)
    except KeyboardInterrupt:
        print("\r\033[1;31mSTOP\033[0m:     Server stopped. Goodbye!")
