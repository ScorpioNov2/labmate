"""LabMate entry point: default configuration and application wiring."""
import os
import sys

# Redirect stdout/stderr before third-party imports when frozen with --noconsole
if sys.stdout is None:
    sys.stdout = open(os.devnull, "w")
if sys.stderr is None:
    sys.stderr = open(os.devnull, "w")

from api import create_app
from config import Settings
from desktop import run_desktop
from ssh import SSHSession

PROXY_HOST = "127.0.0.1"
PROXY_PORT = 8001

# Public repository placeholders — real values are configured via Settings UI
DEFAULT_CONFIG = {
    "llm": {
        "base_url": "http://127.0.0.1:8000/v1",
        "api_key": "sk-no-key",
        "model": "qwen3.5-9b",
    },
    "ssh": {
        "host": "example.com",
        "port": 22,
        "username": "your_username",
        "db_host": "localhost",
        "default_db": "postgres",
    },
}

settings = Settings(DEFAULT_CONFIG)
ssh_session = SSHSession()
app = create_app(settings, ssh_session)


def main() -> None:
    run_desktop(app, PROXY_HOST, PROXY_PORT, on_close=ssh_session.close)


if __name__ == "__main__":
    main()
