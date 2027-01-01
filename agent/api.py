"""FastAPI application: config/connect routes, OpenAI-compatible chat route, and static UI."""
import os
import sys
import json
import time
import uuid
import shutil
import subprocess
from pathlib import Path
from typing import Any, Dict, List, AsyncGenerator

import paramiko
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from agent import agent_stream, build_system_prompt, format_sse_chunk
from config import Settings
from paths import get_resource_path, get_data_dir
from ssh import SSHSession


class ChatRequest(BaseModel):
    model: str = ""
    messages: List[Dict[str, Any]]
    stream: bool = False


class ConnectRequest(BaseModel):
    llm: Dict[str, Any] = {}
    ssh: Dict[str, Any] = {}


class OpenDownloadRequest(BaseModel):
    rel_path: str
    reveal_in_folder: bool = False


def _get_download_root() -> Path:
    root = Path(get_data_dir()) / "download"
    root.mkdir(parents=True, exist_ok=True)
    return root.resolve()


def _resolve_safe_download_path(rel_path: str, download_root: Path | None = None) -> Path:
    root = download_root or _get_download_root()
    clean_rel = str(rel_path or "").strip().replace("\\", "/")

    if (
        not clean_rel
        or clean_rel.startswith("/")
        or ":" in clean_rel
        or ".." in clean_rel.split("/")
    ):
        raise HTTPException(status_code=400, detail="Invalid file path.")

    target = (root / clean_rel).resolve()

    try:
        target.relative_to(root)
    except ValueError:
        raise HTTPException(status_code=403, detail="Path traversal blocked.")

    if target == root or target.is_dir():
        raise HTTPException(status_code=400, detail="Directory target not allowed.")

    return target


def _reveal_in_file_manager(target: Path) -> None:
    target = target.resolve()

    if sys.platform == "win32":
        try:
            import ctypes
            import time
            from ctypes import wintypes

            ole32 = ctypes.WinDLL("ole32")
            shell32 = ctypes.WinDLL("shell32")
            user32 = ctypes.WinDLL("user32")
            kernel32 = ctypes.WinDLL("kernel32")

            ole32.CoInitialize.argtypes = [wintypes.LPVOID]
            ole32.CoInitialize.restype = ctypes.HRESULT
            ole32.CoUninitialize.argtypes = []
            ole32.CoUninitialize.restype = None

            shell32.ILCreateFromPathW.argtypes = [wintypes.LPCWSTR]
            shell32.ILCreateFromPathW.restype = wintypes.LPVOID
            shell32.SHOpenFolderAndSelectItems.argtypes = [
                wintypes.LPVOID,
                wintypes.UINT,
                wintypes.LPVOID,
                wintypes.DWORD,
            ]
            shell32.SHOpenFolderAndSelectItems.restype = ctypes.HRESULT
            shell32.ILFree.argtypes = [wintypes.LPVOID]
            shell32.ILFree.restype = None

            WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
            user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
            user32.EnumWindows.restype = wintypes.BOOL
            user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
            user32.GetClassNameW.restype = ctypes.c_int
            user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
            user32.GetWindowTextW.restype = ctypes.c_int
            user32.IsWindowVisible.argtypes = [wintypes.HWND]
            user32.IsWindowVisible.restype = wintypes.BOOL
            user32.AllowSetForegroundWindow.argtypes = [wintypes.DWORD]
            user32.AllowSetForegroundWindow.restype = wintypes.BOOL
            user32.GetForegroundWindow.argtypes = []
            user32.GetForegroundWindow.restype = wintypes.HWND
            user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
            user32.GetWindowThreadProcessId.restype = wintypes.DWORD
            user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
            user32.AttachThreadInput.restype = wintypes.BOOL
            user32.IsIconic.argtypes = [wintypes.HWND]
            user32.IsIconic.restype = wintypes.BOOL
            user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
            user32.ShowWindow.restype = wintypes.BOOL
            user32.SetForegroundWindow.argtypes = [wintypes.HWND]
            user32.SetForegroundWindow.restype = wintypes.BOOL
            user32.BringWindowToTop.argtypes = [wintypes.HWND]
            user32.BringWindowToTop.restype = wintypes.BOOL
            kernel32.GetCurrentThreadId.argtypes = []
            kernel32.GetCurrentThreadId.restype = wintypes.DWORD

            def _get_explorer_windows() -> list[tuple[int, str]]:
                items: list[tuple[int, str]] = []
                cls_buf = ctypes.create_unicode_buffer(64)
                txt_buf = ctypes.create_unicode_buffer(512)

                def _cb(hwnd: int, _lp: int) -> bool:
                    if user32.IsWindowVisible(hwnd):
                        user32.GetClassNameW(hwnd, cls_buf, 64)
                        if cls_buf.value == "CabinetWClass":
                            user32.GetWindowTextW(hwnd, txt_buf, 512)
                            items.append((hwnd, txt_buf.value))
                    return True

                user32.EnumWindows(WNDENUMPROC(_cb), 0)
                return items

            before_hwnds = {h for h, _ in _get_explorer_windows()}
            folder_name = target.parent.name.lower()

            user32.AllowSetForegroundWindow(0xFFFFFFFF)

            hr = ole32.CoInitialize(None)
            com_initialized = hr >= 0
            opened = False
            try:
                pidl = shell32.ILCreateFromPathW(str(target))
                if pidl:
                    try:
                        res = shell32.SHOpenFolderAndSelectItems(pidl, 0, None, 0)
                        opened = res >= 0
                    finally:
                        shell32.ILFree(pidl)
            finally:
                if com_initialized:
                    ole32.CoUninitialize()

            if not opened:
                subprocess.Popen(["explorer", f"/select,{target}"])

            # Match either a newly spawned Explorer window OR one whose active tab title matches the target folder
            hwnd_target = None
            deadline = time.monotonic() + 1.2
            while time.monotonic() < deadline:
                time.sleep(0.04)
                current = _get_explorer_windows()
                new_ones = [h for h, _ in current if h not in before_hwnds]
                if new_ones:
                    hwnd_target = new_ones[0]
                    break
                title_matches = [h for h, title in current if folder_name and folder_name in title.lower()]
                if title_matches:
                    hwnd_target = title_matches[0]
                    break

            if hwnd_target:
                if user32.IsIconic(hwnd_target):
                    user32.ShowWindow(hwnd_target, 9)  # SW_RESTORE

                fg_hwnd = user32.GetForegroundWindow()
                fg_tid = user32.GetWindowThreadProcessId(fg_hwnd, None) if fg_hwnd else 0
                cur_tid = kernel32.GetCurrentThreadId()
                attached = bool(fg_tid and fg_tid != cur_tid and user32.AttachThreadInput(cur_tid, fg_tid, True))
                try:
                    user32.BringWindowToTop(hwnd_target)
                    user32.SetForegroundWindow(hwnd_target)
                finally:
                    if attached:
                        user32.AttachThreadInput(cur_tid, fg_tid, False)
            return
        except Exception:
            pass
        subprocess.Popen(["explorer", f"/select,{target}"])

    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(target)])

    else:
        if shutil.which("dbus-send"):
            try:
                startup_id = os.environ.get("DESKTOP_STARTUP_ID", "")
                res = subprocess.run(
                    [
                        "dbus-send",
                        "--session",
                        "--print-reply",
                        "--dest=org.freedesktop.FileManager1",
                        "/org/freedesktop/FileManager1",
                        "org.freedesktop.FileManager1.ShowItems",
                        f"array:string:{target.as_uri()}",
                        f"string:{startup_id}",
                    ],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                )
                if res.returncode == 0:
                    return
            except Exception:
                pass

        for fm in ("dolphin", "thunar", "nemo", "nautilus"):
            if shutil.which(fm):
                args = [fm, "--select", str(target)] if fm in ("dolphin", "nautilus") else [fm, str(target)]
                subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return

        subprocess.Popen(["xdg-open", str(target.parent)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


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

    # Mount BEFORE app.mount("/", StaticFiles(...))
    download_dir = _get_download_root()
    app.mount("/downloads", StaticFiles(directory=str(download_dir)), name="downloads")

    @app.post("/api/downloads/check")
    def check_downloaded_files(paths: list[str]):
        download_root = _get_download_root()
        status_map: dict[str, bool] = {}

        for p in paths:
            try:
                target = _resolve_safe_download_path(p, download_root=download_root)
                status_map[p] = target.is_file()
            except HTTPException:
                status_map[p] = False

        return {"exists": status_map}


    @app.post("/api/downloads/open")
    def open_downloaded_file(req: OpenDownloadRequest):
        target = _resolve_safe_download_path(req.rel_path)

        if not target.is_file():
            raise HTTPException(status_code=404, detail=f"File not found: {target}")

        try:
            if req.reveal_in_folder:
                _reveal_in_file_manager(target)
            else:
                if sys.platform == "win32":
                    import ctypes
                    from ctypes import wintypes

                    shell32 = ctypes.WinDLL("shell32")
                    shell32.ShellExecuteW.argtypes = [
                        wintypes.HWND,
                        wintypes.LPCWSTR,
                        wintypes.LPCWSTR,
                        wintypes.LPCWSTR,
                        wintypes.LPCWSTR,
                        ctypes.c_int,
                    ]
                    shell32.ShellExecuteW.restype = wintypes.HINSTANCE

                    # SW_SHOWNORMAL (1) activates and displays the target application window
                    res = shell32.ShellExecuteW(
                        None,
                        "open",
                        str(target),
                        None,
                        str(target.parent),
                        1,
                    )
                    if not res or res <= 32:
                        os.startfile(str(target))
                elif sys.platform == "darwin":
                    subprocess.Popen(["open", str(target)])
                else:
                    subprocess.Popen(
                        ["xdg-open", str(target)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                    )
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"Failed to open file: {exc}")

        return {"ok": True}

    # Mount chatbox/ UI at root "/" — MUST be placed AFTER API routes
    app.mount("/", StaticFiles(directory=get_resource_path("chatbox"), html=True), name="chatbox")
    return app
