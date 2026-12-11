"""Execute configured CLI agents for the clink tool with incremental streaming & tree cleanup."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import shlex
import shutil
import signal
import subprocess
import tempfile
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from clink.constants import DEFAULT_STREAM_LIMIT
from clink.models import CLIRunOptions, ResolvedCLIClient, ResolvedCLIRole
from clink.parsers import BaseParser, ParsedCLIResponse, ParserError, get_parser

logger = logging.getLogger("clink.agent")

ProgressCallback = Callable[[float, str], Awaitable[None]]


@dataclass
class AgentOutput:
    """Container returned by CLI agents after successful execution."""

    parsed: ParsedCLIResponse
    sanitized_command: list[str]
    returncode: int
    stdout: str
    stderr: str
    duration_seconds: float
    parser_name: str
    output_file_content: str | None = None


class CLIAgentError(RuntimeError):
    """Raised when a CLI agent fails (non-zero exit, timeout, parse errors)."""

    def __init__(
        self,
        message: str,
        *,
        returncode: int | None = None,
        stdout: str = "",
        stderr: str = "",
        partial_metadata: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
        self.partial_metadata = partial_metadata or {}


def resolve_executable_command(command: Sequence[str], cli_name: str) -> list[str]:
    """Deterministically resolve the executable without shell concatenation (Windows + POSIX)."""
    cmd = list(command)
    if not cmd:
        raise CLIAgentError(f"Empty command configured for CLI '{cli_name}'.")

    executable_name = cmd[0]
    args = cmd[1:]

    resolved: str | None = None
    candidate_path = Path(executable_name)
    if candidate_path.is_file():
        resolved = str(candidate_path.resolve())
    else:
        resolved = shutil.which(executable_name)

    if resolved is None:
        raise CLIAgentError(
            f"Executable '{executable_name}' not found in PATH for CLI '{cli_name}'. "
            f"Ensure the command is installed and accessible."
        )

    if os.name == "nt":
        resolved_path = Path(resolved)
        suffix = resolved_path.suffix.lower()
        if suffix in {".ps1", ".cmd", ".bat", ""}:
            for ext in (".exe", ".com"):
                sibling = resolved_path.with_suffix(ext)
                if sibling.is_file():
                    return [str(sibling), *args]
        if suffix == ".ps1":
            ps_exe = shutil.which("powershell.exe") or shutil.which("pwsh.exe") or shutil.which("powershell")
            if ps_exe is None:
                raise CLIAgentError(
                    f"CLI '{cli_name}' resolved to PowerShell script '{resolved}', but PowerShell was not found in PATH."
                )
            return [ps_exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolved, *args]

    return [resolved, *args]


def shielded_cancel_scope():
    """Shield async cleanup from an already-cancelled anyio CancelScope (used by MCP stdio servers)."""
    try:
        import anyio

        return anyio.CancelScope(shield=True)
    except Exception:
        return contextlib.nullcontext()


async def terminate_process_tree(process: asyncio.subprocess.Process) -> None:
    """Terminate the CLI subprocess AND all of its descendant child processes."""
    pid = process.pid
    if pid is None:
        return

    with shielded_cancel_scope():
        try:
            if os.name == "nt":
                try:
                    killer = await asyncio.create_subprocess_exec(
                        "taskkill",
                        "/PID",
                        str(pid),
                        "/T",
                        "/F",
                        stdin=asyncio.subprocess.DEVNULL,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    await asyncio.wait_for(killer.wait(), timeout=5.0)
                except Exception:
                    try:
                        process.kill()
                    except ProcessLookupError:
                        pass
            else:
                try:
                    os.killpg(os.getpgid(pid), signal.SIGKILL)
                except (ProcessLookupError, PermissionError, OSError):
                    try:
                        process.kill()
                    except ProcessLookupError:
                        pass
        finally:
            try:
                await asyncio.wait_for(process.wait(), timeout=5.0)
            except Exception:
                pass


async def _write_stdin_safe(stdin: asyncio.StreamWriter | None, payload: bytes) -> None:
    if stdin is None:
        return
    try:
        stdin.write(payload)
        await stdin.drain()
    except (BrokenPipeError, ConnectionResetError, OSError):
        pass
    finally:
        try:
            stdin.close()
            await stdin.wait_closed()
        except Exception:
            pass


async def _read_stream_incremental(
    stream: asyncio.StreamReader | None,
    chunks: list[bytes],
    *,
    max_bytes: int,
    on_chunk: Callable[[bytes], None] | None = None,
) -> None:
    """Drain stream incrementally while bounding retained memory so pipes never block."""
    if stream is None:
        return
    retained = 0
    try:
        while True:
            data = await stream.read(16384)
            if not data:
                break
            if retained < max_bytes:
                room = max_bytes - retained
                piece = data if len(data) <= room else data[:room]
                chunks.append(piece)
                retained += len(piece)
            if on_chunk is not None:
                on_chunk(data)
    except asyncio.CancelledError:
        raise
    except Exception:
        pass


class BaseCLIAgent:
    """Execute a configured CLI command with incremental streaming, heartbeats, and tree cleanup."""

    enforcement_kind: str = "unverified"

    def __init__(self, client: ResolvedCLIClient):
        self.client = client
        self._parser: BaseParser = get_parser(client.parser)
        self._logger = logging.getLogger(f"clink.runner.{client.name}")

    async def run(
        self,
        *,
        role: ResolvedCLIRole,
        prompt: str,
        system_prompt: str | None = None,
        files: Sequence[str],
        images: Sequence[str],
        run_options: CLIRunOptions | None = None,
        timeout_override: int | None = None,
        partial_state: dict[str, Any] | None = None,
        progress_callback: ProgressCallback | None = None,
    ) -> AgentOutput:
        _ = (files, images)
        command = self._build_command(role=role, system_prompt=system_prompt, run_options=run_options)
        env = self._build_environment()
        command = resolve_executable_command(command, self.client.name)

        sanitized_command = list(command)
        effective_timeout = int(timeout_override) if timeout_override and timeout_override > 0 else self.client.timeout_seconds

        if run_options and run_options.working_directory:
            cwd = str(run_options.working_directory)
        elif self.client.working_dir:
            cwd = str(self.client.working_dir)
        else:
            cwd = None

        limit = DEFAULT_STREAM_LIMIT
        output_file_content: str | None = None
        start_time = time.monotonic()

        output_file_path: Path | None = None
        command_with_output_flag = list(command)

        if self.client.output_to_file:
            fd, tmp_path = tempfile.mkstemp(prefix="clink-", suffix=".json")
            os.close(fd)
            output_file_path = Path(tmp_path)
            flag_template = self.client.output_to_file.flag_template
            try:
                rendered_flag = flag_template.format(path=str(output_file_path))
            except KeyError as exc:  # pragma: no cover - defensive
                raise CLIAgentError(f"Invalid output flag template '{flag_template}': missing placeholder {exc}")
            command_with_output_flag.extend(shlex.split(rendered_flag))
            sanitized_command = list(command_with_output_flag)

        self._logger.debug("Executing CLI command: %s", " ".join(sanitized_command))
        if cwd:
            self._logger.debug("Working directory: %s", cwd)

        popen_kwargs: dict[str, object] = {
            "stdin": asyncio.subprocess.PIPE,
            "stdout": asyncio.subprocess.PIPE,
            "stderr": asyncio.subprocess.PIPE,
            "cwd": cwd,
            "limit": limit,
            "env": env,
        }
        if os.name == "nt":
            popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        else:
            popen_kwargs["start_new_session"] = True

        try:
            process = await asyncio.create_subprocess_exec(*command_with_output_flag, **popen_kwargs)
        except FileNotFoundError as exc:
            raise CLIAgentError(f"Executable not found for CLI '{self.client.name}': {exc}") from exc
        except OSError as exc:
            raise CLIAgentError(f"Failed to launch CLI '{self.client.name}': {exc}") from exc

        stdout_chunks: list[bytes] = []
        stderr_chunks: list[bytes] = []
        event_counter = {"bytes": 0, "steps": 0}

        def _on_stdout_chunk(chunk: bytes) -> None:
            event_counter["bytes"] += len(chunk)
            event_counter["steps"] += chunk.count(b"\n")

        writer_task = asyncio.create_task(_write_stdin_safe(process.stdin, prompt.encode("utf-8")))
        stdout_task = asyncio.create_task(
            _read_stream_incremental(process.stdout, stdout_chunks, max_bytes=limit, on_chunk=_on_stdout_chunk)
        )
        stderr_task = asyncio.create_task(
            _read_stream_incremental(process.stderr, stderr_chunks, max_bytes=limit)
        )

        async def _heartbeat() -> None:
            if progress_callback is None:
                return
            tick = 0
            while True:
                await asyncio.sleep(15.0)
                tick += 1
                elapsed = int(time.monotonic() - start_time)
                try:
                    await progress_callback(
                        float(tick),
                        f"CLI '{self.client.name}' running ({elapsed}s, {event_counter['steps']} events)",
                    )
                except Exception:
                    pass

        heartbeat_task = asyncio.create_task(_heartbeat()) if progress_callback is not None else None

        def _collect_partial() -> tuple[str, str, dict[str, Any]]:
            out_txt = b"".join(stdout_chunks).decode("utf-8", errors="replace")
            err_txt = b"".join(stderr_chunks).decode("utf-8", errors="replace")
            try:
                p_meta = self._parser.parse_partial_metadata(out_txt, err_txt)
            except Exception:
                p_meta = {}
            if isinstance(partial_state, dict):
                partial_state["stdout"] = out_txt
                partial_state["stderr"] = err_txt
                partial_state["parsed_metadata"] = p_meta
            return out_txt, err_txt, p_meta

        async def _cancel_helpers() -> None:
            tasks = [t for t in (heartbeat_task, writer_task, stdout_task, stderr_task) if t is not None]
            for t in tasks:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

        try:
            await asyncio.wait_for(
                asyncio.gather(writer_task, stdout_task, stderr_task, process.wait()),
                timeout=effective_timeout,
            )
        except asyncio.TimeoutError as exc:
            await terminate_process_tree(process)
            await _cancel_helpers()
            out_txt, err_txt, p_meta = _collect_partial()
            raise CLIAgentError(
                f"CLI '{self.client.name}' timed out after {effective_timeout} seconds",
                returncode=None,
                stdout=out_txt,
                stderr=err_txt,
                partial_metadata=p_meta,
            ) from exc
        except asyncio.CancelledError:
            with shielded_cancel_scope():
                await terminate_process_tree(process)
                await _cancel_helpers()
            _collect_partial()
            raise
        finally:
            if heartbeat_task is not None and not heartbeat_task.done():
                heartbeat_task.cancel()
                with shielded_cancel_scope():
                    await asyncio.gather(heartbeat_task, return_exceptions=True)

        duration = time.monotonic() - start_time
        return_code = process.returncode
        stdout_text = b"".join(stdout_chunks).decode("utf-8", errors="replace")
        stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="replace")

        if output_file_path and output_file_path.exists():
            output_file_content = output_file_path.read_text(encoding="utf-8", errors="replace")
            if self.client.output_to_file and self.client.output_to_file.cleanup:
                try:
                    output_file_path.unlink()
                except OSError:
                    pass

            if output_file_content and not stdout_text.strip():
                stdout_text = output_file_content

        if return_code != 0:
            recovered = self._recover_from_error(
                returncode=return_code,
                stdout=stdout_text,
                stderr=stderr_text,
                sanitized_command=sanitized_command,
                duration_seconds=duration,
                output_file_content=output_file_content,
            )
            if recovered is not None:
                return recovered

        if return_code != 0:
            p_meta = self._parser.parse_partial_metadata(stdout_text, stderr_text)
            raise CLIAgentError(
                f"CLI '{self.client.name}' exited with status {return_code}",
                returncode=return_code,
                stdout=stdout_text,
                stderr=stderr_text,
                partial_metadata=p_meta,
            )

        try:
            parsed = self._parser.parse(stdout_text, stderr_text)
        except ParserError as exc:
            p_meta = self._parser.parse_partial_metadata(stdout_text, stderr_text)
            raise CLIAgentError(
                f"Failed to parse output from CLI '{self.client.name}': {exc}",
                returncode=return_code,
                stdout=stdout_text,
                stderr=stderr_text,
                partial_metadata=p_meta,
            ) from exc

        return AgentOutput(
            parsed=parsed,
            sanitized_command=sanitized_command,
            returncode=return_code,
            stdout=stdout_text,
            stderr=stderr_text,
            duration_seconds=duration,
            parser_name=self._parser.name,
            output_file_content=output_file_content,
        )

    def _build_command(
        self,
        *,
        role: ResolvedCLIRole,
        system_prompt: str | None,
        run_options: CLIRunOptions | None = None,
    ) -> list[str]:
        _ = (system_prompt, run_options)
        base = list(self.client.executable)
        base.extend(self.client.internal_args)
        base.extend(self.client.config_args)
        base.extend(role.role_args)
        return base

    def _build_environment(self) -> dict[str, str]:
        env = os.environ.copy()
        env.update(self.client.env)
        return env

    # ------------------------------------------------------------------
    # Error recovery hooks
    # ------------------------------------------------------------------

    def _recover_from_error(
        self,
        *,
        returncode: int,
        stdout: str,
        stderr: str,
        sanitized_command: list[str],
        duration_seconds: float,
        output_file_content: str | None,
    ) -> AgentOutput | None:
        return None
