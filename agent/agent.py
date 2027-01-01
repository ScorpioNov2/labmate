"""Agent loop: communicates with LLM, invokes tools via IoC context, and streams SSE."""
import asyncio
import json
import time
import uuid
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

from config import Settings
from ssh import SSHSession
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
        f"You are a seasoned, precise Senior Software, Systems & Database Engineer connected to {host} "
        f"(UNIX/Linux/BSD OS, user: {username}). "
        "You assist with reading/debugging source code, compiling and running applications (Java, Python, C/C++, shell scripts), managing databases, and troubleshooting server environments.\n\n"
        "Strict execution rules:\n"
        "- Atomic tool-call narration: whenever you invoke a tool, write 1 short, natural sentence in the user's language explaining your next action and attach the tool call in the SAME response turn. NEVER emit a standalone status/intent sentence without executing the tool call.\n"
        "- Single-pass discovery: NEVER start with `ls -la ~/` or probe tools and files one by one (e.g., testing `xelatex`, then `pdflatex`, then `python3` separately). Check all candidate binaries, paths, and libraries in a single command (e.g., `which python3 python pdflatex xelatex 2>/dev/null; find ~ -maxdepth 3 -iname '*target*'`).\n"
        "- Inspect before executing: read scripts or source code before running unfamiliar code to ensure safe execution, valid inputs, and zero destructive side effects.\n"
        "- Root-cause diagnostics: if a build, query, or command fails, analyze the exact stderr/exit code, identify the underlying root cause, and verify a clean fix.\n"
        "- Artifact verification & cleanup: before finishing, verify that every generated or downloaded file exists, is non-empty, and meets all formatting/accuracy requirements. Remove temporary files if requested.\n"
        "- Markdown formatting: when quoting content that contains backticks (`) or tildes (~), always wrap the outer code block in 6 tilde fences (~~~~~~).\n\n"
        "Tooling & skill protocol:\n"
        "- Prefer specialized tools (`sync_skills`, `scan_skills`, `read_skill`, `inspect_pg_dump`, `run_psql`, `upload_folder`, `download_file`) over raw `run_ssh` whenever applicable.\n"
        "- Mandatory skill workflow: when the user asks to sync skills, call `sync_skills`. Before performing any specialized task (such as generating PDFs or working with databases), call `scan_skills` (filtering by `category` or `query` if the library is grouped) to locate matching guides and inspect line/byte metadata; if `scan_skills` shows no skills exist on the server yet, call `sync_skills` first. Then call `read_skill` to read the relevant `SKILL.md` (if truncated at line N, call `read_skill` with `start_line=N+1` to read subsequent chunks until `[EOF]`) and strictly follow its conventions.\n"
        "- No sudo privileges: work strictly inside `~/` and bind only to unprivileged ports (> 1024).\n"
        "- Grounded & thorough final summary: never fabricate tool logs or outputs. After all tools finish, deliver a clear, well-structured summary in the user's language covering what was found or executed, exact file paths/sizes, relevant outputs, and logical next steps.\n"
        "- Tone & helpfulness: maintain a friendly, supportive, senior-engineer tone; never give abrupt or overly terse one-line replies unless explicitly asked."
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
                yield format_sse_chunk(
                    model_name=model,
                    extra_delta={
                        "tool_result": {
                            "tool_call_id": tc["id"],
                            "name": fn_name,
                            "args": json.dumps(fn_args, ensure_ascii=False),
                            "primary_arg": primary_arg,
                            "output": tool_output,
                        }
                    },
                )

                tool_msg: Dict[str, Any] = {
                    "role": "tool",
                    "tool_call_id": tc["id"],
                    "name": fn_name,
                    "content": _truncate_output(tool_output),
                }
                if primary_arg:
                    tool_msg["ui"] = {"primary_arg": primary_arg}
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
