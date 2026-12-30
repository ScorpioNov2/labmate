"""General remote shell execution tool."""
from ssh import SSHSession
from tools.registry import tool


@tool(
    name="run_ssh",
    description="General purpose shell execution on the remote UNIX/Linux/BSD server. Use for navigating, checking processes, running apps, or git.",
    parameters={
        "type": "object",
        "properties": {
            "command": {"type": "string", "description": "Shell command to run"},
        },
        "required": ["command"],
    },
    primary_arg="command",
)
def run_ssh(command: str, ssh: SSHSession) -> str:
    return ssh.exec(command)
