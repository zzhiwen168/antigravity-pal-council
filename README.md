# PAL Multi-Model Council for Antigravity

一个面向 **Google Antigravity** 的多模型协同插件（基于开源项目 [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server) v9.8.2 封装与深度增强），提供多模型共识辩论（`consensus`）、跨模型代码审查（`codereview`）、深度推理（`thinkdeep`）、按需触发的双审研发协作工作流（`pal-dev-workflow`）以及独立可视化侧边栏面板 **PAL Council**。

> **A self-contained Google Antigravity plugin** combining PAL MCP Server with a native Sidecar dashboard for visual multi-provider configuration, persistent call/token/TTFT/cost analytics, one-click SSE + `reasoning_effort` compatibility probing, optional transient-503 fallback routing, and an on-demand parallel dual-review engineering workflow.

---

## 核心特性 / Features

### 1. 多模型协同 MCP 工具（非阻塞并发 + 可选故障降级）
- **`consensus`**：召集多个外部模型按正方 / 反方 / 中立立场展开共识辩论与交叉评审；支持由 `PAL_CONSENSUS_CONCURRENCY`（默认 `2`，范围 `1–5`）控制的受控并行查询，设为 `1` 可恢复经典逐步串行模式。
- **`codereview` / `precommit`**：让外部模型独立审查关键代码、安全边界与提交前变更。
- **`thinkdeep` / `debug` / `planner` / `challenge`**：跨模型深度推理、根因排查、分步规划与反方压力测试。
- **`chat` / `clink` / `apilookup` / `listmodels`**：单模型对话、本地 AI CLI 沙箱桥接与模型能力查询，支持跨工具 `continuation_id` 上下文延续。
- **API + CLI 混合智能路由（`clink` 加固版）**：
  - 按任务复杂度自动分流（默认 `PAL_REVIEW_ROUTING_MODE=auto`，首选 `PAL_PREFERRED_CLI=codex`）：常规单模块审查与多模型 `consensus` 走直连 API（快、省 Token）；跨多模块重构与全库调用链深挖自动切换 `clink` 本地 CLI（支持 `working_directory`、`sandbox_mode=read-only|workspace-write`、`model` 与 `reasoning_effort`）。
  - **独立安全审计链（`audit_trail`）**：`clink` 彻底移除危险的 `--dangerously-bypass-approvals-and-sandbox` / `--yolo` 默认参数；执行前后独立对比 `git status --porcelain=v1 -uall` 并在元数据裁剪前持久化提取命令清单、高危命令标记与观测文件变更列表，由 Antigravity 逐项安全审核；Windows/POSIX 超时或取消时自动查杀整棵子进程树，失败的写调用绝不静默重试到其他通道。
- **非阻塞执行与上下文隔离**：所有外部模型同步 SDK 调用均通过 `contextvars.copy_context()` + `asyncio.to_thread()` 移出 MCP 主事件循环，并发调用互不阻塞且遥测归属 100% 精准隔离；新开无 `continuation_id` 的工作流线程严格重置历史状态，杜绝跨会话上下文串扰。
- **可选备用模型自动降级（`PAL_FALLBACK_MODEL`）**：默认留空不擅自切换；当你在面板配置备用模型后，主模型在瞬态 503 / 502 / 504 / 524 / 超时耗尽抖动重试后自动切换备用模型，并在调用流水与看板中明确记录 `model_requested` vs 实际 `model_used` 及降级原因。

### 2. 按需触发的工程协作双审工作流（`skills/pal-dev-workflow`）
- **仅按需手动触发**（普通轻量编码不自动介入；当你明确提出「走双审 / 按 PAL 协作流程 / 严格评审」时激活）。
- **Architecture-First & 风险分级（Tier 0 / 1 / 2）**：高风险或跨模块改动先对齐方案并锁定 `Non-Goals` 与白黑名单。
- **职责互补的并行双审**：同时派出全新只读 Antigravity `research` 子代理（专审契约、范围、兼容与测试）+ 全新隔离窗口的 PAL 外部模型（专审逻辑正确性、并发、安全与性能，默认 `xhigh`），避免长线程上下文滚雪球。
- **定向增量 Diff 复审 & 2 轮硬熔断**：返工复审只校验原缺陷清单与增量修复 Diff，最多 2 轮；遇到 `[Architectural]` 结构性问题立即止损升级，并在返工后强制输出根因复盘。

### 3. 原生侧边栏可视化面板（PAL Council Sidecar）
- **1. 调用记录与用量看板**：
  - 持久化 JSONL 记录每次外部模型与 `clink` CLI 调用，**点击任意一行原地展开完整诊断详情**（`continuation_id`、`call_group_id`、请求模型 vs 实际模型、降级标记与原因、思考档位、**思考占比 `reasoning/output %`**、**缓存命中率 `cached/input %`**、**首字节耗时 TTFT**、SSE/非流式标识、重试次数与完整脱敏错误）。
  - **KPI 与模型维度聚合**：展示平均缓存命中率、平均思考 Token、平均首字节耗时与高频错误分布摘要。
  - **原生 SVG 时间趋势图**（按小时 / 按天切换 Token、调用次数、预估费用）与**可选单价费用估算**（USD / CNY，独立存于 `server/conf/usage_pricing.json`）。
  - **逐条明细 & 协同组聚合视图**，支持分页加载与**不受分页截断的全量筛选 CSV / JSON 导出**。
- **2. 接口与密钥管理 + 一键推理兼容探针**：
  - 可视化配置自定义 OpenAI 兼容网关（中转站 / CLIProxyAPI / Ollama / LM Studio / vLLM）、OpenRouter、OpenAI、Google Gemini、xAI、Azure OpenAI、DIAL。
  - **一键兼容探针（`POST /api/probe-model`）**：发送极简 `max_tokens=16` 真实探测请求，直观报告连通状态、TTFT、SSE 流式支持、`stream_options.include_usage`、`reasoning_effort` 接受/降级情况以及 `reasoning_tokens` / `cached_tokens` 上报情况。
- **3. 模型目录管理**：覆盖全部 7 个模型目录，支持一键拉取 `/models`、乐观版本防覆盖（`409`），原生兼容带冒号的模型 ID（如 `qwen3:32b`）。
- **4. 常规、隐私与工具开关**：配置默认模型、回复语言、全局与 ThinkDeep 思考强度、思考策略（`floor` / `lock` / `override`）、内部 SSE 流式聚合、备用降级模型、`consensus` 并发上限、**本机 CLI 状态自动检测与 API+CLI 混合路由/沙箱策略**、提示词隐私开关及按需启停 MCP 工具。

### 4. 完整 GPT / Codex / CLIProxyAPI 思考强度档位与 SSE 防 524 超时
- 全工具统一支持 6 档：`minimal` / `low` / `medium` / `high` / `xhigh` / `max`，默认 `xhigh`，默认策略 `REASONING_EFFORT_POLICY=floor`（防止调用方意外降档到 `low`/`medium`，同时允许向上升档至 `max`）。
- 内置模型家族边界规范化（如 GPT-6 避免发送 `none`/`minimal`、老 O 系列钳制在 `low/medium/high`）以及网关拒收高档位（HTTP 400）时的自动降级重试。
- **内部 SSE 流式聚合（`PAL_OPENAI_INTERNAL_STREAMING=true`）**：对外部网关自动以 `stream=True` + `stream_options.include_usage=True` 消费 SSE 并组装完整响应，彻底规避 Cloudflare / 代理在 `xhigh` 长时间思考期触发的 524 静默超时，同时仅统计首字节 TTFT 与思考字符数（严禁落盘思考正文）。

### 5. 安全与隐私设计
- **密钥零明文回显**：Sidecar API 仅向前端返回密钥配置状态与掩码提示，保存采用差量 Patch；`/api/fetch-models` 与 `/api/probe-model` 均严格校验端点规范化 URL 一致后才复用已保存密钥，并禁用重定向、屏蔽云元数据地址与 URL 内嵌凭据。
- **隐私默认开启**：`PAL_LOG_PROMPT_PREVIEW` 默认关闭（不落盘提示词正文）；开启后仍自动脱敏 `sk-` / `Bearer` / JWT 等凭据；Responses API 默认传 `store=False`。
- **跨进程写安全**：Python 服务端与 Node Sidecar 共用独立 `.lock` 原子互斥锁，首轮线程关联采用纯追加 `link` 事件，避免并发写冲突。

---

## 快速安装 / Quick Start

### 前置依赖
- **Node.js** `>= 20`（Antigravity Sidecar 与跨平台启动器使用）
- **Python** `3.10 – 3.12`（推荐安装 [uv](https://docs.astral.sh/uv/) 以加速创建虚拟环境）

### 1. 克隆到 Antigravity 插件目录

**Windows (PowerShell):**
```powershell
git clone https://github.com/zzhiwen168/antigravity-pal-council.git "$env:USERPROFILE\.gemini\config\plugins\pal-mcp"
cd "$env:USERPROFILE\.gemini\config\plugins\pal-mcp"
.\scripts\setup.ps1
```

**macOS / Linux:**
```bash
git clone https://github.com/zzhiwen168/antigravity-pal-council.git ~/.gemini/config/plugins/pal-mcp
cd ~/.gemini/config/plugins/pal-mcp
chmod +x scripts/setup.sh
./scripts/setup.sh
```

> 说明：`server/requirements.txt` 已固定 `mcp>=1.0.0,<2.0.0`，避免 `mcp 2.x` 与 PAL 9.8.2 的 API 不兼容问题。

### 2. 在 Antigravity 中启用并配置
1. 打开 Antigravity，进入 **Customizations → Plugins**，启用 **PAL Multi-Model Council**。
2. 在左侧边栏打开 **Plugins → PAL Council**：
   - 在 **「2. 接口与密钥」** 填入你的接口地址与 API Key 并保存，可使用 **「一键推理兼容探针」** 验证 SSE 与 `reasoning_effort` 支持度。
   - 在 **「3. 模型管理」** 拉取或添加你接口实际支持的模型 ID，按需配置默认思考强度（`default_reasoning_effort`）与 Responses API 开关。
   - 如需在主模型 503 时自动切换备用模型，可在 **「4. 常规、隐私与工具」** 配置 `PAL_FALLBACK_MODEL` 与 `PAL_CONSENSUS_CONCURRENCY`。
3. 修改 `.env` 或模型目录后，在 **Customizations → PAL Multi-Model Council** 将插件开关 **关闭 → 重新开启** 一次，即可让 MCP 进程加载最新配置。

---

## 本地运行自动化测试 / Running Tests

```bash
# 1. PAL 服务端回归测试（遥测、reasoning_effort、SSE/TTFT、400 降级、并发隔离、Fallback 与并行 consensus）
python tests/test_server_telemetry_and_reasoning.py

# 2. Sidecar 安全边界、一键探针、用量/导出与跨进程锁压测
node tests/test_sidecar_security_and_usage.mjs
```

---

## 目录结构

```text
.
├── .github/workflows/ci.yml              # GitHub Actions 自动回归与隐私守卫
├── plugin.json                           # Antigravity 插件清单
├── mcp_config.json                       # 跨平台 ${PLUGIN_ROOT} MCP 启动配置
├── assets/logo.svg                       # 插件图标
├── scripts/
│   ├── launch-mcp.mjs                    # 跨平台 Python 虚拟环境启动器
│   ├── setup.ps1                         # Windows 一键初始化脚本
│   └── setup.sh                          # macOS / Linux 一键初始化脚本
├── skills/
│   ├── pal-council/SKILL.md              # PAL 多模型工具参考技能
│   └── pal-dev-workflow/                 # 按需触发的双审工程研发协作技能与模板
├── sidecars/pal_settings/                # PAL Council 侧边栏 Web UI 与本地 API
├── server/                               # PAL MCP Server 核心（并发、降级、SSE/TTFT、遥测）
└── tests/                                # Python + Node 自动化回归测试套件
```

---

## 致谢与许可 / License & Credits

- 本项目基于 [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server)（Apache License 2.0）进行 Antigravity 插件化封装与功能增强。
- `pal-dev-workflow` 的工程化门禁与双审闭环理念参考了开源项目 [HaoLiu321/gemini-codex-workflow](https://github.com/HaoLiu321/gemini-codex-workflow)，并针对 Antigravity + PAL MCP 架构做了原生零 CLI 依赖重构。
- 详见根目录 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
