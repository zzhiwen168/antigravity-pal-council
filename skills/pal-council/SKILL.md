---
name: pal-council
description: Run multi-model deliberation, consensus debates, cross-model code reviews, deep thinking, and second opinions via the PAL MCP Server (using the user's configured OpenAI-compatible API endpoint, Ollama, LM Studio, or OpenRouter). Use when the user asks for multi-model consensus, a second opinion from another model, cross-model code review, or PAL MCP tools.
---

# PAL Multi-Model Council

Use the `pal-mcp` MCP server to consult external models for second opinions, structured debates, and cross-model reviews.

## Core Tools

- **`listmodels`**: Inspect which models and aliases are currently available from the user's `.env` and `conf/custom_models.json`. Run this first if unsure which model names are configured.
- **`consensus`**: Convene a multi-model panel/debate on architecture, product tradeoffs, or pre-implementation design decisions. Specify 2+ models from `listmodels` (with `for`, `against`, or `neutral` stances when helpful) and synthesize agreements, disagreements, and blind spots.
- **`codereview`**: Get an independent external model's code review on critical changes, security-sensitive logic, or tricky bugs.
- **`thinkdeep`** / **`debug`** / **`planner`** / **`challenge`**: Use for second-opinion deep analysis, root-cause debugging, implementation planning, or devil's-advocate pressure testing.
- **`chat`**: Ask a specific external model a direct follow-up question, reusing `continuation_id` to preserve multi-turn context across tools.
- **`clink`**: Bridge a request to an installed local AI CLI (`codex` default, `claude`, `gemini`) for full-repository autonomous exploration or workspace edits. Always pass `working_directory` (absolute repo path) and explicit `sandbox_mode` (`"read-only"` for safe repo-wide audit; `"workspace-write"` when permitting edits subject to Antigravity auditing `audit_trail.commands_executed`, `audit_trail.files_changed_observed`, and `git diff`). Supports optional `model` and `reasoning_effort` (`xhigh` default).

## Choosing Between Direct PAL API vs `clink` CLI

- **Direct PAL API (`codereview` / `chat` / `thinkdeep` / `consensus`)**: Prefer for single-module reviews, targeted fix verification, fast second opinions, and multi-model `consensus` debates (faster, lower token cost, cross-model).
- **`clink` (`codex` preferred)**: Prefer for Tier 2B complex cross-module refactors, hidden caller impact audits, or delegated multi-file edits where autonomous repository search (`rg`, test runs) prevents missing context. If a `read-only` CLI call fails or is not installed, fall back to direct PAL API; if a `workspace-write` CLI call fails, inspect `audit_trail.files_changed_observed` & `git status` first—never blindly retry onto another backend.

## Reasoning Depth (`thinking_mode` / `reasoning_effort`)

- Default reasoning effort across PAL tools is **`xhigh`** (protected by `REASONING_EFFORT_POLICY=floor` by default).
- **Omit `thinking_mode`** (or pass `"xhigh"`) unless the user explicitly asks for a different tier; do **not** downgrade to `low` or `medium` on your own.
- OpenAI-compatible Chat Completions uses internal SSE stream aggregation (`PAL_OPENAI_INTERNAL_STREAMING=true`) by default so long `xhigh` / `max` thinking runs avoid proxy/Cloudflare 524 idle timeouts.

## Dashboard, Telemetry & Configuration

- **PAL Council Panel** (left sidebar **Plugins → PAL Council**): Inspect persistent call history, token & estimated cost analytics, daily/hourly trends, multi-model collaboration groups, and visually manage all provider API keys and model catalogs (`custom`, `openrouter`, `openai`, `gemini`, `xai`, `azure`, `dial`).
- **Usage Log**: `~/.gemini/config/plugins/pal-mcp/server/logs/usage_history.jsonl` (retains up to 5,000 records / 6 MiB). Covers all external model calls and `clink` CLI runs (when a CLI does not report tokens, `usage_source` is marked `unknown` rather than `0` billed). Prompt preview logging is **OFF by default** for privacy (`PAL_LOG_PROMPT_PREVIEW=true` opts in with automatic secret redaction).
- **Configuration Files**:
  - Provider endpoints, keys, locale (`LOCALE=zh-CN`), and tool toggles: `~/.gemini/config/plugins/pal-mcp/server/.env`
  - Model catalogs & aliases: `~/.gemini/config/plugins/pal-mcp/server/conf/*_models.json`
  - Optional per-model pricing table (USD/CNY): `~/.gemini/config/plugins/pal-mcp/server/conf/usage_pricing.json`

After saving changes in `.env` or `conf/*_models.json`, toggle [PAL Multi-Model Council](customization://pal-mcp) **Off → On** in Customizations so the MCP server reloads the updated provider/model configuration cleanly.
