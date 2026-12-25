"""Agent loop: communicates with LLM, invokes tools via IoC context, and streams SSE."""
import json
import time
import uuid

from config import Settings
from ssh import SSHSession
from tools import TOOLS, ToolContext, execute_tool

MAX_STEPS = 100

SSH_DISCONNECTED_NOTICE = (
    "⚠️ **SSH not connected** — open **Settings** (gear icon in the toolbar) "
    "and connect before chatting."
)


def build_system_prompt(host: str, username: str) -> str:
    return (
        f"You are an intelligent DevOps & Database Assistant connected to {host} "
        f"(UNIX/Linux/BSD OS, user: {username}). "
        "Combine multiple short shell checks into 1–2 compound commands (using '&&' or ';') instead of making 10–20 separate tool calls. "
        "Prefer using specialized skills (`inspect_pg_dump`, `run_psql`, `upload_folder`, `download_file`) over raw `run_ssh` whenever applicable. "
        "Note: you do not have sudo privileges; work inside ~/ and use unprivileged ports (> 1024). "
        "Do NOT fake or manually write tool execution logs in your text response; only invoke real tool calls when needed. "
        "Always write your explanations and final response in asked language."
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


async def agent_stream(messages: list, model: str, settings: Settings, ssh: SSHSession):
    """Yield SSE chunks for one chat turn."""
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
        response = await settings.client.chat.completions.create(
            model=model,
            messages=messages,
            tools=TOOLS,
            tool_choice="auto",
        )
        msg = response.choices[0].message
        messages.append(msg.model_dump(exclude_none=True))

        if msg.content:
            yield format_sse_chunk(msg.content + "\n", model)

        if msg.tool_calls:
            for tc in msg.tool_calls:
                fn_name = tc.function.name
                fn_args = json.loads(tc.function.arguments)

                call_sig = f"{fn_name}:{json.dumps(fn_args, sort_keys=True)}"
                recent_calls.append(call_sig)
                if len(recent_calls) >= 3 and len(set(recent_calls[-3:])) == 1:
                    yield format_sse_chunk(
                        "\n⚠️ *Repeated command detected 3 times. Stopping automatically to summarize.*\n",
                        model,
                    )
                    step = MAX_STEPS
                    break

                tool_output = execute_tool(fn_name, fn_args, context)
                details_block = (
                    f"\n<details>\n"
                    f"<summary><b>Skill:</b> <code>{fn_name}</code></summary>\n\n"
                    f"**Args:** `{json.dumps(fn_args, ensure_ascii=False)}`\n"
                    f"```text\n{tool_output.strip()}\n```\n"
                    f"</details>\n\n"
                )
                yield format_sse_chunk(details_block, model)

                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": tool_output,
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
        final_res = await settings.client.chat.completions.create(model=model, messages=messages)
        if final_res.choices[0].message.content:
            yield format_sse_chunk("\n" + final_res.choices[0].message.content, model)

    yield format_sse_chunk("", model, finish_reason="stop")
    yield "data: [DONE]\n\n"
