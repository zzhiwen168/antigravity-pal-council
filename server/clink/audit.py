"""Security boundaries, working-directory validation, and independent FS audit for `clink`.

Provides defense-in-depth around external CLI executions (Codex / Claude / Gemini):
1. Strict `working_directory` validation (existing non-root directory; optional `PAL_CLI_ALLOWED_ROOTS`).
2. Strict `sandbox_mode` policy (`read-only` | `workspace-write`; never exposes `danger-full-access`,
   and fails closed when `PAL_CLI_ALLOW_WRITE=false`).
3. Independent pre/post `git status --porcelain=v1 -uall` + dirty-file content hash comparison
   so host-side auditing never relies solely on CLI self-reported events.
4. Command risk classification and compact, bounded `audit_trail` generation that survives
   MCP metadata pruning.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import signal
import subprocess
from pathlib import Path
from typing import Any

from utils.env import get_env

logger = logging.getLogger("clink.audit")

VALID_SANDBOX_MODES = ("read-only", "workspace-write")
VALID_CLI_EFFORTS = ("minimal", "low", "medium", "high", "xhigh", "max")
_SAFE_MODEL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
_MAX_AUDIT_COMMANDS = 50
_MAX_AUDIT_FILES = 100
_MAX_DIRTY_HASH_FILES = 200
_MAX_HASH_FILE_BYTES = 5 * 1024 * 1024

_HIGH_RISK_COMMAND_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    (
        "destructive_delete",
        re.compile(
            r"(?i)(?:\brm\s+-[a-z]*[rf][a-z]*\b|\bRemove-Item\b[^\n]*-Recurse\b|\bdel\s+/[sqf]\b|\brd\s+/s\b|\brmdir\s+/s\b)"
        ),
    ),
    (
        "git_history_or_remote",
        re.compile(
            r"(?i)\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|branch\s+-D|rebase\b|filter-branch\b)"
        ),
    ),
    (
        "remote_pipe_exec",
        re.compile(r"(?i)(?:curl|wget|irm|Invoke-WebRequest)[^\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex)\b|\bInvoke-Expression\b"),
    ),
    (
        "privilege_or_permission",
        re.compile(r"(?i)(?:\bsudo\b|\bchmod\s+777\b|\bchown\b|\bicacls\b|\bSet-ExecutionPolicy\b)"),
    ),
    (
        "disk_or_system",
        re.compile(r"(?i)(?:\bdd\s+if=|\bmkfs\b|\bshutdown\b|\breboot\b|\bformat\s+[a-z]:)"),
    ),
]


def is_cli_write_allowed() -> bool:
    raw = str(get_env("PAL_CLI_ALLOW_WRITE", "true") or "true").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def get_default_cli_sandbox() -> str:
    raw = str(get_env("PAL_CLI_DEFAULT_SANDBOX", "read-only") or "read-only").strip().lower()
    if raw in VALID_SANDBOX_MODES:
        return raw
    return "read-only"


def get_cli_timeout_seconds(fallback: int = 1800) -> int:
    """Return configured CLI execution timeout in seconds (60..7200, default 1800 = 30 min)."""
    raw = str(get_env("PAL_CLI_TIMEOUT_SECONDS", "") or "").strip()
    if not raw:
        return max(60, min(7200, int(fallback)))
    try:
        parsed = int(raw)
    except ValueError:
        return max(60, min(7200, int(fallback)))
    return max(60, min(7200, parsed))


def get_allowed_cli_roots() -> list[Path]:
    raw = str(get_env("PAL_CLI_ALLOWED_ROOTS", "") or "").strip()
    if not raw:
        return []
    roots: list[Path] = []
    for part in raw.split(","):
        cleaned = part.strip()
        if not cleaned:
            continue
        try:
            roots.append(Path(cleaned).expanduser().resolve(strict=False))
        except OSError:
            continue
    return roots


def validate_working_directory(raw_dir: str | None) -> Path | None:
    """Validate and resolve a per-call CLI working directory."""
    if raw_dir is None or not str(raw_dir).strip():
        return None

    candidate_str = str(raw_dir).strip()
    try:
        resolved = Path(candidate_str).expanduser().resolve(strict=False)
    except OSError as exc:
        raise ValueError(f"Invalid working_directory '{candidate_str}': {exc}") from exc

    if not resolved.exists():
        raise ValueError(f"working_directory does not exist: {resolved}")
    if not resolved.is_dir():
        raise ValueError(f"working_directory is not a directory: {resolved}")
    if resolved == resolved.parent:
        raise ValueError(f"Refusing to run CLI at filesystem root: {resolved}")

    allowed_roots = get_allowed_cli_roots()
    if allowed_roots:
        allowed = False
        for root in allowed_roots:
            try:
                resolved.relative_to(root)
                allowed = True
                break
            except ValueError:
                continue
        if not allowed:
            roots_display = ", ".join(str(r) for r in allowed_roots)
            raise ValueError(
                f"working_directory '{resolved}' is outside PAL_CLI_ALLOWED_ROOTS ({roots_display})"
            )

    return resolved


def resolve_sandbox_mode(requested: str | None, *, role_name: str = "default") -> tuple[str, str]:
    """Resolve (requested_or_default, effective) sandbox mode with fail-closed write guard."""
    if requested is not None and str(requested).strip():
        chosen = str(requested).strip().lower()
        if chosen not in VALID_SANDBOX_MODES:
            raise ValueError(
                f"Unsupported sandbox_mode '{requested}'. Allowed values: {', '.join(VALID_SANDBOX_MODES)}."
            )
    else:
        default_sb = get_default_cli_sandbox()
        # Keep review/planning roles read-only by default unless caller explicitly requests workspace-write
        if role_name.lower() in {"codereviewer", "planner"}:
            chosen = "read-only"
        else:
            chosen = default_sb

    if chosen == "workspace-write" and not is_cli_write_allowed():
        raise ValueError(
            "sandbox_mode='workspace-write' is blocked by host policy PAL_CLI_ALLOW_WRITE=false. "
            "Enable PAL_CLI_ALLOW_WRITE=true in PAL Council settings or use sandbox_mode='read-only'."
        )

    return chosen, chosen


def validate_model_override(raw_model: str | None) -> str | None:
    """Validate optional CLI model override against strict identifier pattern."""
    candidate = str(raw_model or "").strip()
    if not candidate:
        candidate = str(get_env("PAL_CLI_DEFAULT_MODEL", "") or "").strip()
    if not candidate:
        return None
    if not _SAFE_MODEL_RE.match(candidate):
        raise ValueError(
            f"Invalid CLI model identifier '{candidate}'. Must match [A-Za-z0-9][A-Za-z0-9._:/-]{{0,127}}."
        )
    return candidate


def resolve_cli_reasoning_effort(requested: str | None) -> str | None:
    """Resolve optional CLI reasoning effort override, falling back to DEFAULT_REASONING_EFFORT."""
    if requested is not None and str(requested).strip():
        tier = str(requested).strip().lower()
        if tier not in VALID_CLI_EFFORTS:
            raise ValueError(
                f"Unsupported reasoning_effort '{requested}'. Allowed values: {', '.join(VALID_CLI_EFFORTS)}."
            )
        return tier

    env_default = str(get_env("DEFAULT_REASONING_EFFORT", "xhigh") or "xhigh").strip().lower()
    if env_default in VALID_CLI_EFFORTS:
        return env_default
    return "xhigh"


def classify_command_risks(command: str) -> list[str]:
    """Return high-risk category labels matched by a shell command string."""
    if not command or not isinstance(command, str):
        return []
    flags: list[str] = []
    for label, pattern in _HIGH_RISK_COMMAND_PATTERNS:
        if pattern.search(command):
            flags.append(label)
    return flags


def _hash_file_safe(path: Path) -> str | None:
    try:
        if not path.is_file():
            return None
        st = path.stat()
        if st.st_size > _MAX_HASH_FILE_BYTES:
            return f"size:{st.st_size}:mtime:{st.st_mtime_ns}"
        h = hashlib.sha256()
        with path.open("rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()[:16]
    except OSError:
        return None


def _parse_porcelain_lines(raw_output: str) -> dict[str, str]:
    entries: dict[str, str] = {}
    for line in raw_output.splitlines():
        if len(line) < 4:
            continue
        code = line[:2]
        path_part = line[3:].strip()
        if " -> " in path_part:
            path_part = path_part.split(" -> ", 1)[1].strip()
        if path_part.startswith('"') and path_part.endswith('"') and len(path_part) >= 2:
            path_part = path_part[1:-1]
        if path_part:
            entries[path_part] = code
    return entries


def _create_windows_kill_job() -> int | None:
    """Create a Windows Job Object configured with KILL_ON_JOB_CLOSE so grandchildren die atomically."""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.windll.kernel32
        kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        kernel32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        kernel32.SetInformationJobObject.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL

        class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class _IO_COUNTERS(ctypes.Structure):
            _fields_ = [(name, ctypes.c_uint64) for name in (
                "ReadOperationCount",
                "WriteOperationCount",
                "OtherOperationCount",
                "ReadTransferCount",
                "WriteTransferCount",
                "OtherTransferCount",
            )]

        class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", _IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = kernel32.SetInformationJobObject(
            job,
            9,  # JobObjectExtendedLimitInformation
            ctypes.byref(info),
            ctypes.sizeof(info),
        )
        if not ok:
            kernel32.CloseHandle(job)
            return None
        return int(job)
    except Exception:
        return None


def _assign_proc_to_windows_job(job: int | None, proc: subprocess.Popen[str]) -> bool:
    if not job or os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.windll.kernel32
        kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        handle = getattr(proc, "_handle", None)
        if handle is None:
            return False
        return bool(kernel32.AssignProcessToJobObject(wintypes.HANDLE(job), wintypes.HANDLE(int(handle))))
    except Exception:
        return False


def _close_windows_job(job: int | None, *, terminate: bool = False) -> None:
    if not job or os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.windll.kernel32
        if terminate:
            kernel32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
            kernel32.TerminateJobObject.restype = wintypes.BOOL
            kernel32.TerminateJobObject(wintypes.HANDLE(job), 1)
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        kernel32.CloseHandle(wintypes.HANDLE(job))
    except Exception:
        pass


def _kill_popen_tree(proc: subprocess.Popen[str], *, job: int | None = None) -> None:
    """Terminate a synchronous Popen process AND any descendant processes (e.g. Git for Windows wrapper)."""
    if job is not None:
        _close_windows_job(job, terminate=True)

    pid = getattr(proc, "pid", None)
    if pid is None:
        return
    if os.name == "nt":
        try:
            res = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=5,
                check=False,
            )
            if res.returncode == 0:
                return
        except Exception:
            pass
    else:
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
            return
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def _run_git_command(args: list[str], cwd: Path, *, timeout: float = 5.0) -> tuple[int | None, str, str]:
    """Run a non-interactive git command safely without inheriting parent stdin or leaking child handles."""
    env = os.environ.copy()
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GCM_INTERACTIVE"] = "never"

    popen_kwargs: dict[str, Any] = {
        "cwd": str(cwd),
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "env": env,
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    else:
        popen_kwargs["start_new_session"] = True

    cmd = ["git", *args]
    job = _create_windows_kill_job()
    proc = subprocess.Popen(cmd, **popen_kwargs)
    if job is not None and not _assign_proc_to_windows_job(job, proc):
        _close_windows_job(job, terminate=False)
        job = None

    try:
        stdout, stderr = proc.communicate(timeout=timeout)
        return proc.returncode, stdout, stderr
    except subprocess.TimeoutExpired:
        _kill_popen_tree(proc, job=job)
        job = None
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
        # Do NOT call blocking stream.close() here: if any reader thread still holds the
        # TextIOWrapper buffer lock, close() would block and stall the timeout return.
        try:
            proc.communicate(timeout=1.0)
        except Exception:
            pass
        raise
    finally:
        if job is not None:
            _close_windows_job(job, terminate=False)


def capture_git_snapshot(cwd: Path | None, *, timeout: float = 5.0) -> dict[str, Any]:
    """Capture tracked + untracked git status and dirty file fingerprints for independent FS audit."""
    if cwd is None:
        return {"available": False, "reason": "no_working_directory", "entries": {}, "hashes": {}, "dirty": False}

    try:
        top_rc, top_out, _ = _run_git_command(["rev-parse", "--show-toplevel"], cwd, timeout=timeout)
        if top_rc != 0 or not top_out.strip():
            return {"available": False, "reason": "not_a_git_repo", "entries": {}, "hashes": {}, "dirty": False}
        repo_root = Path(top_out.strip())

        st_rc, st_out, _ = _run_git_command(["status", "--porcelain=v1", "-uall"], cwd, timeout=timeout)
        if st_rc != 0:
            return {"available": False, "reason": "git_status_failed", "entries": {}, "hashes": {}, "dirty": False}

        entries = _parse_porcelain_lines(st_out)
        hashes: dict[str, str | None] = {}
        for idx, rel_path in enumerate(sorted(entries.keys())):
            if idx >= _MAX_DIRTY_HASH_FILES:
                break
            hashes[rel_path] = _hash_file_safe(repo_root / rel_path)

        return {
            "available": True,
            "repo_root": str(repo_root),
            "entries": entries,
            "hashes": hashes,
            "dirty": len(entries) > 0,
        }
    except (OSError, subprocess.SubprocessError) as exc:
        logger.debug("Git snapshot skipped for %s: %s", cwd, exc)
        return {"available": False, "reason": type(exc).__name__, "entries": {}, "hashes": {}, "dirty": False}


async def capture_git_snapshot_async(cwd: Path | None, *, timeout: float = 5.0) -> dict[str, Any]:
    """Run capture_git_snapshot off the asyncio event loop so MCP heartbeats and I/O never stall."""
    return await asyncio.to_thread(capture_git_snapshot, cwd, timeout=timeout)


def diff_git_snapshots(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    """Compute independent filesystem delta between pre-run and post-run git snapshots."""
    dirty_before = bool(before.get("dirty"))
    if not before.get("available") or not after.get("available"):
        return {
            "fs_audit_mode": "unavailable",
            "fs_audit_complete": False,
            "fs_audit_reason": after.get("reason") or before.get("reason") or "unavailable",
            "dirty_before_run": dirty_before,
            "files_changed_observed": {"added": [], "modified": [], "deleted": [], "untracked": []},
            "total_observed_changes": 0,
        }

    b_entries: dict[str, str] = before.get("entries") or {}
    a_entries: dict[str, str] = after.get("entries") or {}
    b_hashes: dict[str, str | None] = before.get("hashes") or {}
    a_hashes: dict[str, str | None] = after.get("hashes") or {}

    added: list[str] = []
    modified: list[str] = []
    deleted: list[str] = []
    untracked: list[str] = []

    all_paths = sorted(set(b_entries.keys()) | set(a_entries.keys()))
    for rel_path in all_paths:
        b_code = b_entries.get(rel_path)
        a_code = a_entries.get(rel_path)
        if b_code is None and a_code is not None:
            if a_code == "??":
                untracked.append(rel_path)
            elif "D" in a_code:
                deleted.append(rel_path)
            elif "A" in a_code:
                added.append(rel_path)
            else:
                modified.append(rel_path)
        elif b_code is not None and a_code is None:
            # File was reverted or removed from untracked/dirty state during CLI run
            modified.append(rel_path)
        elif b_code != a_code or b_hashes.get(rel_path) != a_hashes.get(rel_path):
            if a_code == "??":
                untracked.append(rel_path)
            elif "D" in a_code:
                deleted.append(rel_path)
            else:
                modified.append(rel_path)

    total = len(added) + len(modified) + len(deleted) + len(untracked)
    return {
        "fs_audit_mode": "git_porcelain",
        "fs_audit_complete": True,
        "dirty_before_run": dirty_before,
        "files_changed_observed": {
            "added": added[:_MAX_AUDIT_FILES],
            "modified": modified[:_MAX_AUDIT_FILES],
            "deleted": deleted[:_MAX_AUDIT_FILES],
            "untracked": untracked[:_MAX_AUDIT_FILES],
        },
        "total_observed_changes": total,
    }


def build_audit_trail(
    *,
    cli_name: str,
    role_name: str,
    working_directory: Path | None,
    requested_sandbox: str,
    effective_sandbox: str,
    enforcement_kind: str,
    model_used: str | None,
    reasoning_effort: str | None,
    return_code: int | None,
    parsed_metadata: dict[str, Any] | None,
    fs_diff: dict[str, Any],
) -> dict[str, Any]:
    """Assemble a compact, redacted security audit trail preserved across MCP metadata pruning."""
    from utils.usage_logger import _redact_secrets

    meta = parsed_metadata if isinstance(parsed_metadata, dict) else {}
    raw_cmds = meta.get("commands_executed") if isinstance(meta.get("commands_executed"), list) else []
    raw_files = meta.get("files_changed") if isinstance(meta.get("files_changed"), list) else []

    commands_executed: list[dict[str, Any]] = []
    flagged_commands: list[dict[str, Any]] = []

    for item in raw_cmds[:_MAX_AUDIT_COMMANDS]:
        if not isinstance(item, dict):
            continue
        cmd_str = _redact_secrets(str(item.get("command") or "").strip())
        if len(cmd_str) > 240:
            cmd_str = cmd_str[:239] + "…"
        risks = classify_command_risks(cmd_str)
        entry = {
            "command": cmd_str,
            "exit_code": item.get("exit_code"),
            "status": str(item.get("status") or ""),
        }
        if risks:
            entry["risk_flags"] = risks
            flagged_commands.append(entry)
        commands_executed.append(entry)

    files_reported: list[dict[str, str]] = []
    for item in raw_files[:_MAX_AUDIT_FILES]:
        if isinstance(item, dict) and item.get("path"):
            files_reported.append(
                {
                    "path": str(item.get("path")),
                    "kind": str(item.get("kind") or "update"),
                }
            )
        elif isinstance(item, str) and item.strip():
            files_reported.append({"path": item.strip(), "kind": "update"})

    fs_complete = bool(fs_diff.get("fs_audit_complete"))
    total_observed = int(fs_diff.get("total_observed_changes") or 0)
    commands_truncated = len(raw_cmds) > _MAX_AUDIT_COMMANDS
    files_truncated = len(raw_files) > _MAX_AUDIT_FILES
    audit_complete = fs_complete and not commands_truncated and not files_truncated

    requires_host_review = (
        effective_sandbox == "workspace-write"
        or total_observed > 0
        or len(files_reported) > 0
        or len(flagged_commands) > 0
        or not fs_complete
    )

    return {
        "cli_name": cli_name,
        "role": role_name,
        "working_directory": str(working_directory) if working_directory else "",
        "requested_sandbox": requested_sandbox,
        "effective_sandbox": effective_sandbox,
        "enforcement_kind": enforcement_kind,
        "model_used": str(model_used or ""),
        "reasoning_effort": str(reasoning_effort or ""),
        "return_code": return_code,
        "audit_complete": audit_complete,
        "fs_audit_mode": fs_diff.get("fs_audit_mode", "unavailable"),
        "dirty_before_run": bool(fs_diff.get("dirty_before_run")),
        "commands_executed_count": len(raw_cmds),
        "commands_executed": commands_executed,
        "high_risk_commands": flagged_commands,
        "files_changed_reported": files_reported,
        "files_changed_observed": fs_diff.get(
            "files_changed_observed", {"added": [], "modified": [], "deleted": [], "untracked": []}
        ),
        "total_observed_changes": total_observed,
        "requires_host_review": requires_host_review,
    }
