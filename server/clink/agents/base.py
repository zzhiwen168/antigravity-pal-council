"""Execute configured CLI agents for the clink tool and parse output."""

from __future__ import annotations

import asyncio
import logging
import os
import shlex
import shutil
import signal
import tempfile
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

from clink.constants import DEFAULT_STREAM_LIMIT
from clink.models import CLIRunOptions, ResolvedCLIClient, ResolvedCLIRole
from clink.parsers import BaseParser, ParsedCLIResponse, ParserError, get_parser

logger = logging.getLogger("clink.agent")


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

    def __init__(self, message: str, *, returncode: int | None = None, stdout: str = "", stderr: str = "") -> None:
        super().__init__(message)
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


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
        # Prefer native .exe/.com over .cmd/.ps1 shims in the same directory
        if suffix in {".ps1", ".cmd", ".bat", ""}:
            for ext in (".exe", ".com"):
                sibling = resolved_path.with_suffix(ext)
                if sibling.is_file():
                    return [str(sibling), *args]
        if suffix == ".ps1":
            # PowerShell -File passes argv literally without cmd.exe metacharacter expansion
            ps_exe = shutil.which("powershell.exe") or shutil.which("pwsh.exe") or shutil.which("powershell")
            if ps_exe is None:
                raise CLIAgentError(
                    f"CLI '{cli_name}' resolved to PowerShell script '{resolved}', but PowerShell was not found in PATH."
                )
            return [ps_exe, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", resolved, *args]

    return [resolved, *args]


async def terminate_process_tree(process: asyncio.subprocess.Process) -> None:
    """Terminate the CLI subprocess AND all of its descendant child processes."""
    pid = process.pid
    if pid is None:
        return

    try:
        if os.name == "nt":
            try:
                killer = await asyncio.create_subprocess_exec(
                    "taskkill",
                    "/PID",
                    str(pid),
                    "/T",
                    "/F",
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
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
            await asyncio.wait_for(process.communicate(), timeout=5.0)
        except Exception:
            pass


class BaseCLIAgent:
    """Execute a configured CLI command and parse its output."""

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
    ) -> AgentOutput:
        # Files and images are already referenced in the prompt by the tool; they are
        # accepted here only to keep parity with SimpleTool callers.
        _ = (files, images)
        command = self._build_command(role=role, system_prompt=system_prompt, run_options=run_options)
        env = self._build_environment()
        command = resolve_executable_command(command, self.client.name)

        sanitized_command = list(command)

        if run_options and run_options.working_directory:
            cwd = str(run_options.working_directory)
        elif self.client.working_dir:
            cwd = str(self.client.working_dir)
        else:
            cwd = None

        limit = DEFAULT_STREAM_LIMIT
        stdout_text = ""
        stderr_text = ""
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
        if os.name != "nt":
            popen_kwargs["start_new_session"] = True

        try:
            process = await asyncio.create_subprocess_exec(*command_with_output_flag, **popen_kwargs)
        except FileNotFoundError as exc:
            raise CLIAgentError(f"Executable not found for CLI '{self.client.name}': {exc}") from exc
        except OSError as exc:
            raise CLIAgentError(f"Failed to launch CLI '{self.client.name}': {exc}") from exc

        try:
            stdout_bytes, stderr_bytes = await asyncio.wait_for(
                process.communicate(prompt.encode("utf-8")),
                timeout=self.client.timeout_seconds,
            )
        except asyncio.TimeoutError as exc:
            await terminate_process_tree(process)
            raise CLIAgentError(
                f"CLI '{self.client.name}' timed out after {self.client.timeout_seconds} seconds",
                returncode=None,
            ) from exc
        except asyncio.CancelledError:
            await terminate_process_tree(process)
            raise

        duration = time.monotonic() - start_time
        return_code = process.returncode
        stdout_text = stdout_bytes.decode("utf-8", errors="replace")
        stderr_text = stderr_bytes.decode("utf-8", errors="replace")

        if output_file_path and output_file_path.exists():
            output_file_content = output_file_path.read_text(encoding="utf-8", errors="replace")
            if self.client.output_to_file and self.client.output_to_file.cleanup:
                try:
                    output_file_path.unlink()
                except OSError:  # pragma: no cover - best effort cleanup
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
            raise CLIAgentError(
                f"CLI '{self.client.name}' exited with status {return_code}",
                returncode=return_code,
                stdout=stdout_text,
                stderr=stderr_text,
            )

        try:
            parsed = self._parser.parse(stdout_text, stderr_text)
        except ParserError as exc:
            raise CLIAgentError(
                f"Failed to parse output from CLI '{self.client.name}': {exc}",
                returncode=return_code,
                stdout=stdout_text,
                stderr=stderr_text,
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
