"""Agent tools package: auto-discovers @tool modules and exposes the IoC dispatcher."""
from tools import postgres, shell, skills, transfer  # Explicit imports ensure PyInstaller bundles built-in tools
from tools.registry import ToolContext, registry, tool

registry.auto_discover(__name__, __path__)

TOOLS = registry.schemas


def execute_tool(name: str, args: dict, context: ToolContext) -> str:
    return registry.execute(name, args, context)


__all__ = ["TOOLS", "ToolContext", "execute_tool", "registry", "tool"]
