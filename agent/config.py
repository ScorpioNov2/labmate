"""Configuration persistence and runtime settings shared across modules."""
import json
import os
from typing import Any, Dict

from openai import AsyncOpenAI

from paths import get_config_path


def load_config(defaults: Dict[str, Any]) -> Dict[str, Any]:
    """Read data/config.json and fill missing keys from defaults."""
    path = get_config_path()
    cfg = {}
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
        except Exception:
            cfg = {}
    return {
        "llm": {**defaults["llm"], **(cfg.get("llm") or {})},
        "ssh": {**defaults["ssh"], **(cfg.get("ssh") or {})},
    }


def save_config(cfg: Dict[str, Any]) -> None:
    """Write configuration (NEVER including password) to data/config.json."""
    path = get_config_path()
    with open(path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)


class Settings:
    """Current configuration plus the LLM client built from it."""

    def __init__(self, defaults: Dict[str, Any]):
        self.defaults = defaults
        self._apply(load_config(defaults))

    def update(self, llm: Dict[str, Any], ssh: Dict[str, Any]) -> None:
        """Persist new values (without password) and rebuild the LLM client."""
        cfg = {"llm": llm, "ssh": {k: v for k, v in ssh.items() if k != "password"}}
        save_config(cfg)
        self._apply(cfg)

    def _apply(self, cfg: Dict[str, Any]) -> None:
        self.data = cfg
        self.client = AsyncOpenAI(
            base_url=cfg["llm"]["base_url"],
            api_key=cfg["llm"]["api_key"],
            default_headers={"X-LabMate-Loop": "1"}
        )

    @property
    def default_model(self) -> str:
        return self.data["llm"]["model"]
