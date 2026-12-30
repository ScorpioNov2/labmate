"""IoC container and @tool decorator registry."""
import importlib
import inspect
import pkgutil
from typing import Any, Callable, Dict, List, Optional


class ToolContext:
    """Dependency container holding runtime services injected into tools."""

    def __init__(self, **services: Any):
        self._services = services

    def resolve(self, name: str) -> Any:
        if name not in self._services:
            raise KeyError(f"Service '{name}' is not registered in ToolContext.")
        return self._services[name]


class ToolRegistry:
    """Central registry that collects @tool handlers and dispatches LLM tool calls."""

    def __init__(self) -> None:
        self._schemas: List[Dict[str, Any]] = []
        self._handlers: Dict[str, Callable[..., str]] = {}
        self._primary_args: Dict[str, Optional[str]] = {}

    def register(
        self,
        name: str,
        description: str,
        parameters: Dict[str, Any],
        handler: Callable[..., str],
        requires_ssh: bool = True,
        primary_arg: Optional[str] = None,
    ) -> None:
        if name in self._handlers:
            raise ValueError(f"Duplicate tool registration: '{name}'")
        self._schemas.append(
            {
                "type": "function",
                "function": {
                    "name": name,
                    "description": description,
                    "parameters": parameters,
                },
            }
        )
        self._handlers[name] = handler
        self._primary_args[name] = primary_arg
        setattr(handler, "_tool_requires_ssh", requires_ssh)

    def get_primary_arg(self, name: str) -> Optional[str]:
        return self._primary_args.get(name)

    @property
    def schemas(self) -> List[Dict[str, Any]]:
        return list(self._schemas)

    def auto_discover(self, package_name: str, package_path: List[str]) -> None:
        """Dynamically import all modules in the tools package to trigger @tool decorators."""
        for _, module_name, is_pkg in pkgutil.iter_modules(package_path):
            if not is_pkg and not module_name.startswith("_") and module_name != "registry":
                importlib.import_module(f"{package_name}.{module_name}")

    def execute(self, name: str, args: Dict[str, Any], context: ToolContext) -> str:
        """Resolve dependencies from ToolContext and invoke the target tool."""
        try:
            handler = self._handlers.get(name)
            if handler is None:
                return f"Error: Unknown tool '{name}'"

            if getattr(handler, "_tool_requires_ssh", True):
                ssh = context.resolve("ssh")
                if not ssh.is_alive():
                    return (
                        "Error: SSH connection is not active. "
                        "Ask the user to open Settings and reconnect (SSH: DISCONNECTED)."
                    )

            sig = inspect.signature(handler)
            call_kwargs: Dict[str, Any] = {}
            for param_name, param in sig.parameters.items():
                if param_name == "args":
                    call_kwargs["args"] = args
                elif param_name in context._services:
                    call_kwargs[param_name] = context.resolve(param_name)
                elif param_name in args:
                    call_kwargs[param_name] = args[param_name]
                elif param.default is inspect.Parameter.empty:
                    return f"Error: Missing required argument '{param_name}' for tool '{name}'."

            return handler(**call_kwargs)
        except Exception as e:
            return f"Tool Execution Error: {str(e)}"


registry = ToolRegistry()


def tool(
    name: str,
    description: str,
    parameters: Dict[str, Any],
    requires_ssh: bool = True,
    primary_arg: Optional[str] = None,
) -> Callable[[Callable[..., str]], Callable[..., str]]:
    def decorator(func: Callable[..., str]) -> Callable[..., str]:
        registry.register(
            name=name,
            description=description,
            parameters=parameters,
            handler=func,
            requires_ssh=requires_ssh,
            primary_arg=primary_arg,
        )
        return func

    return decorator
