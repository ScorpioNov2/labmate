"""SSH/SFTP session management and remote command execution."""
import re
import threading

import paramiko

MAX_OUTPUT_CHARS = 4500


def clean_output(text: str, max_chars: int = MAX_OUTPUT_CHARS) -> str:
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    if len(cleaned) > max_chars:
        cleaned = cleaned[:1000] + "\n... [OUTPUT TRUNCATED] ...\n" + cleaned[-3500:]
    return cleaned


class SSHSession:
    """Single SSH + SFTP connection. Starts disconnected so startup never blocks."""

    def __init__(self):
        self.client = None
        self.sftp = None
        self._active_channel = None
        self._lock = threading.Lock()

    def is_alive(self) -> bool:
        """Check if SSH transport is active."""
        try:
            return (
                self.client is not None
                and self.client.get_transport() is not None
                and self.client.get_transport().is_active()
            )
        except Exception:
            return False

    def connect(self, host: str, port: int, username: str, password: str, timeout: int = 10) -> None:
        """Open SSH and SFTP. Closes half-open client on failure."""
        new_ssh = paramiko.SSHClient()
        new_ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
        try:
            new_ssh.connect(
                hostname=host,
                port=port,
                username=username,
                password=password,
                timeout=timeout,
            )
            new_sftp = new_ssh.open_sftp()
        except Exception:
            self._safe_close(new_ssh)
            raise
        self.client = new_ssh
        self.sftp = new_sftp

    def abort(self) -> None:
        """Close the currently running command channel without dropping the SSH session."""
        with self._lock:
            ch = self._active_channel
            self._active_channel = None
        self._safe_close(ch)

    def close(self) -> None:
        """Safely close active channel, SFTP, and SSH connections."""
        self.abort()
        self._safe_close(self.sftp)
        self._safe_close(self.client)
        self.sftp = None
        self.client = None

    def run(self, cmd: str, timeout: int = 60) -> tuple[int, str, str]:
        """Run a remote command and return raw (exit_code, stdout, stderr)."""
        stdin, stdout, stderr = self.client.exec_command(cmd, timeout=timeout)
        channel = stdout.channel
        with self._lock:
            self._active_channel = channel
        try:
            out = clean_output(stdout.read().decode("utf-8", errors="ignore"))
            err = clean_output(stderr.read().decode("utf-8", errors="ignore"))
            code = channel.recv_exit_status()
        finally:
            with self._lock:
                if self._active_channel is channel:
                    self._active_channel = None
            self._safe_close(channel)
        return code, out, err

    def exec(self, cmd: str, timeout: int = 60) -> str:
        """Run a remote command and return exit code, STDOUT, and STDERR."""
        code, out, err = self.run(cmd, timeout=timeout)
        res = f"Exit Code: {code}\n"
        if out.strip():
            res += f"STDOUT:\n{out.strip()}\n"
        if err.strip():
            res += f"STDERR:\n{err.strip()}\n"
        return res

    def home_dir(self) -> str:
        _, out, _ = self.run("echo $HOME")
        return out.strip()

    @staticmethod
    def _safe_close(resource) -> None:
        try:
            if resource is not None:
                resource.close()
        except Exception:
            pass
