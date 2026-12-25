"""Alias entry point: `uv run python main.py` behaves identically to `server.py`."""
from server import main

if __name__ == "__main__":
    main()
