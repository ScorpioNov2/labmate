"""Agent loop: communicates with LLM, invokes tools via IoC context, and streams SSE."""
import asyncio
import json
import re
import time
import uuid
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple

from config import Settings
from ssh import SSHSession
from tools import TOOLS, ToolContext, execute_tool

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
        "- Zero wasted steps: NEVER start with `ls -la ~/` or step through directories one by one. Locate targets in a single pass (e.g., `find ~ -maxdepth 3 -iname '*target*'`), inspect files immediately, and chain related checks using `&&` or `;`.\n"
        "- Inspect before executing: read scripts or source code before running unfamiliar code to ensure safe execution, valid inputs, and zero destructive side effects.\n"
        "- Root-cause diagnostics: if a build, query, or command fails, analyze the exact stderr/exit code, identify the underlying cause, and verify a clean fix.\n"
        "- Natural communication: before calling a tool, write 1 short, natural sentence in the user's language explaining your next action (avoid robotic or repetitive filler).\n"
        "- Markdown formatting: when quoting content that contains backticks (`) or tildes (~), always wrap the outer code block in 6 tilde fences (~~~~~~).\n\n"
        "Tooling & environment constraints:\n"
        "- Prefer specialized skills (`inspect_pg_dump`, `run_psql`, `upload_folder`, `download_file`) over raw `run_ssh` whenever applicable.\n"
        "- No sudo privileges: work strictly inside `~/` and bind only to unprivileged ports (> 1024).\n"
        "- Grounded outputs: never fabricate tool logs or outputs; rely strictly on real tool execution and respond clearly in the user's language.\n"
        "- Thorough final summary: after executing tools, provide a clear, structured, and helpful response in the user's language—explain what was found or executed, show relevant outputs/results clearly, and suggest logical next steps.\n"
        "- Tone & helpfulness: maintain a friendly, supportive, senior-engineer tone; never give abrupt or overly terse one-line replies unless explicitly asked."
    )


def format_sse_chunk(content: str, model_name: str, finish_reason: Optional[str] = None) -> str:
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


def _get_safe_fence(text: str) -> str:
    # Ensure outer fence exceeds any inner backtick run to prevent premature block closure
    matches = re.findall(r"`{3,}", text)
    max_len = max((len(m) for m in matches), default=2)
    return "`" * (max_len + 1)


def _render_details_block(summary_html: str, body_text: str, args_json: str = "") -> str:
    cleaned_body = body_text.strip() or "(empty)"
    fence = _get_safe_fence(cleaned_body)

    header_section = ""
    if args_json.strip():
        # Keep code span single-line and pad with spaces per CommonMark Section 6.1
        safe_args = args_json.strip().replace("\r", "").replace("\n", "\\n")
        args_fence = _get_safe_fence(safe_args)
        header_section = f"**Args:** {args_fence} {safe_args} {args_fence}\n\n"

    # Blank lines around <details> and </details> are required by CommonMark HTML Block Type 6
    return (
        f"\n\n<details>\n"
        f"<summary>{summary_html}</summary>\n\n"
        f"{header_section}"
        f"{fence}text\n"
        f"{cleaned_body}\n"
        f"{fence}\n\n"
        f"</details>\n\n"
    )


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
    is_thinking_open = False
    assembled_tool_calls: List[Dict[str, Any]] = []
    idx_to_pos: Dict[int, int] = {}

    def close_thinking_if_open() -> Optional[str]:
        nonlocal is_thinking_open
        if not is_thinking_open:
            return None
        is_thinking_open = False
        return "\n````\n\n</details>\n\n"

    try:
        async for chunk in stream:
            if not chunk.choices or chunk.choices[0].delta is None:
                continue
            delta = chunk.choices[0].delta

            reasoning_token = getattr(delta, "reasoning_content", None)
            if reasoning_token:
                if not is_thinking_open:
                    is_thinking_open = True
                    yield ("text", "\n\n<details open>\n<summary><b>Thinking</b></summary>\n\n````text\n")
                # Neutralize 4-backtick sequences so live reasoning cannot close the outer fence early
                safe_reasoning = reasoning_token.replace("````", "''''")
                full_reasoning += safe_reasoning
                yield ("text", safe_reasoning)

            content_token = getattr(delta, "content", None)
            if content_token:
                closing_tag = close_thinking_if_open()
                if closing_tag:
                    yield ("text", closing_tag)
                full_content += content_token
                yield ("text", content_token)

            tool_call_deltas = getattr(delta, "tool_calls", None)
            if tool_call_deltas:
                closing_tag = close_thinking_if_open()
                if closing_tag:
                    yield ("text", closing_tag)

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
        if hasattr(stream, "close"):
            await stream.close()

    closing_tag = close_thinking_if_open()
    if closing_tag:
        yield ("text", closing_tag)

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
    context = ToolContext(ssh=ssh, settings=settings)
    step = 0
    finished = False
    recent_calls: List[str] = []

    try:
        while step < MAX_STEPS:
            step += 1
            assistant_msg: Dict[str, Any] = {"role": "assistant"}

            async for kind, payload in _stream_llm_turn(conversation, model, settings, use_tools=True):
                if kind == "text":
                    yield format_sse_chunk(payload, model)
                elif kind == "done":
                    assistant_msg = payload

            conversation.append(assistant_msg)
            tool_calls = assistant_msg.get("tool_calls") or []

            if not tool_calls:
                finished = True
                break

            if assistant_msg.get("content") and not assistant_msg["content"].endswith("\n"):
                yield format_sse_chunk("\n", model)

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
                    yield format_sse_chunk(
                        f"\n\u26a0\ufe0f *Repeated command detected {REPEAT_THRESHOLD} times. "
                        "Stopping automatically to summarize.*\n",
                        model,
                    )
                    # Fulfill remaining tool_call_ids to keep message history valid for the summary turn
                    for remaining_tc in tool_calls[idx:]:
                        conversation.append(
                            {
                                "role": "tool",
                                "tool_call_id": remaining_tc["id"],
                                "content": "Execution aborted: identical tool call repeated too many times.",
                            }
                        )
                    loop_aborted = True
                    break

                if parse_error:
                    tool_output = f"Error parsing arguments: {parse_error}. Please fix JSON and retry."
                else:
                    tool_output = await _run_tool_safely(fn_name, fn_args, context)

                details_block = _render_details_block(
                    summary_html=f"<b>Skill:</b> <code>{fn_name}</code>",
                    body_text=tool_output,
                    args_json=json.dumps(fn_args, ensure_ascii=False),
                )
                yield format_sse_chunk(details_block, model)

                conversation.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc["id"],
                        "content": _truncate_output(tool_output),
                    }
                )

            if loop_aborted:
                break

        if not finished:
            conversation.append(
                {
                    "role": "user",
                    "content": "Stop calling tools and summarize the results in the asked language.",
                }
            )
            yield format_sse_chunk("\n", model)
            async for kind, payload in _stream_llm_turn(conversation, model, settings, use_tools=False):
                if kind == "text":
                    yield format_sse_chunk(payload, model)

        yield format_sse_chunk("", model, finish_reason="stop")
        yield "data: [DONE]\n\n"
    except (asyncio.CancelledError, GeneratorExit):
        # Abort any running remote SSH command immediately without disconnecting SSH
        ssh.abort()
        raise
