"""FastAPI application: config/connect routes, OpenAI-compatible chat route, and static UI."""
import json
import time
import uuid
from typing import Any, Dict, List, AsyncGenerator

import paramiko
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from agent import agent_stream, build_system_prompt, format_sse_chunk
from config import Settings
from paths import get_resource_path
from ssh import SSHSession


class ChatRequest(BaseModel):
    model: str = ""
    messages: List[Dict[str, Any]]
    stream: bool = False


class ConnectRequest(BaseModel):
    llm: Dict[str, Any] = {}
    ssh: Dict[str, Any] = {}


def create_app(settings: Settings, ssh: SSHSession) -> FastAPI:
    app = FastAPI()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.get("/api/config")
    async def api_config():
        """Return current configuration (excluding password) and SSH connection status."""
        llm_cfg = settings.data["llm"]
        ssh_cfg = settings.data["ssh"]
        return {
            "llm": {key: llm_cfg[key] for key in ("base_url", "api_key", "model")},
            "ssh": {key: ssh_cfg[key] for key in ("host", "port", "username", "db_host", "default_db")},
            "status": {"ssh_connected": ssh.is_alive()},
        }

    @app.post("/api/connect")
    async def api_connect(req: ConnectRequest):
        """Save configuration, update LLM client, and (re)connect SSH + SFTP."""
        llm = {**settings.defaults["llm"], **(req.llm or {})}
        ssh_in = {**settings.defaults["ssh"], **(req.ssh or {})}

        host = str(ssh_in.get("host", "")).strip()
        username = str(ssh_in.get("username", "")).strip()
        password = str(ssh_in.get("password", "")).strip()
        try:
            port = int(ssh_in.get("port", 22))
        except (TypeError, ValueError):
            port = 22

        if not host or not username:
            return {"ok": False, "error": "SSH host and username are required."}

        ssh.close()
        settings.update(llm, ssh_in)

        try:
            ssh.connect(host, port, username, password, timeout=10)
        except paramiko.AuthenticationException:
            return {"ok": False, "error": f"Authentication failed for '{username}' on {host}."}
        except TimeoutError:
            return {"ok": False, "error": f"Connection timed out after 10s ({host}:{port})."}
        except Exception as e:
            return {"ok": False, "error": f"{type(e).__name__}: {str(e)}"}
        return {"ok": True, "message": f"Connected to {username}@{host}:{port}"}

    @app.post("/v1/chat/completions")
    async def chat_completions(body: ChatRequest, request: Request):
        if request.headers.get("X-LabMate-Loop") == "1":
            err_msg = (
                "\u274c **Configuration Error** — LLM `Base URL` points back to LabMate's own proxy. "
                "Open **Settings** and point it to your actual LLM server (e.g., `http://127.0.0.1:8000/v1`)."
            )
            if body.stream:
                async def _err_stream():
                    yield format_sse_chunk(err_msg, body.model or settings.default_model)
                    yield format_sse_chunk("", body.model or settings.default_model, finish_reason="stop")
                    yield "data: [DONE]\n\n"
                return StreamingResponse(_err_stream(), media_type="text/event-stream")
            raise HTTPException(status_code=400, detail=err_msg)

        model_to_use = body.model if body.model else settings.default_model
        messages = list(body.messages)

        ssh_cfg = settings.data["ssh"]
        system_prompt = build_system_prompt(ssh_cfg["host"], ssh_cfg["username"])
        if messages and messages[0].get("role") == "system":
            messages[0]["content"] = system_prompt
        else:
            messages.insert(0, {"role": "system", "content": system_prompt})

        stream = agent_stream(messages, model_to_use, settings, ssh)
        if body.stream:
            async def _disconnect_aware_stream() -> AsyncGenerator[str, None]:
                try:
                    async for chunk in stream:
                        if await request.is_disconnected():
                            break
                        yield chunk
                finally:
                    # Force generator cleanup immediately on client disconnect
                    await stream.aclose()

            return StreamingResponse(
                _disconnect_aware_stream(),
                media_type="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "X-Accel-Buffering": "no",  # Disable reverse-proxy buffering for real-time SSE
                },
            )

        full_text = ""
        async for chunk_str in stream:
            if chunk_str.startswith("data: {"):
                data = json.loads(chunk_str[6:])
                full_text += data["choices"][0]["delta"].get("content", "")
        return {
            "id": f"chatcmpl-{uuid.uuid4().hex}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model_to_use,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": full_text},
                    "finish_reason": "stop",
                }
            ],
        }

    # Mount chatbox/ UI at root "/" — MUST be placed AFTER API routes
    app.mount("/", StaticFiles(directory=get_resource_path("chatbox"), html=True), name="chatbox")
    return app
