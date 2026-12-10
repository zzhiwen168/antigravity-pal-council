---
name: pal-dev-workflow
description: >-
  On-demand architecture-first collaborative engineering workflow pairing Antigravity (main architect,
  executor, and release gatekeeper) with external reasoning models via PAL MCP Server (`codereview`,
  `consensus`, `thinkdeep`, `chat`), local agentic CLIs via `clink` (default `codex`, with
  `read-only` / `workspace-write` sandbox + host audit), and fresh read-only Gemini subagents.
  Activate ONLY when the user explicitly requests this workflow (e.g., "走 PAL 协作流程",
  "PAL 双审", "交叉审查", "按发布门禁走", "严格开发闭环", "定向复审", or "PAL dev workflow").
  Do NOT auto-activate on ordinary coding requests.
---

# PAL Multi-Model Collaborative Development Workflow (On-Demand)

Structured, cross-platform engineering loop combining **Antigravity** (main architect, implementer,
evidence verifier, CLI safety auditor, and pragmatic release gatekeeper), a **fresh read-only Gemini
subagent** (contract & scope reviewer), and **external high-reasoning models via `pal-mcp`** using
**complexity-based hybrid routing** between direct PAL HTTP APIs (fast, low-token, multi-model
`consensus`) and sandboxed local CLIs via `clink` (default `codex`, full-repo autonomous search/edits
with structured `audit_trail`).

---

## Core Principles

1. **Architecture First (架构优先)**
   - Before designing changes OR dispatching any rework fix, explicitly assess whether the root cause
     is an **architectural/design flaw** (wrong abstraction boundary, split state ownership, broken
     contract, or accumulating special-case band-aids) vs. a localized defect.
   - Never pile local patches onto a broken design — stop and align with the user on an architectural fix.
2. **Pragmatic Release Gatekeeping, Not Adversarial Red-Teaming (务实发布门禁)**
   - Reviews exist to catch **real defects** (deterministic bugs, regressions, concurrency/security/data
     risks, contract violations) — never to nitpick taste, invent impossible hypotheticals, or
     re-litigate settled design trade-offs.
   - Returning `PASS` with zero blocking findings on clean, spec-compliant code is an optimal outcome.
3. **Fresh Windows, Diff-First Context & Bounded Convergence (全新隔离窗口 + 2 轮硬熔断)**
   - **Never reuse a long `continuation_id` for independent code reviews or rework verification** (reusing
     multi-turn threads snowballs input tokens and biases the reviewer). Start a **fresh review call**
     passing a compact `git diff` file + only the minimum relevant files.
   - Rework uses a **Targeted Verification Pass (定向复审)** bounded strictly to the verified defect
     list and the incremental fix diff, with a hard ceiling of **2 rework rounds**.

---

## Risk Tiers, Complexity Routing (API vs CLI) & Reasoning Effort

Automatically choose between **direct PAL HTTP API** and **local CLI (`clink`, default `codex`)**
according to task complexity (and respect the user's `PAL_REVIEW_ROUTING_MODE` setting in PAL Council
Sidecar: `auto` / `api_only` / `cli_preferred`):

| Tier | Scope | Default Execution Channel (`auto`) | Reasoning Depth | Review / Audit Pattern |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 0** | 1–2 line typo, comment, constant, copy fix (zero behavioral impact) | Antigravity direct | N/A | Skip workflow |
| **Tier 1** | Single-module feature/fix, clear diff, or **Targeted Fix Verify (Round 1–2)** | **PAL Direct API** (`codereview` / `chat`) — fast, low-token, single round-trip | Omit `thinking_mode` (`xhigh`) | Parallel Dual-Review (Fresh Gemini `research` Subagent + Fresh PAL API model) |
| **Tier 2A** | Architecture trade-offs, multi-option design decisions, tech selection | **PAL Direct API `consensus`** — parallel multi-model debate (2+ models) | Omit `thinking_mode` (`xhigh`) | Mandatory Architecture Gate + Multi-model `consensus` |
| **Tier 2B** | Cross-module refactor, public contract/schema change, implicit caller impact, deep repo-wide root-cause audit, or delegated multi-file edits | **`clink(cli_name="codex")`** with explicit `working_directory` & `sandbox_mode` (`read-only` for audit; `workspace-write` when delegating edits) | Omit `reasoning_effort` (`xhigh`) or `"max"` | Autonomous repo-wide CLI inspection/edits + **Mandatory Antigravity Post-CLI Safety Audit**; read-only failure falls back to PAL API + Gemini `research` |

### Hybrid Routing & Fail-Safe Rules
- **Respect `PAL_REVIEW_ROUTING_MODE`**: `api_only` disables CLI routing; `cli_preferred` prefers `clink` (`PAL_PREFERRED_CLI`, default `codex`) for Tier 1+ reviews; `auto` uses the table above.
- **Read-only CLI Fallback**: When `sandbox_mode="read-only"` fails (CLI not installed, auth issue, or timeout), seamlessly fall back to **PAL Direct API (`codereview` / `chat`) + Fresh Gemini `research` subagent** so delivery is never blocked.
- **NEVER Blindly Retry a Failed Write Call**: When `sandbox_mode="workspace-write"` exits non-zero or times out, **DO NOT** automatically retry on another CLI or API (partial disk mutations may already exist!). First inspect `audit_trail.files_changed_observed` and `git status`/`git diff`, clean up or revert partial edits, and then decide next steps.
- **Reasoning Effort Rule**: Never downgrade `thinking_mode` / `reasoning_effort` to `low` or `medium` unless the user explicitly asks for faster/lighter reasoning. Omit it so the user's configured default (`xhigh` with `floor` protection) applies automatically.

### Mandatory Antigravity Post-CLI Safety Audit Gate
Whenever `clink` runs with `sandbox_mode="workspace-write"` OR returns `audit_trail.requires_host_review == true`, Antigravity MUST audit the CLI's actions BEFORE accepting any changes:
1. **Check Executed Commands**: Inspect `audit_trail.commands_executed` and `audit_trail.high_risk_commands`. Reject or investigate any destructive delete, remote git push/force-reset, piped remote script execution, or command touching files outside `working_directory`.
2. **Verify Independent Filesystem Diff**: Compare `audit_trail.files_changed_observed` (independent pre/post `git status --porcelain=v1 -uall`) with `audit_trail.files_changed_reported`, and run `git diff` + inspect any newly created untracked files.
3. **Check Scope & Audit Completeness**: If `audit_trail.audit_complete == false`, do NOT auto-accept—inspect the entire working tree diff manually. Confirm all edits stay within the approved Whitelist and `Non-Goals` with zero hardcoded secrets or regressions.
4. **Re-run Verification**: Run project tests/build/lint yourself after reviewing the diff; revert any unsafe or out-of-scope edits immediately.

---

## Severity & Gatekeeping Rubric (Shared Across All Reviewers)

Every blocking finding MUST cite an exact `file:line` and a realistic trigger path:

| Severity | Definition | Blocks Delivery? |
| :--- | :--- | :--- |
| **`Blocker`** | Deterministic bug, crash/deadlock/data loss, concrete security vulnerability, unfulfilled core contract/acceptance criterion, blacklist violation, or failing test/build. Add `[Architectural]` if systemic. | **Yes** |
| **`Major`** | Missing error handling on realistic paths, clear performance/resource regression, concrete caller breakage, or core logic with zero test coverage. Must provide a realistic trigger path (no "what if a future caller misuses this"). Add `[Architectural]` if systemic. | **Yes** (after Orchestrator verification) |
| **`Non-blocking Note`** | Naming/style preferences, defensive checks for unreachable states, optional micro-optimizations, alternative abstractions, or deferrable polish. | **Never** (report as note only; never trigger rework) |

---

## Workflow A: Standalone Code Review (独立代码审查)

Use when the user asks to review existing code, a PR, a commit, or a specific module:

1. **Prepare Context**: Inspect target files and generate a clean diff snapshot (e.g. `git diff`
   saved to a scratch/tmp file on D: or workspace temp) if reviewing changes. Clarify review focus
   and risk tier.
2. **Assemble Gatekeeper Prompt**: Follow [references/pal-review-template.md](./references/pal-review-template.md)
   in **`Full Review`** mode. Include scope, settled trade-offs / `Non-Goals`, and diff/file paths.
3. **Invoke Fresh PAL Review**:
   - Call `listmodels` if unsure which external model IDs are configured.
   - Invoke PAL `codereview` (or `chat` with `absolute_file_paths` for single-shot review) with
     **no prior `continuation_id`** and **omit `thinking_mode`** (uses configured `xhigh`).
   - Pass the diff file + targeted changed files via `relevant_files` / `absolute_file_paths` —
     do **not** dump huge raw files inline in the prompt.
4. **Orchestrator Evidence Verification**: Verify every cited `file:line` directly in the codebase,
   filter false positives and style nits, flag any `[Architectural]` root cause, and present a
   prioritized report to the user.

---

## Workflow B: End-to-End Development Loop (端到端研发闭环)

`Phase 1 (Plan & Architecture Gate) -> Confirm -> Phase 2 (Implement & Snapshot) -> Phase 3 (Parallel Dual-Review) -> Phase 4 (Verdict, Architecture Gate & Bounded Rework <= 2) -> Final Report & Retrospective`

### Phase 1: Architecture-First Analysis & Planning
1. Inspect the relevant codebase, contracts, callers, and existing tests.
2. **Mandatory Architecture Assessment**: Determine whether this is a localized change or requires
   an architectural boundary adjustment. For Tier 2 design trade-offs, optionally run PAL `consensus`
   across 2+ external models before finalizing the plan.
3. Present a concise plan to the user covering:
   - Goal, root cause, and architectural assessment
   - Core design & interface contracts
   - **Settled Trade-offs & Non-Goals (本轮明确不做)** — locked boundaries all reviewers must respect
   - **Whitelist (allowed files)** and **Blacklist (forbidden files)**
   - Risk Tier (Tier 1 vs. Tier 2) and verification commands (`test` / `build` / `lint`)
4. **Confirmation Gate**: Wait for user confirmation before editing code (unless the user already
   approved execution upfront).

### Phase 2: Implementation, Local Verification & Diff Snapshot
1. Implement strictly within the confirmed Whitelist and contracts (respecting Blacklist & Non-Goals).
2. Run all planned verification commands (`test`, `build`, `lint`) and capture actual results.
3. Save a clean snapshot diff (`git diff` + list of untracked new files) to a temporary diff file
   so both reviewers inspect the exact same state.

### Phase 3: Parallel Role-Split Cross-Review (Fresh Windows)
Launch **both** reviewers in **parallel** in the same turn with strictly non-overlapping roles
(skip Reviewer 1 only if the user explicitly opts out of dual review):

1. **Reviewer 1 — Fresh Gemini Subagent (Contract, Scope & Business Consistency)**:
   - Use [references/gemini-subagent-review-template.md](./references/gemini-subagent-review-template.md).
   - Call `invoke_subagent` with `TypeName: "research"`, `Role: "Contract & Scope Reviewer"`.
   - Provide: approved spec, locked `Non-Goals`, whitelist/blacklist, changed file paths, diff file
     path, and actual test results.
2. **Reviewer 2 — Fresh External Reviewer (PAL Direct API or `clink` Codex CLI)**:
   - Use [references/pal-review-template.md](./references/pal-review-template.md) in
     **`Cross-Review Reviewer 2`** mode.
   - **Tier 1 (clear diff, localized scope)**: Invoke PAL `codereview` (or `chat` with
     `absolute_file_paths`) in a **brand-new call** (no reused `continuation_id`), omitting
     `thinking_mode` (`xhigh`).
   - **Tier 2B (cross-module refactor, hidden caller risk, repo-wide verification)**: Invoke
     `clink(cli_name="codex", role="codereviewer", working_directory="<repo_root>", sandbox_mode="read-only")`
     (or `sandbox_mode="workspace-write"` only when intentionally delegating multi-file fixes to Codex,
     followed by the Mandatory Post-CLI Safety Audit Gate). If a `read-only` CLI call fails or is
     unavailable, fall back immediately to PAL `codereview`.
3. Stop calling tools and wait for both reviews to complete.

### Phase 4: Orchestrator Verdict, Architecture Gate & Bounded Rework

#### Step 4.1: Evidence Verification & Filtering (No Blind Union)
- Verify every cited `file:line` against actual code yourself.
- Reject or downgrade to `Non-blocking Note`: unverified speculation, taste/naming preferences, or
  complaints about locked `Non-Goals` that do not prove a deterministic defect.
- Retain ONLY verified `Blocker` and `Major` issues.

#### Step 4.2: Mandatory Architecture Stop-Loss Gate
Before patching any verified finding, ask:
> **Does fixing this require ugly special-case workarounds because the underlying abstraction,
> state ownership, or contract is broken?**
- **If YES**: STOP immediately. Do NOT patch. Escalate to the user with `[Architectural]` evidence,
  why local patching would degrade the codebase, and clean architectural options.
- **If NO**: Proceed to Step 4.3.

#### Step 4.3: Bounded Targeted Rework (Hard Ceiling = 2 Rounds)
- **0 verified `Blocker`/`Major`**: Proceed directly to Step 4.4 (`PASS`).
- **Tiny deterministic local polish (1–5 lines, zero behavioral risk)**: Fix directly, re-run
  tests, and proceed to Step 4.4.
- **Verified `Blocker`/`Major` requiring rework (`rework_round` starts at 0, max = 2)**:
  - **If `rework_round < 2`**:
    1. Increment `rework_round` (`1` or `2`) and snapshot pre-fix state so you can generate an
       incremental diff (`fix-round-<N>.diff`).
    2. Apply ONLY the targeted fixes for the verified defect list (no unrelated refactoring).
    3. Re-run all tests/build/lint and save the incremental diff.
    4. Run a **Single-Window Targeted Verification Pass (定向复审)**:
       - Use [references/pal-verify-fix-template.md](./references/pal-verify-fix-template.md).
       - Call a **fresh PAL external model** (no reused `continuation_id`) with ONLY: the verified
         defect list, `fix-round-<N>.diff`, touched file paths, and re-run test results.
       - Strictly forbid fresh open-ended auditing of untouched code.
    5. Return to Step 4.1 with the verifier's verdict.
  - **If `rework_round == 2` and verified `Blocker`/`Major` still remain (Circuit Breaker)**:
    - **STOP looping immediately.** Escalate to the user with remaining evidence, architectural
      assessment, decision options, and a mandatory rework retrospective.

#### Step 4.4: Final Delivery Report & Rework Retrospective
Report concisely to the user:
1. **改动摘要**：关键修改与可点击 `file:///` 文件链接。
2. **验证结果**：实际执行的测试、构建、lint 命令与结果。
3. **评审结论**：双审结果、架构健康度确认、以及已过滤的非阻塞备注（如有）。
4. **返工复盘与提效建议（仅当发生 ≥1 轮返工或熔断时必填）**：
   - 返工轮次与根因分类（前置架构缺口 / 规格遗漏 / 实现偏差 / 测试未前置）；
   - 架构评估（已根治 / 局部缺陷 / 待排期架构债）；
   - 1–2 条可沉淀的防再犯改进动作。
