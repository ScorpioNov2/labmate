"""File transfer tools: upload (deploy) and download over SFTP."""
import os
import posixpath
import shutil
import tempfile
import uuid

from paths import get_data_dir
from ssh import SSHSession
from tools.registry import tool


@tool(
    name="upload_folder",
    description="Deploy a local Windows file or entire project folder to the remote server. Automatically zips, transfers via SFTP, and extracts on server.",
    parameters={
        "type": "object",
        "properties": {
            "local_path": {"type": "string", "description": "Local Windows file or folder path"},
            "remote_dir": {"type": "string", "description": "Target directory on server (e.g., ~/my-app)"},
        },
        "required": ["local_path", "remote_dir"],
    },
)
def upload_folder(local_path: str, remote_dir: str, ssh: SSHSession) -> str:
    local_p = os.path.normpath(local_path)
    target_dir = remote_dir.replace("~", "$HOME")
    home_dir = ssh.home_dir()
    if os.path.isfile(local_p):
        ssh.exec(f'mkdir -p "{target_dir}"')
        remote_file = f"{remote_dir.rstrip('/')}/{os.path.basename(local_p)}"
        sftp_target = remote_file.replace("~", home_dir)
        ssh.sftp.put(local_p, sftp_target)
        return f"Uploaded single file: {local_p} -> {sftp_target}"
    elif os.path.isdir(local_p):
        tmp_zip = os.path.join(tempfile.gettempdir(), f"deploy_{uuid.uuid4().hex[:8]}")
        zip_path = shutil.make_archive(tmp_zip, "zip", local_p)
        remote_zip = f"{home_dir}/_tmp_deploy.zip"
        ssh.sftp.put(zip_path, remote_zip)
        os.remove(zip_path)
        out = ssh.exec(f'mkdir -p "{target_dir}" && unzip -o "{remote_zip}" -d "{target_dir}" && rm -f "{remote_zip}"')
        return f"Deployed folder {local_p} -> {target_dir}\n{out}"
    return f"Error: Local path not found: {local_p}"


@tool(
    name="download_file",
    description="Download remote file to local 'data/download/' dir. Always report the exact full absolute local path returned.",
    parameters={
        "type": "object",
        "properties": {
            "remote_path": {"type": "string", "description": "Remote file path (supports '~')."},
            "local_path": {
                "type": "string",
                "description": "Optional relative path inside 'download/'. Defaults to remote filename.",
            },
        },
        "required": ["remote_path"],
    },
)
def download_file(remote_path: str, ssh: SSHSession, local_path: str = "") -> str:
    raw_remote_p = remote_path.strip()
    if not raw_remote_p:
        return "Error: 'remote_path' cannot be empty."

    home_dir = ssh.home_dir()
    if raw_remote_p == "~":
        remote_p = home_dir
    elif raw_remote_p.startswith("~/"):
        remote_p = posixpath.join(home_dir, raw_remote_p[2:])
    else:
        remote_p = raw_remote_p

    download_root = os.path.join(get_data_dir(), "download")
    raw_local_p = local_path.strip()
    remote_filename = posixpath.basename(remote_p)

    if not raw_local_p or raw_local_p in (".", "./", ".\\", "~", "~/"):
        if not remote_filename:
            return f"Error: Invalid 'remote_path'. Cannot extract filename from '{remote_p}'."
        clean_rel_p = remote_filename
    else:
        if os.path.isabs(raw_local_p) or raw_local_p.startswith(("/", "\\")):
            return "Error: Access denied. Absolute paths are forbidden. Provide a relative path or filename."

        clean_rel_p = raw_local_p.replace("/", os.sep).replace("\\", os.sep)
        parts = [p for p in clean_rel_p.split(os.sep) if p not in ("", ".")]
        while parts and parts[0].lower() in ("~", "download", "downloads"):
            parts.pop(0)

        if not parts or raw_local_p.endswith(("/", "\\")):
            if not remote_filename:
                return f"Error: Invalid 'remote_path'. Cannot extract filename from '{remote_p}'."
            parts.append(remote_filename)

        clean_rel_p = os.sep.join(parts)

    abs_local_p = os.path.abspath(os.path.join(download_root, clean_rel_p))

    try:
        is_safe = os.path.commonpath([download_root, abs_local_p]) == download_root
    except ValueError:
        is_safe = False

    if not is_safe or abs_local_p == download_root:
        return f"Error: Access denied. Destination path must stay inside '{download_root}'."

    if os.path.isdir(abs_local_p):
        if not remote_filename:
            return f"Error: Destination '{abs_local_p}' is a directory and no valid filename was found."
        abs_local_p = os.path.join(abs_local_p, remote_filename)

    tmp_local_p = f"{abs_local_p}.{uuid.uuid4().hex[:6]}.tmp"

    try:
        os.makedirs(os.path.dirname(abs_local_p), exist_ok=True)
        ch = ssh.sftp.get_channel() if ssh.sftp is not None else None
        if ch is None or ch.closed or not ch.active:
            ssh.sftp = ssh.client.open_sftp()

        remote_stat = ssh.sftp.stat(remote_p)
        ssh.sftp.get(remote_p, tmp_local_p)

        if not os.path.isfile(tmp_local_p):
            return f"Error: SFTP transfer finished but no file was written to '{tmp_local_p}'."

        local_size = os.path.getsize(tmp_local_p)
        if remote_stat.st_size is not None and remote_stat.st_size > 0 and local_size != remote_stat.st_size:
            return (
                f"Error: Incomplete download for '{remote_p}' "
                f"(expected {remote_stat.st_size} bytes, got {local_size} bytes)."
            )

        os.replace(tmp_local_p, abs_local_p)
    except FileNotFoundError:
        return f"Error: Remote file not found at '{remote_p}'. Verify the remote path and try again."
    except PermissionError:
        return f"Error: Permission denied when accessing remote file or writing to '{abs_local_p}'."
    except Exception as e:
        return f"Error: Failed to download file ({type(e).__name__}: {str(e)})."
    finally:
        if os.path.exists(tmp_local_p):
            try:
                os.remove(tmp_local_p)
            except OSError:
                pass

    return (
        f"Downloaded ({local_size:,} B)\n"
        f"  from: {remote_p}\n"
        f"  to:   {abs_local_p}"
    )
