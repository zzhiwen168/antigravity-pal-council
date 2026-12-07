# PAL Targeted Fix Verification Template (定向复审 — Fresh Window)

Use this template ONLY in Workflow B Phase 4.3 after Rework Round 1 or Round 2 (`rework_round <= 2`).
Always invoke PAL in a **brand-new call** (omit `continuation_id`) with ONLY:
- The verified defect list from the prior round
- The incremental fix diff (`fix-round-<N>.diff`) and touched file paths
- Re-run verification command results

---

```markdown
# 定向修复复审（Rework Round <1 或 2> / 上限 2 轮）

## 角色与严格边界（必须严格遵守）
你是一名**定向修复核验员（只读模式）**。本次**不是**全量代码审查，而是针对上一轮已确认缺陷的**定向收口验证**。

### 你的唯一 3 项职责
1. **逐项验收原问题**：确认第 1 节列出的每一条 `Blocker` / `Major` 是否已被彻底、正确修复。
2. **核查增量回归**：检查**本次增量修复 Diff 本身**是否引入新的确定性 Bug、回归风险或黑名单越界。
3. **架构止损判断**：检查本次修复是否退化为“叠床架屋的脆弱特判/打补丁”（如是，标记 `[Architectural]` 并判定 `ESCALATE [ARCHITECTURAL]`，立即叫停局部返工）。

### 硬性禁令（严禁越界）
- **严禁**对未改动的存量代码展开新一轮发散性全量审计。
- **严禁**推翻已拍板的设计决策、`Non-Goals` 或上一轮已确认的修复方向。
- **严禁**将命名/风格偏好或假设性极端场景升级为阻塞项。
- **正向通过许可**：若第 1 节所有问题已修透，且增量改动无新回归、无架构退化，直接判定 `PASS`。

## 1. 上一轮待核验的问题清单（仅核验以下项）
1. **[Blocker / Major]** `<问题标题>` — `path/to/file:line`
   - 原问题描述：<上一轮实证确认的缺陷>
   - 预期修复标准：<什么状态算彻底修好>
2. **[Blocker / Major]** `<问题标题>` — `path/to/file:line`
   - 原问题描述：<...>
   - 预期修复标准：<...>

## 2. 本轮修复范围与材料
- **本轮增量修复 Diff 文件**：<通过 relevant_files / absolute_file_paths 传入的 `fix-round-N.diff`>
- **本轮改动文件清单**：<仅本次修复触碰的文件>
- **允许范围与黑名单红线**：<白/黑名单限制>
- **已运行的复测结果**：<本次修复后实际运行的 test / build / lint 摘要>

## 3. 输出格式要求
### 复审结论
- 总体判定：`PASS` / `CHANGES REQUESTED` / `ESCALATE [ARCHITECTURAL]`
  - `PASS`：所有原问题已修透，增量改动无新回归、无架构退化。
  - `CHANGES REQUESTED`：仍有原问题未修透，或本次增量改动引入了新的局部 `Blocker`/`Major` 回归。
  - `ESCALATE [ARCHITECTURAL]`：修复暴露深层架构/契约矛盾，继续局部打补丁只会劣化系统，应立即停机升级架构方案。
- 一句话总结

### 原问题逐项核验结果
- **问题 1**：`[FIXED / PARTIAL / UNRESOLVED]` — `path/to/file:line`（代码实证与缺口说明）
- **问题 2**：`[FIXED / PARTIAL / UNRESOLVED]` — `path/to/file:line`

### 本次增量修复引入的新问题 / 架构风险（仅限本次修复 Diff）
- **[Blocker / Major] `[Architectural]`(如属架构问题)** `path/to/file:line` — <问题标题>
  - **代码证据与触发路径**：<...>
  - **处理建议**：<...>
（无则明确写"无"）
```
