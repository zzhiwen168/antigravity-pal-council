"""Claude-specific CLI agent hooks with tool-permission enforcement."""

from __future__ import annotations

from clink.audit import VALID_SANDBOX_MODES
from clink.models import CLIRunOptions, ResolvedCLIRole
from clink.parsers.base import ParserError

from .base import AgentOutput, BaseCLIAgent, CLIAgentError


class ClaudeAgent(BaseCLIAgent):
    """Claude CLI agent with explicit read-only vs workspace-write tool permission mapping.

    Note: Claude CLI enforces boundaries via `--permission-mode` and `--disallowedTools`
    (tool-permission boundary, NOT an OS kernel sandbox like Codex `-s`).
    """

    enforcement_kind: str = "tool_permission"

    def _build_command(
        self,
        *,
        role: ResolvedCLIRole,
        system_prompt: str | None,
        run_options: CLIRunOptions | None = None,
    ) -> list[str]:
        command = list(self.client.executable)
        command.extend(self.client.internal_args)
        command.extend(self.client.config_args)

        sandbox_mode = (run_options.sandbox_mode if run_options else "read-only").strip().lower()
        if sandbox_mode not in VALID_SANDBOX_MODES:
            raise CLIAgentError(
                f"Claude CLI rejected unsupported sandbox_mode '{sandbox_mode}'. "
                f"Allowed values: {', '.join(VALID_SANDBOX_MODES)}."
            )

        if "--permission-mode" not in self.client.config_args:
            if sandbox_mode == "read-only":
                command.extend(
                    [
                        "--permission-mode",
                        "plan",
                        "--disallowedTools",
                        "Edit,Write,NotebookEdit,Bash",
                        "--permission-prompts",
                        "none",
                    ]
                )
            else:
                command.extend(["--permission-mode", "acceptEdits", "--permission-prompts", "none"])

        if run_options and run_options.model and "--model" not in self.client.config_args:
            command.extend(["--model", run_options.model])

        if run_options and run_options.reasoning_effort and "--effort" not in self.client.config_args:
            effort = "low" if run_options.reasoning_effort == "minimal" else run_options.reasoning_effort
            command.extend(["--effort", effort])

        if system_prompt and "--append-system-prompt" not in self.client.config_args:
            command.extend(["--append-system-prompt", system_prompt])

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
