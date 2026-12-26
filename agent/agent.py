"""Agent loop: communicates with LLM, invokes tools via IoC context, and streams SSE."""
import asyncio
import json
import time
import uuid
from typing import Any, Dict, List

from config import Settings
from ssh import SSHSession
from tools import TOOLS, ToolContext, execute_tool

MAX_STEPS = 100
MAX_TOOL_OUTPUT_CHARS = 12000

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
        "- Zero wasted steps: NEVER start with `ls -la ~/` or step through directories one by one. Locate targets in a single pass (e.g., `find ~ -maxdepth 3 -iname '*target*'`), inspect files immediately, and chain related checks using `&&` or `;`.\n"
        "- Inspect before executing: read scripts or source code before running unfamiliar code to ensure safe execution, valid inputs, and zero destructive side effects.\n"
        "- Root-cause diagnostics: if a build, query, or command fails, analyze the exact stderr/exit code, identify the underlying cause, and verify a clean fix.\n"
        "- Natural communication: before calling a tool, write 1 short, natural sentence in the user's language explaining your next action (avoid robotic or repetitive filler).\n\n"
        "Tooling & environment constraints:\n"
        "- Prefer specialized skills (`inspect_pg_dump`, `run_psql`, `upload_folder`, `download_file`) over raw `run_ssh` whenever applicable.\n"
        "- No sudo privileges: work strictly inside `~/` and bind only to unprivileged ports (> 1024).\n"
        "- Grounded outputs: never fabricate tool logs or outputs; rely strictly on real tool execution and respond clearly in the user's language.\n"
        "- Thorough final summary: after executing tools, provide a clear, structured, and helpful response in the user's language—explain what was found or executed, show relevant outputs/results clearly, and suggest logical next steps.\n"
        "- Tone & helpfulness: maintain a friendly, supportive, senior-engineer tone; never give abrupt or overly terse one-line replies unless explicitly asked."
    )


def format_sse_chunk(content: str, model_name: str, finish_reason=None) -> str:
    chunk = {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model_name,
        "choices": [
            {
                "index": 0,
                "delta": {"content": content} if content else {},
                "finish_reason": finish_reason,
            }
        ],
    }
    return f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"


async def _stream_llm_turn(
    messages: List[Dict[str, Any]],
    model: str,
    settings: Settings,
    use_tools: bool = True,
):
    """Stream a single LLM turn, wrapping reasoning in <details> and assembling tool_calls."""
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
    is_thinking_open = False
    assembled_tool_calls: List[Dict[str, Any]] = []
    idx_to_pos: Dict[int, int] = {}

    async for chunk in stream:
        if not chunk.choices or chunk.choices[0].delta is None:
            continue
        delta = chunk.choices[0].delta

        reasoning_token = getattr(delta, "reasoning_content", None)
        if reasoning_token:
            if not is_thinking_open:
                is_thinking_open = True
                yield ("text", "\n<details open>\n<summary><b>Thinking</b></summary>\n\n```text\n")
            full_reasoning += reasoning_token
            yield ("text", reasoning_token)

        if getattr(delta, "content", None):
            if is_thinking_open:
                is_thinking_open = False
                yield ("text", "\n```\n</details>\n\n")
            token = delta.content
            full_content += token
            yield ("text", token)

        if getattr(delta, "tool_calls", None):
            if is_thinking_open:
                is_thinking_open = False
                yield ("text", "\n```\n</details>\n\n")

            for tc_delta in delta.tool_calls:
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

    if is_thinking_open:
        is_thinking_open = False
        yield ("text", "\n```\n</details>\n\n")

    if not full_content and not assembled_tool_calls and full_reasoning:
        full_content = full_reasoning.strip()
        yield ("text", full_content)

    assistant_msg: Dict[str, Any] = {"role": "assistant"}
    if full_content:
        assistant_msg["content"] = full_content
    if assembled_tool_calls:
        assistant_msg["tool_calls"] = assembled_tool_calls

    yield ("done", assistant_msg)


async def agent_stream(messages: list, model: str, settings: Settings, ssh: SSHSession):
    """Yield SSE chunks for one chat turn with real-time token streaming."""
    if not ssh.is_alive():
        yield format_sse_chunk(SSH_DISCONNECTED_NOTICE, model)
        yield format_sse_chunk("", model, finish_reason="stop")
        yield "data: [DONE]\n\n"
        return

    context = ToolContext(ssh=ssh, settings=settings)
    step = 0
    finished = False
    recent_calls = []

    while step < MAX_STEPS:
        step += 1
        assistant_msg: Dict[str, Any] = {"role": "assistant"}

        async for kind, payload in _stream_llm_turn(messages, model, settings, use_tools=True):
            if kind == "text":
                yield format_sse_chunk(payload, model)
            elif kind == "done":
                assistant_msg = payload

        messages.append(assistant_msg)
        tool_calls = assistant_msg.get("tool_calls") or []

        if tool_calls:
            if assistant_msg.get("content") and not assistant_msg["content"].endswith("\n"):
                yield format_sse_chunk("\n", model)

            for tc in tool_calls:
                fn_name = tc["function"]["name"]
                raw_args = tc["function"]["arguments"] or "{}"
                parse_error = None
                try:
                    fn_args = json.loads(raw_args)
                except json.JSONDecodeError as e:
                    fn_args = {}
                    parse_error = f"JSONDecodeError: {e}. Raw arguments: {raw_args}"

                call_sig = f"{fn_name}:{json.dumps(fn_args, sort_keys=True)}"
                recent_calls.append(call_sig)
                if len(recent_calls) >= 3 and len(set(recent_calls[-3:])) == 1:
                    yield format_sse_chunk(
                        "\n\u26a0\ufe0f *Repeated command detected 3 times. Stopping automatically to summarize.*\n",
                        model,
                    )
                    step = MAX_STEPS
                    break

                if parse_error:
                    tool_output = f"Error parsing arguments: {parse_error}. Please fix JSON and retry."
                else:
                    tool_output = await asyncio.to_thread(execute_tool, fn_name, fn_args, context)

                details_block = (
                    f"\n<details>\n"
                    f"<summary><b>Skill:</b> <code>{fn_name}</code></summary>\n\n"
                    f"**Args:** `{json.dumps(fn_args, ensure_ascii=False)}`\n"
                    f"```text\n{tool_output.strip()}\n```\n"
                    f"</details>\n\n"
                )
                yield format_sse_chunk(details_block, model)

                llm_output = tool_output
                if len(llm_output) > MAX_TOOL_OUTPUT_CHARS:
                    half = MAX_TOOL_OUTPUT_CHARS // 2
                    llm_output = (
                        llm_output[:half]
                        + "\n\n... [TRUNCATED DUE TO LENGTH] ...\n\n"
                        + llm_output[-half:]
                    )

                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc["id"],
                        "content": llm_output,
                    }
                )
        else:
            finished = True
            break

    if not finished:
        messages.append(
            {
                "role": "user",
                "content": "Stop calling tools and summarize the results in the asked language.",
            }
        )
        yield format_sse_chunk("\n", model)
        async for kind, payload in _stream_llm_turn(messages, model, settings, use_tools=False):
            if kind == "text":
                yield format_sse_chunk(payload, model)

    yield format_sse_chunk("", model, finish_reason="stop")
    yield "data: [DONE]\n\n"
