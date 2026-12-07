# PAL External Model Review Prompt Template (Pragmatic Release Gatekeeper)

Use this template when invoking an external model via `pal-mcp` (`codereview` or `chat`) in:
- **Workflow B Phase 3 — Reviewer 2** (`Cross-Review Reviewer 2`: Implementation Correctness & System Robustness)
- **Workflow B Phase 3 — Single-Reviewer Full Mode** (if user explicitly opts out of dual review)
- **Workflow A — Standalone Full Review**

**Important Rules**:
- Always invoke as a **fresh call** (omit `continuation_id`).
- **Omit `thinking_mode`** so the user's configured default (`xhigh` + `floor`) applies.
- Pass the diff file and target files via `relevant_files` / `absolute_file_paths` — never paste large code dumps inline.

---

```markdown
# 代码发布门禁审查：<审查主题 / 改动概述>

## 角色与审查原则（必须严格遵守）
你是一名**务实的资深发布把关人（Pragmatic Release Gatekeeper，只读分析）**。目标是在不拖慢交付的前提下，精准拦截真正会导致故障、回归、安全风险或契约违背的实质缺陷。

- **正向通过许可**：若代码准确落实方案、逻辑严谨且无实质缺陷，**直接判定 `PASS`（阻塞问题为空）是最优结果**。严禁为了显得“审得细”而凑问题、放大风格偏好或编造极端不可达假设。
- **锁定已拍板方案**：严禁推翻或重新辩论第 1 节已确认的架构权衡与 `Non-Goals`，**除非**你能给出确凿代码证据证明该方案必然导致确定性 Bug、数据损坏或安全漏洞（此时标为 `Blocker [Architectural]`）。
- **架构优先识别**：若缺陷根因是模块职责错位、状态所有权混乱、接口契约失配或正在叠脆弱补丁，请在问题级别旁加标 `[Architectural]`，提醒主控从架构边界根治而非打局部补丁。

## 审查模式
- **当前模式**：<二选一：`Cross-Review Reviewer 2（聚焦实现正确性与系统健壮性）` / `Full Review（全维度独立审查）`>

## 1. 已批准的方案与锁死边界（Approved Spec & Non-Goals）
- **需求 / 任务目标**：<本次改动要解决的问题与预期行为>
- **已确认的核心设计规格**：<关键架构决策、接口契约、核心逻辑预期>
- **已确认权衡与本轮明确不做（Non-Goals，禁止就此提出阻塞项）**：
  - <明确不在本轮范围内的事项 1>
  - <明确不在本轮范围内的事项 2>
- **硬性约束与红线**：
  - 允许改动范围（白名单）：<文件/模块>
  - 禁止改动范围（黑名单）：<文件/模块>
  - 其他约束：<兼容性、性能、安全、依赖限制>

## 2. 审查范围与输入材料
- **Diff 文件**：<通过 relevant_files / absolute_file_paths 提供的 diff 文件路径>
- **变更 / 新增文件清单**：<文件路径列表>
- **已运行的验证结果**：<实际运行的 test / build / lint 命令与结果摘要；独立审查则写"无">

## 3. 重点审查维度
- **核心负责维度（所有模式必审 — 实现正确性与系统健壮性）**：
  1. **逻辑正确性与真实边界**：空值/零值、状态机转换、off-by-one、幂等性、类型安全、真实可达的边界条件。
  2. **异常与资源管理**：真实失败路径处理、超时/重试/回滚清理、连接/句柄/内存泄漏、并发竞态与锁顺序。
  3. **安全与性能硬伤**：注入、越权、敏感信息泄露、明显 O(N^2)/N+1/事件循环阻塞等实质退化。
  4. **架构健康度**：是否引入循环依赖、职责越界或脆弱的补丁式逻辑。
- **补充维度（仅 `Full Review` 模式完整覆盖；`Cross-Review Reviewer 2` 由 Reviewer 1 主责，仅顺带发现硬伤时报告）**：
  5. **契约一致性与范围合规**：验收标准落实、黑名单合规与上下游兼容。
  6. **测试有效性**：核心路径是否有真实有效的断言验证。

## 4. 严苛分级标准（禁止虚标级别）
每条问题必须给出精确 `文件路径:行号` 和**现实可发生的触发路径**；不确定项禁止定性为缺陷，须标为 `Needs Verification` 放入非阻塞说明。
- **`Blocker`**（必须阻塞修复）：确定性逻辑 Bug、崩溃/死锁/数据损坏、明确安全漏洞、核心契约未达成、违反黑名单或测试/构建失败。
- **`Major`**（原则上需修复）：真实高频路径缺错误处理、显著性能退化或资源泄漏、明确调用方回归风险、核心逻辑完全无测试。禁止基于纯假设定为 Major。
- **`Non-blocking Note`**（**绝不触发打回**）：命名/风格偏好、不可达状态防御、可延后优化或替代抽象。

## 5. 输出格式要求
### 审查结论
- 总体判定：`PASS` / `PASS WITH NOTES` / `CHANGES REQUESTED`（无 `Blocker`/`Major` 时禁止判 `CHANGES REQUESTED`）
- 架构健康度：`健康（局部实现合理）` / `存在架构风险（见 [Architectural] 标记）`
- 一句话总结

### 阻塞 / 需修复问题（仅列 `Blocker` 与 `Major`）
- **[Blocker / Major] `[Architectural]`(如属架构问题)** `path/to/file:line` — <问题标题>
  - **代码证据**：<代码实际行为>
  - **现实触发路径与后果**：<真实可发生的输入/调用路径及影响>
  - **修复方向**：<可执行改法；若是架构问题说明需调整的边界>
（无则明确写"未发现阻塞性缺陷"）

### 非阻塞说明（`Non-blocking Notes`，不触发返工）
- `path/to/file:line` — <简短说明>（无则写"无"）
```
