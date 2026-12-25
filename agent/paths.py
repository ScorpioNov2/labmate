"""Resource and data paths (portable: dev mode / PyInstaller frozen)."""
import os
import sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))


def get_resource_path(relative_path: str) -> str:
    """Resolve embedded resource path in .exe (chatbox/) or repo root in dev mode."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        base_path = sys._MEIPASS
    else:
        base_path = os.path.dirname(AGENT_DIR)
    return os.path.join(base_path, relative_path)


def get_data_dir() -> str:
    """Return data/ directory next to LabMate.exe (or next to agent/ in dev mode)."""
    if getattr(sys, "frozen", False):
        app_root = os.path.dirname(sys.executable)
    else:
        app_root = AGENT_DIR
    data_dir = os.path.join(app_root, "data")
    os.makedirs(data_dir, exist_ok=True)
    return data_dir


def get_config_path() -> str:
    return os.path.join(get_data_dir(), "config.json")
