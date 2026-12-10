"""Codex-specific CLI agent hooks with explicit OS sandbox enforcement."""

from __future__ import annotations

from clink.audit import VALID_SANDBOX_MODES
from clink.models import CLIRunOptions, ResolvedCLIClient, ResolvedCLIRole
from clink.parsers.base import ParserError

from .base import AgentOutput, BaseCLIAgent, CLIAgentError


class CodexAgent(BaseCLIAgent):
    """Codex CLI agent with strict sandbox flags, working dir, reasoning effort, and JSONL recovery."""

    enforcement_kind: str = "os_sandbox"

    def __init__(self, client: ResolvedCLIClient):
        super().__init__(client)

    def _build_command(
        self,
        *,
        role: ResolvedCLIRole,
        system_prompt: str | None,
        run_options: CLIRunOptions | None = None,
    ) -> list[str]:
        _ = system_prompt
        command = list(self.client.executable)
        command.extend(self.client.internal_args)
        command.extend(self.client.config_args)

        sandbox_mode = (run_options.sandbox_mode if run_options else "read-only").strip().lower()
        if sandbox_mode not in VALID_SANDBOX_MODES:
            raise CLIAgentError(
                f"Codex CLI rejected unsupported sandbox_mode '{sandbox_mode}'. "
                f"Allowed values: {', '.join(VALID_SANDBOX_MODES)}."
            )
        command.extend(["-s", sandbox_mode])

        if run_options and run_options.working_directory:
            command.extend(["-C", str(run_options.working_directory)])

        if run_options and run_options.model:
            command.extend(["-m", run_options.model])

        if run_options and run_options.reasoning_effort:
            command.extend(["-c", f'model_reasoning_effort="{run_options.reasoning_effort}"'])

        command.extend(role.role_args)
        return command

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
        try:
            parsed = self._parser.parse(stdout, stderr)
        except ParserError:
            return None

        return AgentOutput(
            parsed=parsed,
            sanitized_command=sanitized_command,
            returncode=returncode,
            stdout=stdout,
            stderr=stderr,
            duration_seconds=duration_seconds,
            parser_name=self._parser.name,
            output_file_content=output_file_content,
        )
