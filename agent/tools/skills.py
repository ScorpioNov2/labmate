"""Skill management tools: incremental SFTP sync, tree/keyword scanner, and paginated remote reader."""
import hashlib
import json
import os
import posixpath
import shlex
import tempfile
import uuid
import zipfile
from typing import Dict, List, Optional, Tuple

from paths import get_data_dir
from ssh import SSHSession
from tools.registry import tool

MANIFEST_FILENAME = ".manifest.json"
READ_MAX_CHARS = 10_500
SKILL_FLAT_LIST_LIMIT = 15  # Automatically switch to tree view when total skills exceed this threshold
IGNORED_DIRS = {"__pycache__", ".git", ".svn", ".hg", ".venv", "venv", "node_modules"}
IGNORED_FILES = {".ds_store", "thumbs.db", "desktop.ini", MANIFEST_FILENAME}
IGNORED_SUFFIXES = (".tmp", ".pyc", ".pyo", ".swp")


def _ensure_sftp(ssh: SSHSession) -> None:
    ch = ssh.sftp.get_channel() if ssh.sftp is not None else None
    if ch is None or ch.closed or not ch.active:
        ssh.sftp = ssh.client.open_sftp()


def _validate_rel_subpath(raw_name: str, allow_subpath: bool = True) -> str:
    """Validate and normalize a relative skill name or category/skill subpath, blocking path traversal."""
    cleaned = raw_name.strip().replace("\\", "/")
    if not cleaned:
        return ""
    if cleaned.startswith("/") or ":" in cleaned:
        raise ValueError(f"Absolute paths are forbidden: '{raw_name}'.")

    parts = [p for p in cleaned.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise ValueError(f"Invalid skill path (path traversal blocked): '{raw_name}'.")

    if not allow_subpath and len(parts) > 1:
        raise ValueError(f"Expected a single top-level folder name, got '{raw_name}'.")

    return "/".join(parts)


def _scan_remote_skills(
    ssh: SSHSession,
    remote_skills_root: str,
    category: str = "",
    query: str = "",
) -> str:
    """Scan ~/skills/ on server: returns flat list if <= SKILL_FLAT_LIST_LIMIT, else grouped directory tree."""
    scan_root = posixpath.join(remote_skills_root, category) if category else remote_skills_root
    q_dir = shlex.quote(scan_root)
    cmd = (
        f"if [ -d {q_dir} ]; then "
        f"find {q_dir} -maxdepth 4 -type f -name '*.md' | sort | while IFS= read -r f; do "
        f"lines=$(wc -l < \"$f\" 2>/dev/null | tr -d ' '); "
        f"bytes=$(wc -c < \"$f\" 2>/dev/null | tr -d ' '); "
        f"desc=$(awk 'BEGIN{{fm=0}} NR==1 && $0==\"---\"{{fm=1; next}} fm==1 && $0==\"---\"{{fm=0; next}} "
        f"fm==1 && /^description:/{{sub(/^description:[[:space:]]*/, \"\"); print; exit}} "
        f"fm==0 && /^#/{{sub(/^#+[[:space:]]*/, \"\"); print; exit}}' \"$f\" 2>/dev/null | cut -c1-90); "
        f"printf '%s\\t%s\\t%s\\t%s\\n' \"$f\" \"$lines\" \"$bytes\" \"$desc\"; "
        f"done; "
        f"elif [ -e {q_dir} ]; then echo 'ERROR_NOT_DIR'; "
        f"else echo 'ERROR_NOT_FOUND'; fi"
    )
    _, out, _ = ssh.run(cmd)
    if out == "ERROR_NOT_FOUND":
        scope_label = f"~/skills/{category}" if category else "~/skills/"
        return f"No skills found at '{scope_label}'. Call `sync_skills` first if local skills exist."
    if out == "ERROR_NOT_DIR":
        return f"Error: '~/skills/{category}' is a file, not a directory. Use `read_skill` to read it."
    if not out:
        scope_label = f"~/skills/{category}" if category else "~/skills/"
        return f"No markdown skill guides found in '{scope_label}'."

    prefix = remote_skills_root.rstrip("/") + "/"
    entries: List[Tuple[str, str, str, str]] = []
    for line in out.splitlines():
        cols = line.split("\t", 3)
        path_part = cols[0]
        rel_path = path_part[len(prefix):] if path_part.startswith(prefix) else path_part
        lines_cnt = cols[1] if len(cols) > 1 else "?"
        bytes_cnt = cols[2] if len(cols) > 2 else "?"
        desc_part = cols[3] if len(cols) > 3 else ""
        entries.append((rel_path, lines_cnt, bytes_cnt, desc_part))

    kw = query.strip().lower()
    if kw:
        entries = [
            e for e in entries
            if kw in e[0].lower() or kw in e[3].lower()
        ]
        if not entries:
            return f"No skills matched query '{query}' under '~/skills/{category}'."

    if kw or category or len(entries) <= SKILL_FLAT_LIST_LIMIT:
        header = (
            f"Found {len(entries)} skill(s) in '~/skills/{category}'"
            + (f" matching '{query}':" if kw else ":")
        )
        lines_out = [header]
        for rel_path, lines_cnt, bytes_cnt, desc_part in entries:
            meta = f"({lines_cnt} lines, {bytes_cnt} B)"
            lines_out.append(f"- `{rel_path}` {meta}" + (f" — {desc_part}" if desc_part else ""))
        return "\n".join(lines_out)

    groups: Dict[str, List[Tuple[str, str, str, str]]] = {}
    for entry in entries:
        top_dir = entry[0].split("/", 1)[0]
        groups.setdefault(top_dir, []).append(entry)

    lines_out = [
        f"Total {len(entries)} skills found (exceeds flat limit {SKILL_FLAT_LIST_LIMIT}). "
        f"Showing top-level categories under '~/skills/':"
    ]
    for grp_name, grp_entries in sorted(groups.items()):
        sample_names = ", ".join(e[0].split("/")[-2] if "/" in e[0] else e[0] for e in grp_entries[:3])
        more = ", ..." if len(grp_entries) > 3 else ""
        lines_out.append(f"- `{grp_name}/` ({len(grp_entries)} skill(s): {sample_names}{more})")
    lines_out.append("\nCall `scan_skills(category='<category>')` to expand a folder, or `scan_skills(query='<keyword>')` to search.")
    return "\n".join(lines_out)


def _read_normalized_bytes(abs_path: str, rel_posix: str) -> bytes:
    """Read file bytes, normalizing CRLF -> LF for shell scripts so hashes and execution match UNIX."""
    with open(abs_path, "rb") as f:
        data = f.read()
    if rel_posix.lower().endswith(".sh") and b"\r\n" in data:
        data = data.replace(b"\r\n", b"\n")
    return data


def _scan_local_skills(local_root: str, skill_filter: str = "") -> Dict[str, Tuple[str, str]]:
    """Scan local skills directory and return {rel_posix_path: (sha256_hex, abs_local_path)}."""
    scan_dir = os.path.join(local_root, skill_filter) if skill_filter else local_root
    result: Dict[str, Tuple[str, str]] = {}
    if not os.path.isdir(scan_dir):
        return result

    for dirpath, dirnames, filenames in os.walk(scan_dir):
        dirnames[:] = [d for d in dirnames if d.lower() not in IGNORED_DIRS]
        for fname in filenames:
            low = fname.lower()
            if low in IGNORED_FILES or low.endswith(IGNORED_SUFFIXES):
                continue
            abs_p = os.path.join(dirpath, fname)
            rel_p = os.path.relpath(abs_p, local_root).replace("\\", "/")
            if "/" not in rel_p:
                continue  # Ignore stray files directly under skills/ root
            raw = _read_normalized_bytes(abs_p, rel_p)
            digest = hashlib.sha256(raw).hexdigest()
            result[rel_p] = (digest, abs_p)

    return result


def _rebuild_remote_manifest(ssh: SSHSession, remote_skills_root: str) -> Dict[str, str]:
    """Self-heal manifest by computing SHA-256 directly on the remote server if .manifest.json is missing."""
    q_root = shlex.quote(remote_skills_root)
    py_script = (
        "import hashlib, json, os, sys; "
        "root = sys.argv[1]; "
        "out = {}; "
        "ignored_d = {'__pycache__', '.git', '.svn', '.hg', '.venv', 'venv', 'node_modules'}; "
        "ignored_f = {'.ds_store', 'thumbs.db', 'desktop.ini', '.manifest.json'}; "
        "for dp, dns, fns in os.walk(root): "
        "    dns[:] = [d for d in dns if d.lower() not in ignored_d]; "
        "    for fn in fns: "
        "        low = fn.lower(); "
        "        if low in ignored_f or low.endswith(('.tmp', '.pyc', '.pyo', '.swp')): continue; "
        "        ap = os.path.join(dp, fn); "
        "        rp = os.path.relpath(ap, root).replace(os.sep, '/'); "
        "        if '/' not in rp: continue; "
        "        h = hashlib.sha256(); "
        "        with open(ap, 'rb') as f: "
        "            for chunk in iter(lambda: f.read(65536), b''): h.update(chunk); "
        "        out[rp] = h.hexdigest(); "
        "print(json.dumps(out))"
    )
    cmd = (
        f"if [ -d {q_root} ]; then "
        f"PY_BIN=$(command -v python3 || command -v python); "
        f"if [ -n \"$PY_BIN\" ]; then \"$PY_BIN\" -c {shlex.quote(py_script)} {q_root}; "
        f"elif command -v sha256sum >/dev/null 2>&1; then "
        f"find {q_root} -type f ! -name {shlex.quote(MANIFEST_FILENAME)} -exec sha256sum {{}} +; "
        f"elif command -v shasum >/dev/null 2>&1; then "
        f"find {q_root} -type f ! -name {shlex.quote(MANIFEST_FILENAME)} -exec shasum -a 256 {{}} +; "
        f"fi; fi"
    )
    _, raw_out, _ = ssh.run(cmd)
    if not raw_out:
        return {}

    if raw_out.startswith("{"):
        try:
            data = json.loads(raw_out)
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items()}
        except json.JSONDecodeError:
            pass

    rebuilt: Dict[str, str] = {}
    prefix = remote_skills_root.rstrip("/") + "/"
    for line in raw_out.splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        digest, fpath = parts[0].strip(), parts[1].strip()
        if fpath.startswith(prefix):
            rel = fpath[len(prefix):]
            if "/" in rel and len(digest) == 64:
                rebuilt[rel] = digest
    return rebuilt


def _load_remote_manifest(ssh: SSHSession, remote_skills_root: str) -> Tuple[Dict[str, str], bool]:
    """Load remote .manifest.json via SFTP, or self-heal by scanning remote files if missing/corrupt."""
    manifest_path = posixpath.join(remote_skills_root, MANIFEST_FILENAME)
    try:
        _ensure_sftp(ssh)
        with ssh.sftp.open(manifest_path, "r") as f:
            raw = f.read()
        text = raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
        data = json.loads(text)
        if isinstance(data, dict) and isinstance(data.get("files"), dict):
            return {str(k): str(v) for k, v in data["files"].items()}, False
    except FileNotFoundError:
        pass
    except Exception:
        pass

    rebuilt = _rebuild_remote_manifest(ssh, remote_skills_root)
    return rebuilt, True


def _save_remote_manifest(ssh: SSHSession, remote_skills_root: str, files_map: Dict[str, str]) -> None:
    """Atomically write .manifest.json on remote server via SFTP."""
    _ensure_sftp(ssh)
    manifest_path = posixpath.join(remote_skills_root, MANIFEST_FILENAME)
    tmp_manifest = f"{manifest_path}.{uuid.uuid4().hex[:6]}.tmp"
    payload = json.dumps({"version": 1, "files": dict(sorted(files_map.items()))}, indent=2).encode("utf-8")
    with ssh.sftp.open(tmp_manifest, "wb") as f:
        f.write(payload)
    code, _, err = ssh.run(f"mv -f {shlex.quote(tmp_manifest)} {shlex.quote(manifest_path)}")
    if code != 0:
        raise RuntimeError(f"Failed to finalize manifest: {err.strip()}")


@tool(
    name="sync_skills",
    description=(
        "Incrementally sync local Windows skill folders from '<data_dir>/skills/' to '~/skills/' on the remote server "
        "using SHA-256 manifest diffing (only changed/new files are transferred and deleted files are pruned). "
        "Supports syncing all skills, a category folder, or a single skill subpath. Self-heals missing '.manifest.json'."
    ),
    parameters={
        "type": "object",
        "properties": {
            "skill_name": {
                "type": "string",
                "description": (
                    "Optional relative skill or category folder path to sync (e.g., 'pdf-vietnamese' or 'documents/pdf'). "
                    "Leave empty to sync all."
                ),
            },
            "force": {
                "type": "boolean",
                "description": "Set true to bypass manifest diffing and force re-upload all files in scope.",
            },
        },
        "required": [],
    },
)
def sync_skills(ssh: SSHSession, skill_name: str = "", force: bool = False) -> str:
    local_skills_root = os.path.abspath(os.path.join(get_data_dir(), "skills"))
    if not os.path.isdir(local_skills_root):
        return f"Error: Local skills directory does not exist at '{local_skills_root}'."

    try:
        rel_skill = _validate_rel_subpath(skill_name, allow_subpath=True)
    except ValueError as exc:
        return f"Error: {exc}"

    if rel_skill:
        local_scope_dir = os.path.abspath(os.path.join(local_skills_root, rel_skill.replace("/", os.sep)))
        try:
            is_safe = os.path.commonpath([local_skills_root, local_scope_dir]) == local_skills_root
        except ValueError:
            is_safe = False
        if not is_safe or local_scope_dir == local_skills_root:
            return f"Error: Access denied. Skill path must stay inside '{local_skills_root}'."
        if not os.path.isdir(local_scope_dir):
            available = [
                d for d in sorted(os.listdir(local_skills_root))
                if os.path.isdir(os.path.join(local_skills_root, d))
            ]
            avail_str = ", ".join(available) if available else "(none)"
            return f"Error: Local skill path '{rel_skill}' not found. Top-level local folders: {avail_str}."

    local_files = _scan_local_skills(local_skills_root, rel_skill.replace("/", os.sep) if rel_skill else "")
    home_dir = ssh.home_dir()
    remote_skills_root = posixpath.join(home_dir, "skills")
    q_root = shlex.quote(remote_skills_root)
    ssh.run(f"mkdir -p {q_root}")

    remote_manifest, healed = _load_remote_manifest(ssh, remote_skills_root)
    scope_prefix = f"{rel_skill}/" if rel_skill else ""
    scoped_remote = {
        k: v for k, v in remote_manifest.items()
        if not scope_prefix or k.startswith(scope_prefix)
    }

    to_upload: List[Tuple[str, str]] = []
    for rel_p, (digest, abs_p) in sorted(local_files.items()):
        if force or scoped_remote.get(rel_p) != digest:
            to_upload.append((rel_p, abs_p))

    to_delete = sorted(set(scoped_remote.keys()) - set(local_files.keys()))

    if not to_upload and not to_delete:
        if healed and (remote_manifest or local_files):
            merged = {k: v for k, v in remote_manifest.items() if not (scope_prefix and k.startswith(scope_prefix))}
            for rel_p, (digest, _) in local_files.items():
                merged[rel_p] = digest
            _save_remote_manifest(ssh, remote_skills_root, merged)
        healed_note = " (remote manifest restored)" if healed else ""
        return f"Skills already up to date ({rel_skill or 'all'}): 0 changed, 0 deleted{healed_note}."

    tmp_zip_path = ""
    remote_zip = posixpath.join(home_dir, f"_tmp_skills_{uuid.uuid4().hex[:8]}.zip")
    uploaded_bytes = 0

    try:
        if to_upload:
            fd, tmp_zip_path = tempfile.mkstemp(prefix="skills_delta_", suffix=".zip")
            os.close(fd)
            with zipfile.ZipFile(tmp_zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                for rel_p, abs_p in to_upload:
                    normalized_bytes = _read_normalized_bytes(abs_p, rel_p)
                    zf.writestr(rel_p, normalized_bytes)
            uploaded_bytes = os.path.getsize(tmp_zip_path)

            _ensure_sftp(ssh)
            ssh.sftp.put(tmp_zip_path, remote_zip)

            q_zip = shlex.quote(remote_zip)
            py_unzip = (
                "import sys, zipfile; "
                "zf = zipfile.ZipFile(sys.argv[1]); "
                "zf.extractall(sys.argv[2]); "
                "zf.close()"
            )
            extract_cmd = (
                f"mkdir -p {q_root} && "
                f"PY_BIN=$(command -v python3 || command -v python); "
                f"(if command -v unzip >/dev/null 2>&1; then unzip -oq {q_zip} -d {q_root}; "
                f"elif [ -n \"$PY_BIN\" ]; then \"$PY_BIN\" -c {shlex.quote(py_unzip)} {q_zip} {q_root}; "
                f"else echo 'ERROR_NO_UNZIP_TOOL' >&2; exit 127; fi) && "
                f"find {q_root} -type f -name '*.sh' -exec chmod +x {{}} +"
            )
            code, _, err = ssh.run(extract_cmd)
            if code != 0:
                return f"Error extracting delta archive on server (exit {code}):\n{err.strip()}"

        if to_delete:
            del_targets = " ".join(shlex.quote(posixpath.join(remote_skills_root, rp)) for rp in to_delete)
            ssh.run(f"rm -f {del_targets} && find {q_root} -mindepth 1 -type d -empty -delete 2>/dev/null || true")

        updated_manifest = {
            k: v for k, v in remote_manifest.items()
            if not (scope_prefix and k.startswith(scope_prefix))
        }
        for rel_p, (digest, _) in local_files.items():
            updated_manifest[rel_p] = digest
        _save_remote_manifest(ssh, remote_skills_root, updated_manifest)
    except Exception as exc:
        return f"Error: Failed to sync skills ({type(exc).__name__}: {exc})."
    finally:
        if tmp_zip_path and os.path.exists(tmp_zip_path):
            try:
                os.remove(tmp_zip_path)
            except OSError:
                pass
        try:
            ssh.run(f"rm -f {shlex.quote(remote_zip)}")
        except Exception:
            pass

    healed_note = " (manifest self-healed)" if healed else ""
    summary_lines = [
        f"Synced skills ({rel_skill or 'all'}){healed_note}: "
        f"{len(to_upload)} uploaded ({uploaded_bytes:,} B), {len(to_delete)} deleted."
    ]
    if to_upload:
        summary_lines.append("Uploaded: " + ", ".join(rp for rp, _ in to_upload))
    if to_delete:
        summary_lines.append("Deleted: " + ", ".join(to_delete))

    summary_lines.append("\n" + _scan_remote_skills(ssh, remote_skills_root, category=rel_skill))
    return "\n".join(summary_lines)


@tool(
    name="scan_skills",
    description=(
        "Browse or search remote skills under '~/skills/'. Returns a flat list with line/byte metadata when total skills "
        "<= threshold, or groups by top-level category folders when the skill library is large. Supports filtering by "
        "'category' folder or keyword 'query'."
    ),
    parameters={
        "type": "object",
        "properties": {
            "category": {
                "type": "string",
                "description": "Optional category or subfolder path under '~/skills/' to expand (e.g., 'database').",
            },
            "query": {
                "type": "string",
                "description": "Optional case-insensitive keyword to filter skills by path or title.",
            },
        },
        "required": [],
    },
)
def scan_skills(ssh: SSHSession, category: str = "", query: str = "") -> str:
    home_dir = ssh.home_dir()
    remote_skills_root = posixpath.join(home_dir, "skills")

    try:
        rel_cat = _validate_rel_subpath(category, allow_subpath=True)
    except ValueError as exc:
        return f"Error: {exc}"

    return _scan_remote_skills(ssh, remote_skills_root, category=rel_cat, query=query)


@tool(
    name="read_skill",
    description=(
        "Read a specific remote skill Markdown guide under '~/skills/' (e.g., 'pdf-vietnamese' or 'database/pg/SKILL.md') "
        "with line-range pagination ('start_line', 'end_line'). Automatically prevents silent middle-truncation on large "
        "files and reports exact remaining line numbers so you can read subsequent chunks sequentially."
    ),
    parameters={
        "type": "object",
        "properties": {
            "skill_name": {
                "type": "string",
                "description": (
                    "Skill folder path (e.g., 'pdf-vietnamese' or 'database/pg') or relative '.md' path inside '~/skills/'."
                ),
            },
            "start_line": {
                "type": "integer",
                "description": "1-based starting line number to read (default: 1).",
            },
            "end_line": {
                "type": "integer",
                "description": "Optional 1-based inclusive ending line number. Omit to read up to the safe character budget.",
            },
        },
        "required": ["skill_name"],
    },
)
def read_skill(
    ssh: SSHSession,
    skill_name: str,
    start_line: int = 1,
    end_line: Optional[int] = None,
) -> str:
    home_dir = ssh.home_dir()
    remote_skills_root = posixpath.join(home_dir, "skills")

    try:
        rel_path = _validate_rel_subpath(skill_name, allow_subpath=True)
    except ValueError as exc:
        return f"Error: {exc}"

    if not rel_path:
        return "Error: 'skill_name' cannot be empty. Call `scan_skills` first to browse available skills."

    orig_rel_path = rel_path
    if not rel_path.lower().endswith(".md"):
        rel_path = posixpath.join(rel_path, "SKILL.md")

    remote_file = posixpath.normpath(posixpath.join(remote_skills_root, rel_path))
    if not remote_file.startswith(remote_skills_root.rstrip("/") + "/"):
        return f"Error: Access denied. Path must stay inside '{remote_skills_root}'."

    try:
        _ensure_sftp(ssh)
        with ssh.sftp.open(remote_file, "r") as f:
            raw_bytes = f.read()
        content = raw_bytes.decode("utf-8", errors="replace") if isinstance(raw_bytes, bytes) else str(raw_bytes)
    except FileNotFoundError:
        if orig_rel_path != rel_path:
            sub_overview = _scan_remote_skills(ssh, remote_skills_root, category=orig_rel_path)
            if not sub_overview.startswith(("No skills found", "Error:")):
                return (
                    f"Error: Default 'SKILL.md' not found in '~/skills/{orig_rel_path}'. "
                    f"Available files in this folder:\n{sub_overview}"
                )
        overview = _scan_remote_skills(ssh, remote_skills_root)
        return f"Error: Skill file '~/skills/{rel_path}' not found.\n{overview}"
    except Exception as exc:
        return f"Error: Failed to read skill '~/skills/{rel_path}' ({type(exc).__name__}: {exc})."

    all_lines = content.splitlines()
    total_lines = len(all_lines)
    total_chars = len(content)

    if total_lines == 0:
        return f"=== ~/skills/{rel_path} (0 lines, 0 B) ===\n(empty file)"

    s_line = max(1, int(start_line or 1))
    if s_line > total_lines:
        return (
            f"Error: start_line={s_line} exceeds total lines ({total_lines}) "
            f"for '~/skills/{rel_path}'."
        )

    req_end = total_lines if end_line is None else min(total_lines, max(s_line, int(end_line)))

    selected_lines: List[str] = []
    acc_chars = 0
    actual_end = s_line - 1
    truncated_by_budget = False

    for line_no in range(s_line, req_end + 1):
        line_text = all_lines[line_no - 1]
        add_len = len(line_text) + 1
        if selected_lines and (acc_chars + add_len > READ_MAX_CHARS):
            truncated_by_budget = True
            break
        if not selected_lines and add_len > READ_MAX_CHARS:
            line_text = line_text[:READ_MAX_CHARS] + " ... [LINE TRUNCATED]"
            truncated_by_budget = True
        selected_lines.append(line_text)
        acc_chars += len(line_text) + 1
        actual_end = line_no
        if truncated_by_budget:
            break

    header = (
        f"=== ~/skills/{rel_path} "
        f"[lines {s_line}-{actual_end} of {total_lines} | {total_chars:,} chars] ==="
    )
    body = "\n".join(selected_lines)

    if actual_end < total_lines:
        remaining = total_lines - actual_end
        reason = (
            f"output reached {READ_MAX_CHARS:,}-char safety budget"
            if truncated_by_budget
            else f"stopped at requested end_line={req_end}"
        )
        footer = (
            f"\n--- [TRUNCATED AT LINE {actual_end}/{total_lines} ({remaining} lines remaining) — {reason}] ---\n"
            f"To read the next chunk, call: read_skill(skill_name={rel_path!r}, start_line={actual_end + 1})"
        )
        return f"{header}\n{body}{footer}"

    return f"{header}\n{body}\n--- [EOF: line {actual_end}/{total_lines}] ---"
