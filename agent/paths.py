"""Resource and data paths (portable: dev mode / PyInstaller frozen)."""
import os
import sys

AGENT_DIR = os.path.dirname(os.path.abspath(__file__))


def get_resource_path(relative_path: str) -> str:
    """Resolve embedded resource path in frozen app (chatbox/) or repo root in dev mode."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        base_path = sys._MEIPASS
    else:
        base_path = os.path.dirname(AGENT_DIR)
    return os.path.join(base_path, relative_path)


def get_data_dir() -> str:
    """Return writable data/ directory (adjacent to executable, or ~/.local/share/LabMate if read-only)."""
    if getattr(sys, "frozen", False):
        app_root = os.path.dirname(sys.executable)
        # If installed system-wide on Linux/macOS (e.g., /opt/labmate), store user data in ~/.local/share/LabMate
        if sys.platform != "win32" and app_root.startswith(("/opt/", "/usr/", "/Applications/")):
            data_dir = os.path.join(os.path.expanduser("~"), ".local", "share", "LabMate")
        else:
            data_dir = os.path.join(app_root, "data")
    else:
        data_dir = os.path.join(AGENT_DIR, "data")
    os.makedirs(data_dir, exist_ok=True)
    return data_dir


def get_config_path() -> str:
    return os.path.join(get_data_dir(), "config.json")
