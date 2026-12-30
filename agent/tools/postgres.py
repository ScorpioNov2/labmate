"""PostgreSQL tools executed on the remote server through SSH."""
from config import Settings
from ssh import SSHSession
from tools.registry import tool


@tool(
    name="inspect_pg_dump",
    description="Inspect a PostgreSQL .dump file without needing a live database. Can list all tables/schemas OR preview sample rows of a specific table.",
    parameters={
        "type": "object",
        "properties": {
            "dump_path": {
                "type": "string",
                "description": "Path to the .dump file on server (e.g., ~/backups/database.dump)",
            },
            "table_name": {
                "type": "string",
                "description": "Optional. If provided, extracts sample data rows from this exact table name. Leave empty to list all schemas and tables.",
            },
            "limit": {
                "type": "integer",
                "description": "Number of sample lines to return when table_name is set (default 15)",
            },
        },
        "required": ["dump_path"],
    },
)
def inspect_pg_dump(dump_path: str, ssh: SSHSession, table_name: str = "", limit: int = 15) -> str:
    dump_p = dump_path.replace("~", "$HOME")
    table = table_name.strip()
    if not table:
        cmd = f'pg_restore -l "{dump_p}" | grep -E "SCHEMA|TABLE "'
    else:
        cmd = f'pg_restore -f - --data-only -t "{table}" "{dump_p}" | grep -v "^--" | grep -v "^SET " | grep -v "^SELECT " | grep -v "^$" | head -n {int(limit) + 2}'
    return ssh.exec(cmd)


@tool(
    name="run_psql",
    description="Execute SQL queries or .sql files against the remote PostgreSQL database.",
    parameters={
        "type": "object",
        "properties": {
            "sql": {"type": "string", "description": "SQL query string to execute"},
            "dbname": {
                "type": "string",
                "description": "Database name (defaults to the configured default DB if omitted)",
            },
        },
        "required": ["sql"],
    },
    primary_arg="sql",
)
def run_psql(sql: str, ssh: SSHSession, settings: Settings, dbname: str | None = None) -> str:
    ssh_cfg = settings.data["ssh"]
    db = dbname or ssh_cfg["default_db"]
    escaped_sql = sql.replace('"', '\\"')
    cmd = f'psql -h {ssh_cfg["db_host"]} -d {db} -U {ssh_cfg["username"]} -c "{escaped_sql}"'
    return ssh.exec(cmd)
