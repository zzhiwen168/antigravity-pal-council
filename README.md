# PAL Multi-Model Council for Antigravity

一个面向 **Google Antigravity** 的多模型协同插件（基于开源项目 [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server) v9.8.2 封装与深度增强），提供多模型共识辩论（`consensus`）、跨模型代码审查（`codereview`）、深度推理（`thinkdeep`）与独立可视化侧边栏面板 **PAL Council**。

> **A self-contained Google Antigravity plugin** combining PAL MCP Server with a native Sidecar dashboard for visual multi-provider configuration, persistent call/token/cost analytics, and full GPT / Codex / CLIProxyAPI `reasoning_effort` tier control.

---

## 核心特性 / Features

### 1. 多模型协同 MCP 工具（12 个开箱即用，可按需开关省 Token）
- **`consensus`**：召集多个外部模型按正方 / 反方 / 中立立场展开共识辩论与交叉评审。
- **`codereview` / `precommit`**：让外部模型独立审查关键代码、安全边界与提交前变更。
- **`thinkdeep` / `debug` / `planner` / `challenge`**：跨模型深度推理、根因排查、分步规划与反方压力测试。
- **`chat` / `clink` / `apilookup` / `listmodels`**：单模型对话、外部 AI CLI 接入与模型能力查询，支持跨工具 `continuation_id` 上下文延续。

### 2. 原生侧边栏可视化面板（PAL Council Sidecar）
- **1. 调用记录与用量看板**：
  - 持久化 JSONL 记录每次外部模型与 `clink` CLI 调用（时间、所属会话/线程、工具、模型与通道、思考档位、输入/输出/缓存/思考 Token、耗时、成功/安全拦截/失败状态）。
  - **原生 SVG 时间趋势图**（按小时 / 按天切换 Token、调用次数、预估费用）。
  - **可选模型单价与费用估算**（USD / CNY，含缓存折扣价，独立存于 `server/conf/usage_pricing.json`，不修改 PAL 模型表）。
  - **逐条明细 & 协同组聚合视图**：按 `continuation_id` 折叠查看单次多模型协同评审的总消耗，支持分页加载与**不受分页截断的全量筛选 CSV / JSON 导出**。
- **2. 接口与密钥管理**：可视化配置自定义 OpenAI 兼容网关（中转站 / CLIProxyAPI / Ollama / LM Studio / vLLM）、OpenRouter、OpenAI、Google Gemini、xAI、Azure OpenAI、DIAL。
- **3. 模型目录管理**：覆盖全部 7 个模型目录（`custom` / `openrouter` / `openai` / `gemini` / `xai` / `azure` / `dial`），支持一键从远程 `/models` 拉取并添加模型、乐观版本并发防覆盖（`409`），原生兼容带冒号的模型 ID（如 `qwen3:32b`）。
- **4. 常规、隐私与工具开关**：配置默认模型、回复语言、全局与 ThinkDeep 思考强度、提示词隐私开关及按需启停 MCP 工具。

### 3. 完整 GPT / Codex / CLIProxyAPI 思考强度档位（`reasoning_effort`）
- 全工具统一支持 6 档：`minimal` / `low` / `medium` / `high` / `xhigh` / `max`（含 `consensus`、`codereview`、`thinkdeep`、`chat` 等），同时兼容 Chat Completions（`reasoning_effort`）与 Responses API（`reasoning.effort`）。
- **5 级优先级**：模型名自带 CPA 括号后缀（如 `model(high)`） > 单次调用显式 `thinking_mode` > 模型级 `default_reasoning_effort`（支持 `off` 显式禁用） > 全局 `DEFAULT_REASONING_EFFORT` > 各工具默认档位。
- 内置模型家族边界规范化（如 GPT-6 避免发送 `none`/`minimal`、老 O 系列钳制在 `low/medium/high`）以及网关拒收高档位（HTTP 400）时的自动降级重试。

### 4. 安全与隐私设计
- **密钥零明文回显**：Sidecar API 仅向前端返回密钥配置状态与掩码提示，保存采用差量 Patch；测试拉取 `/models` 严格校验端点一致后才复用已保存密钥，杜绝凭据发往非绑定地址。
- **隐私默认开启**：`PAL_LOG_PROMPT_PREVIEW` 默认关闭（不落盘提示词正文）；即便主动开启也会自动正则脱敏 `sk-` / `Bearer` / JWT 等凭据；Responses API 默认传 `store=False`。
- **跨进程写安全**：Python 服务端与 Node Sidecar 共用独立 `.lock` 原子互斥锁，且首轮线程关联采用纯追加 `link` 事件，避免并发写冲突。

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
   - 在 **「2. 接口与密钥」** 填入你的接口地址与 API Key（例如 OpenAI 兼容中转站、CLIProxyAPI、Ollama 或 OpenRouter）并保存。
   - 在 **「3. 模型管理」** 拉取或添加你接口实际支持的模型 ID，按需配置默认思考强度（`default_reasoning_effort`）与 Responses API 开关。
3. 修改 `.env` 或模型目录后，在 **Customizations → PAL Multi-Model Council** 将插件开关 **关闭 → 重新开启** 一次，即可让 MCP 进程加载最新配置。

---

## 目录结构

```text
.
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # 跨平台 ${PLUGIN_ROOT} MCP 启动配置
├── assets/logo.svg             # 插件图标
├── scripts/
│   ├── launch-mcp.mjs          # 跨平台 Python 虚拟环境启动器
│   ├── setup.ps1               # Windows 一键初始化脚本
│   └── setup.sh                # macOS / Linux 一键初始化脚本
├── skills/pal-council/SKILL.md # Antigravity 技能说明
├── sidecars/pal_settings/      # PAL Council 侧边栏 Web UI 与本地 API
└── server/                     # PAL MCP Server 核心（含遥测与思考档位增强）
```

---

## 致谢与许可 / License & Credits

- 本项目基于 [BeehiveInnovations/pal-mcp-server](https://github.com/BeehiveInnovations/pal-mcp-server)（Apache License 2.0）进行 Antigravity 插件化封装与功能增强。
- 详见根目录 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
