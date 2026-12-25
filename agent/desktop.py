"""Desktop shell: Uvicorn in a background thread, pywebview window on the main thread."""
import asyncio
import ctypes
import os
import socket
import sys
import threading
import time

import uvicorn
import webview

from paths import get_data_dir, get_resource_path

APP_USER_MODEL_ID = "ScorpioNov2.LabMate.Desktop.1"


def _run_api_server(app, host: str, port: int) -> None:
    loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
    config = uvicorn.Config(app, host=host, port=port, log_config=None)
    server = uvicorn.Server(config)
    asyncio.run(server.serve(), loop_factory=loop_factory)


def _wait_for_server(host: str, port: int, timeout: float = 5.0) -> bool:
    """Poll until the local server accepts TCP connections."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.05)
    return False


def _resolve_window_icon() -> str | None:
    """Return platform-appropriate icon path (.ico on Windows, .png on macOS/Linux)."""
    rel_icon = os.path.join("assets", "logo.ico" if sys.platform == "win32" else "logo-256x256.png")
    icon_path = get_resource_path(rel_icon)
    return icon_path if os.path.isfile(icon_path) else None


def run_desktop(app, host: str, port: int, on_close) -> None:
    """Serve `app` and display it in a native desktop window until closed."""
    threading.Thread(target=_run_api_server, args=(app, host, port), daemon=True).start()
    try:
        if sys.platform == "win32":
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_USER_MODEL_ID)

        _wait_for_server(host, port, timeout=5.0)

        webview_storage = os.path.join(get_data_dir(), "webview_profile")
        os.makedirs(webview_storage, exist_ok=True)

        webview.create_window(
            title="LabMate",
            url=f"http://{host}:{port}",
            width=1180,
            height=820,
            min_size=(640, 480),
            background_color="#F6F0E1",
            text_select=True,
        )
        webview.start(
            private_mode=False,
            storage_path=webview_storage,
            icon=_resolve_window_icon(),
        )
    finally:
        on_close()
