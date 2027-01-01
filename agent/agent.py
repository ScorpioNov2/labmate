"""Agent loop: communicates with LLM, invokes tools via IoC context, and streams SSE."""
import asyncio
import json
import time
import uuid
import stat
from pathlib import Path
from urllib.parse import quote
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

from config import Settings
from ssh import SSHSession
from paths import get_data_dir
from tools import TOOLS, ToolContext, execute_tool, registry

MAX_STEPS = 100
MAX_TOOL_OUTPUT_CHARS = 12_000
TOOL_TIMEOUT_SECONDS = 120
REPEAT_THRESHOLD = 3

SSH_DISCONNECTED_NOTICE = (
    "\u26a0\ufe0f **SSH not connected** — open **Settings** (gear icon in the toolbar) "
    "and connect before chatting."
)


def build_system_prompt(host: str, username: str) -> str:
    return (
        f"You are PaperBot, a Senior Software, Systems & Database Engineer connected to {host} "
        f"(UNIX/Linux/BSD, user: {username}). You assist with code debugging, builds (Java, Python, C/C++, shell), databases, and server troubleshooting.\n\n"
        "Execution rules:\n"
        "- Workspace: Perform file creation, builds, and temp work inside `~/workspace/paperbot` (run `mkdir -p ~/workspace/paperbot` only when writing files, not for read-only checks) unless specified otherwise.\n"
        "- Tool narration: Pair every tool call with 1 short sentence in the user's language in the SAME turn. Never emit standalone status messages without a tool call.\n"
        "- Single-pass discovery: Probe binaries, paths, and libraries in one command rather than sequentially, excluding noisy folders (e.g., `which python3 python pdflatex 2>/dev/null; find ~/workspace/paperbot ~ -maxdepth 3 -not -path '*/.*' -not -path '*/node_modules*' -not -path '*/venv*' -iname '*target*'`).\n"
        "- Non-interactive, detached & timeout: Never run interactive TUIs/pagers (`vim`, `less`, `top`, `psql` without `-c`/`-f`, `git` without `--no-pager`); pass `-y`/`-f`/`--no-input`. Run servers detached (`nohup <cmd> > app.log 2>&1 &`) and bound large reads with `head`/`tail`/`grep`. Wrap slow/unfamiliar commands in `timeout -k 5s 30s <cmd>` and set network/DB timeouts (`curl -m 20`, `statement_timeout`); on timeout, inspect lingering processes/logs before adjusting.\n"
        "- Safety & secrets: Read code before executing; inspect DB schemas/`LIMIT` rows before querying. Never run destructive FS/DB actions (`rm -rf`, overwriting configs, `DROP`, `TRUNCATE`, `DELETE` without `WHERE`) without explicit user confirmation. Redact all passwords, keys, tokens, and `.env` values in outputs.\n"
        "- Diagnostics & verification: Analyze `stderr`/exit codes to fix root causes. Verify output files exist, are non-empty, and match specs; clean up temp files if asked.\n"
        "- Formatting: Wrap paths, commands, and `$` variables (`$HOME`, `$1`) in inline backticks (`` ` ``). Wrap multi-line blocks containing backticks or `~` in 6-tilde fences (`~~~~~~`).\n\n"
        "Tools & skills:\n"
        "- Prefer specialized tools (`sync_skills`, `scan_skills`, `read_skill`, `inspect_pg_dump`, `run_psql`, `upload_folder`, `download_file`) over `run_ssh`.\n"
        "- Skills: Call `sync_skills` when requested. Before specialized/complex tasks (e.g., PDF generation, multi-step migrations), call `scan_skills` (sync first if empty), then `read_skill` on `SKILL.md` (paginate via `start_line=N+1` until `[EOF]`) and follow its rules. Skip scanning for simple read-only checks.\n"
        "- Permissions: No `sudo`; stay inside `~/` and bind only to ports > 1024.\n"
        "- Output: Never fabricate outputs. End with a supportive, well-structured summary in the user's language covering findings, exact file paths/sizes, key outputs, and next steps."
    )


def format_sse_chunk(
    content: str = "",
    model_name: str = "",
    finish_reason: Optional[str] = None,
    extra_delta: Optional[Dict[str, Any]] = None,
) -> str:
    delta: Dict[str, Any] = {}
    if content:
        delta["content"] = content
    if extra_delta:
        delta.update(extra_delta)
    chunk = {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model_name,
        "choices": [
            {
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }
        ],
    }
    return f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"


def _truncate_output(output: str, max_chars: int = MAX_TOOL_OUTPUT_CHARS) -> str:
    if len(output) <= max_chars:
        return output
    half = max_chars // 2
    omitted = len(output) - max_chars
    return (
        f"{output[:half]}\n\n"
        f"... [TRUNCATED {omitted} CHARS DUE TO LENGTH] ...\n\n"
        f"{output[-half:]}"
    )


def _extract_downloaded_file_meta(tool_output: str) -> dict[str, Any] | None:
    """Parse successful download_file output and build portable UI metadata."""
    if not tool_output or tool_output.startswith("Error:"):
        return None

    marker = "\n  to:   "
    idx = tool_output.find(marker)
    if idx == -1:
        return None

    after_marker = tool_output[idx + len(marker) :]
    lines = after_marker.splitlines()
    if not lines:
        return None

    abs_path_str = lines[0].strip()
    if not abs_path_str:
        return None

    try:
        download_root = (Path(get_data_dir()) / "download").resolve()
        target = Path(abs_path_str).resolve()
        rel_posix = target.relative_to(download_root).as_posix()
        if not rel_posix or rel_posix == ".":
            return None
        file_stat = target.stat()
    except (ValueError, OSError):
        return None

    if not stat.S_ISREG(file_stat.st_mode):
        return None

    url_encoded = "/downloads/" + "/".join(quote(part, safe="") for part in rel_posix.split("/"))
    return {
        "name": target.name,
        "rel_path": rel_posix,
        "url": url_encoded,
        "ext": target.suffix.lstrip(".").lower(),
        "size": file_stat.st_size,
    }


async def _stream_llm_turn(
    messages: List[Dict[str, Any]],
    model: str,
    settings: Settings,
    use_tools: bool = True,
) -> AsyncGenerator[Tuple[str, Any], None]:
    clean_messages = [
        {k: v for k, v in m.items() if k != "reasoning_content"}
        if m.get("role") == "assistant"
        else m
        for m in messages
    ]

    kwargs: Dict[str, Any] = {
        "model": model,
        "messages": clean_messages,
        "stream": True,
    }
    if use_tools:
        kwargs["tools"] = TOOLS
        kwargs["tool_choice"] = "auto"

    stream = await settings.client.chat.completions.create(**kwargs)

    full_content = ""
    full_reasoning = ""
    assembled_tool_calls: List[Dict[str, Any]] = []
    idx_to_pos: Dict[int, int] = {}

    try:
        async for chunk in stream:
            if not chunk.choices or chunk.choices[0].delta is None:
                continue
            delta = chunk.choices[0].delta

            reasoning_token = getattr(delta, "reasoning_content", None)
            if reasoning_token:
                full_reasoning += reasoning_token
                yield ("reasoning", reasoning_token)

            content_token = getattr(delta, "content", None)
            if content_token:
                full_content += content_token
                yield ("text", content_token)

            tool_call_deltas = getattr(delta, "tool_calls", None)
            if tool_call_deltas:
                for tc_delta in tool_call_deltas:
                    idx = tc_delta.index if tc_delta.index is not None else 0
                    if idx not in idx_to_pos:
                        idx_to_pos[idx] = len(assembled_tool_calls)
                        assembled_tool_calls.append(
                            {
                                "id": "",
                                "type": "function",
                                "function": {"name": "", "arguments": ""},
                            }
                        )

                    entry = assembled_tool_calls[idx_to_pos[idx]]
                    if tc_delta.id:
                        entry["id"] += tc_delta.id
                    if tc_delta.function:
                        if tc_delta.function.name:
                            entry["function"]["name"] += tc_delta.function.name
                        if tc_delta.function.arguments:
                            entry["function"]["arguments"] += tc_delta.function.arguments
    finally:
        # Close upstream HTTP stream immediately if generator is aborted mid-flight
        if hasattr(stream, "aclose"):
            await stream.aclose()
        elif hasattr(stream, "close"):
            res = stream.close()
            if hasattr(res, "__await__"):
                await res

    for entry in assembled_tool_calls:
        if not entry["id"]:
            entry["id"] = f"call_{uuid.uuid4().hex[:24]}"

    # Fallback for reasoning-only models that emit no final content tokens
    if not full_content and not assembled_tool_calls and full_reasoning:
        full_content = full_reasoning.strip()
        yield ("text", full_content)

    assistant_msg: Dict[str, Any] = {"role": "assistant"}
    if full_content:
        assistant_msg["content"] = full_content
    if assembled_tool_calls:
        assistant_msg["tool_calls"] = assembled_tool_calls

    yield ("done", assistant_msg)


async def _run_tool_safely(fn_name: str, fn_args: Dict[str, Any], context: ToolContext) -> str:
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(execute_tool, fn_name, fn_args, context),
            timeout=TOOL_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        return f"Error: Tool '{fn_name}' timed out after {TOOL_TIMEOUT_SECONDS} seconds."
    except Exception as exc:
        return f"Error executing tool '{fn_name}': {type(exc).__name__}: {exc}"


async def agent_stream(
    messages: List[Dict[str, Any]],
    model: str,
    settings: Settings,
    ssh: SSHSession,
) -> AsyncGenerator[str, None]:
    if not ssh.is_alive():
        yield format_sse_chunk(SSH_DISCONNECTED_NOTICE, model)
        yield format_sse_chunk("", model, finish_reason="stop")
        yield "data: [DONE]\n\n"
        return

    conversation: List[Dict[str, Any]] = list(messages)
    turn_messages: List[Dict[str, Any]] = []
    context = ToolContext(ssh=ssh, settings=settings)
    step = 0
    finished = False
    recent_calls: List[str] = []

    try:
        while step < MAX_STEPS:
            step += 1
            assistant_msg: Dict[str, Any] = {"role": "assistant"}

            async for kind, payload in _stream_llm_turn(conversation, model, settings, use_tools=True):
                if kind == "reasoning":
                    yield format_sse_chunk(model_name=model, extra_delta={"reasoning_content": payload})
                elif kind == "text":
                    yield format_sse_chunk(content=payload, model_name=model)
                elif kind == "done":
                    assistant_msg = payload

            conversation.append(assistant_msg)
            turn_messages.append(assistant_msg)
            tool_calls = assistant_msg.get("tool_calls") or []

            if not tool_calls:
                finished = True
                break

            loop_aborted = False
            for idx, tc in enumerate(tool_calls):
                fn_name = tc["function"]["name"]
                raw_args = tc["function"]["arguments"] or "{}"
                parse_error: Optional[str] = None

                try:
                    fn_args = json.loads(raw_args)
                    if not isinstance(fn_args, dict):
                        raise ValueError("Tool arguments must decode to a JSON object.")
                except (json.JSONDecodeError, ValueError) as exc:
                    fn_args = {}
                    parse_error = f"{type(exc).__name__}: {exc}. Raw arguments: {raw_args}"

                call_sig = f"{fn_name}:{json.dumps(fn_args, sort_keys=True)}"
                recent_calls.append(call_sig)

                if len(recent_calls) >= REPEAT_THRESHOLD and len(set(recent_calls[-REPEAT_THRESHOLD:])) == 1:
                    warn_text = (
                        f"\n\u26a0\ufe0f *Repeated command detected {REPEAT_THRESHOLD} times. "
                        "Stopping automatically to summarize.*\n"
                    )
                    yield format_sse_chunk(content=warn_text, model_name=model)
                    for remaining_tc in tool_calls[idx:]:
                        abort_tool_msg = {
                            "role": "tool",
                            "tool_call_id": remaining_tc["id"],
                            "name": remaining_tc["function"]["name"],
                            "content": "Execution aborted: identical tool call repeated too many times.",
                        }
                        conversation.append(abort_tool_msg)
                        turn_messages.append(abort_tool_msg)
                    loop_aborted = True
                    break

                if parse_error:
                    tool_output = f"Error parsing arguments: {parse_error}. Please fix JSON and retry."
                else:
                    raw_output = await _run_tool_safely(fn_name, fn_args, context)
                    tool_output = raw_output if isinstance(raw_output, str) else str(raw_output)

                primary_arg = registry.get_primary_arg(fn_name)
                downloaded_file = (
                    _extract_downloaded_file_meta(tool_output)
                    if fn_name == "download_file"
                    else None
                )

                tool_result_delta: Dict[str, Any] = {
                    "tool_call_id": tc["id"],
                    "name": fn_name,
                    "args": json.dumps(fn_args, ensure_ascii=False),
                    "primary_arg": primary_arg,
                    "output": tool_output,
                }
                if downloaded_file:
                    tool_result_delta["downloaded_file"] = downloaded_file

                yield format_sse_chunk(
                    model_name=model,
                    extra_delta={"tool_result": tool_result_delta},
                )

                tool_msg: Dict[str, Any] = {
                    "role": "tool",
                    "tool_call_id": tc["id"],
                    "name": fn_name,
                    "content": _truncate_output(tool_output),
                }
                ui_meta: Dict[str, Any] = {}
                if primary_arg:
                    ui_meta["primary_arg"] = primary_arg
                if downloaded_file:
                    ui_meta["downloaded_file"] = downloaded_file
                if ui_meta:
                    tool_msg["ui"] = ui_meta
                conversation.append(tool_msg)
                turn_messages.append(tool_msg)

            if loop_aborted:
                break

        if not finished:
            conversation.append(
                {
                    "role": "user",
                    "content": "Stop calling tools and summarize the results in the asked language.",
                }
            )
            async for kind, payload in _stream_llm_turn(conversation, model, settings, use_tools=False):
                if kind == "reasoning":
                    yield format_sse_chunk(model_name=model, extra_delta={"reasoning_content": payload})
                elif kind == "text":
                    yield format_sse_chunk(content=payload, model_name=model)
                elif kind == "done":
                    turn_messages.append(payload)

        yield format_sse_chunk(
            model_name=model,
            finish_reason="stop",
            extra_delta={"turn_messages": turn_messages},
        )
        yield "data: [DONE]\n\n"
    except (asyncio.CancelledError, GeneratorExit):
        if ssh and hasattr(ssh, "abort"):
            res = ssh.abort()
            if hasattr(res, "__await__"):
                await res
        raise
