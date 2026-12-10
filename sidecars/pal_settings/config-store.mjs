import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteFileStrict, withFileLockSync } from './file-lock.mjs';

const execFileAsync = promisify(execFile);

export const ENV_KEYS = [
  'PAL_MCP_FORCE_ENV_OVERRIDE',
  'CUSTOM_API_URL',
  'CUSTOM_API_KEY',
  'CUSTOM_ALLOWED_MODELS',
  'CUSTOM_CONNECT_TIMEOUT',
  'CUSTOM_READ_TIMEOUT',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_ALLOWED_MODELS',
  'GEMINI_API_KEY',
  'GEMINI_BASE_URL',
  'GOOGLE_ALLOWED_MODELS',
  'XAI_API_KEY',
  'XAI_ALLOWED_MODELS',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'AZURE_OPENAI_API_VERSION',
  'AZURE_OPENAI_ALLOWED_MODELS',
  'DIAL_API_KEY',
  'DIAL_API_HOST',
  'DIAL_API_VERSION',
  'DEFAULT_MODEL',
  'LOCALE',
  'DEFAULT_THINKING_MODE_THINKDEEP',
  'DEFAULT_REASONING_EFFORT',
  'REASONING_EFFORT_POLICY',
  'PAL_OPENAI_INTERNAL_STREAMING',
  'PAL_FALLBACK_MODEL',
  'PAL_CONSENSUS_CONCURRENCY',
  'PAL_REVIEW_ROUTING_MODE',
  'PAL_PREFERRED_CLI',
  'PAL_CLI_DEFAULT_SANDBOX',
  'PAL_CLI_ALLOW_WRITE',
  'PAL_CLI_DEFAULT_MODEL',
  'PAL_CLI_TIMEOUT_SECONDS',
  'PAL_CLI_ALLOWED_ROOTS',
  'DISABLED_TOOLS',
  'LOG_LEVEL',
  'PAL_LOG_PROMPT_PREVIEW',
];

export const SECRET_KEYS = new Set([
  'CUSTOM_API_KEY',
  'OPENROUTER_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'XAI_API_KEY',
  'AZURE_OPENAI_API_KEY',
  'DIAL_API_KEY',
]);

export const ALL_TOOLS = [
  { id: 'consensus', name: 'consensus', desc: '多模型共识辩论与交叉评审' },
  { id: 'codereview', name: 'codereview', desc: '跨模型代码审查' },
  { id: 'thinkdeep', name: 'thinkdeep', desc: '深度推理与方案分析' },
  { id: 'chat', name: 'chat', desc: '单模型对话与第二意见' },
  { id: 'planner', name: 'planner', desc: '分步实施规划' },
  { id: 'precommit', name: 'precommit', desc: '提交前变更审查' },
  { id: 'debug', name: 'debug', desc: '根因排查与调试分析' },
  { id: 'challenge', name: 'challenge', desc: '反方质疑与压力测试' },
  { id: 'clink', name: 'clink', desc: '连接外部 AI CLI（Codex/Claude 等）' },
  { id: 'apilookup', name: 'apilookup', desc: 'API 文档查询' },
  { id: 'analyze', name: 'analyze', desc: '代码库结构分析（默认关闭省 Token）' },
  { id: 'refactor', name: 'refactor', desc: '重构建议（默认关闭省 Token）' },
  { id: 'testgen', name: 'testgen', desc: '测试生成（默认关闭省 Token）' },
  { id: 'secaudit', name: 'secaudit', desc: '安全审计（默认关闭省 Token）' },
  { id: 'docgen', name: 'docgen', desc: '文档生成（默认关闭省 Token）' },
  { id: 'tracer', name: 'tracer', desc: '调用链追踪（默认关闭省 Token）' },
];

export const MODEL_CATALOGS = {
  custom: { file: 'custom_models.json', label: '自定义接口模型 (custom_models.json)' },
  openrouter: { file: 'openrouter_models.json', label: 'OpenRouter 模型 (openrouter_models.json)' },
  openai: { file: 'openai_models.json', label: 'OpenAI 模型 (openai_models.json)' },
  gemini: { file: 'gemini_models.json', label: 'Gemini 模型 (gemini_models.json)' },
  xai: { file: 'xai_models.json', label: 'xAI Grok 模型 (xai_models.json)' },
  azure: { file: 'azure_models.json', label: 'Azure OpenAI 模型 (azure_models.json)' },
  dial: { file: 'dial_models.json', label: 'DIAL 统一网关模型 (dial_models.json)' },
};

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
  '[fd00:ec2::254]',
]);

const MAX_REMOTE_RESPONSE_BYTES = 2 * 1024 * 1024;

export function resolveServerDir(sidecarDir) {
  if (process.env.PAL_SERVER_DIR) {
    return resolve(process.env.PAL_SERVER_DIR);
  }
  return resolve(sidecarDir, '..', '..', 'server');
}

function unescapeDoubleQuoted(val) {
  let out = '';
  for (let i = 0; i < val.length; i += 1) {
    if (val[i] === '\\' && i + 1 < val.length) {
      const next = val[i + 1];
      if (next === '"') { out += '"'; i += 1; continue; }
      if (next === '\\') { out += '\\'; i += 1; continue; }
      if (next === 'n') { out += '\n'; i += 1; continue; }
      if (next === 'r') { out += '\r'; i += 1; continue; }
      if (next === 't') { out += '\t'; i += 1; continue; }
    }
    out += val[i];
  }
  return out;
}

export function parseEnvFile(content) {
  const map = {};
  const lines = String(content || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = rawLine.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = unescapeDoubleQuoted(val.slice(1, -1));
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.indexOf(' #');
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    map[key] = val;
  }
  return map;
}

function formatEnvValue(val) {
  const s = String(val ?? '').replace(/[\r\n]/g, '').trim();
  if (!s) return '';
  if (/[\s#"'`$\\]/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return s;
}

function computeRevision(rawText) {
  if (!rawText) return 'empty';
  return createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Internal full env reader (includes raw secrets; NEVER send directly to frontend).
 */
export function readEnvConfig(serverDir) {
  const envPath = join(serverDir, '.env');
  const raw = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const parsed = parseEnvFile(raw);
  const env = {};
  for (const k of ENV_KEYS) {
    env[k] = parsed[k] ?? '';
  }
  if (!env.DEFAULT_MODEL) env.DEFAULT_MODEL = 'auto';
  if (!env.DEFAULT_THINKING_MODE_THINKDEEP) env.DEFAULT_THINKING_MODE_THINKDEEP = 'xhigh';
  if (!env.DEFAULT_REASONING_EFFORT) env.DEFAULT_REASONING_EFFORT = 'xhigh';
  if (!env.REASONING_EFFORT_POLICY) env.REASONING_EFFORT_POLICY = 'floor';
  if (!env.PAL_OPENAI_INTERNAL_STREAMING) env.PAL_OPENAI_INTERNAL_STREAMING = 'true';
  if (!env.PAL_CONSENSUS_CONCURRENCY) env.PAL_CONSENSUS_CONCURRENCY = '2';
  if (!env.PAL_REVIEW_ROUTING_MODE) env.PAL_REVIEW_ROUTING_MODE = 'auto';
  if (!env.PAL_PREFERRED_CLI) env.PAL_PREFERRED_CLI = 'codex';
  if (!env.PAL_CLI_DEFAULT_SANDBOX) env.PAL_CLI_DEFAULT_SANDBOX = 'read-only';
  if (!env.PAL_CLI_ALLOW_WRITE) env.PAL_CLI_ALLOW_WRITE = 'true';
  if (!env.PAL_CLI_TIMEOUT_SECONDS) env.PAL_CLI_TIMEOUT_SECONDS = '1800';
  if (!env.LOG_LEVEL) env.LOG_LEVEL = 'INFO';
  if (!env.PAL_LOG_PROMPT_PREVIEW) env.PAL_LOG_PROMPT_PREVIEW = 'false';
  return { envPath, env, revision: computeRevision(raw), rawParsed: parsed };
}

export function maskSecretValue(val) {
  const s = String(val || '').trim();
  if (!s) return { configured: false, hint: '' };
  if (s.length >= 10) {
    return { configured: true, hint: `${s.slice(0, 3)}•••${s.slice(-4)}` };
  }
  return { configured: true, hint: '已配置' };
}

/**
 * Safe public env snapshot for Sidecar API responses (strips all plaintext secrets).
 */
export function readEnvConfigPublic(serverDir) {
  const { envPath, env, revision } = readEnvConfig(serverDir);
  const publicEnv = {};
  const secretStatus = {};
  for (const k of ENV_KEYS) {
    if (SECRET_KEYS.has(k)) {
      secretStatus[k] = maskSecretValue(env[k]);
    } else {
      publicEnv[k] = env[k];
    }
  }
  return {
    envPath,
    revision,
    env: publicEnv,
    secretStatus,
    activeProviders: summarizeActiveProviders(env),
  };
}

/**
 * Patch-based `.env` writer under atomic lock:
 * - Only modifies keys explicitly supplied in `updates` or `clearSecrets`.
 * - Secret keys omitted or empty (when not in `clearSecrets`) preserve existing disk values.
 * - Preserves existing `PAL_MCP_FORCE_ENV_OVERRIDE` unless explicitly passed.
 */
export function saveEnvConfig(serverDir, updates = {}, clearSecrets = [], expectedRevision = null) {
  const envPath = join(serverDir, '.env');
  const clearSet = new Set(Array.isArray(clearSecrets) ? clearSecrets.filter((k) => SECRET_KEYS.has(k)) : []);

  return withFileLockSync(envPath, () => {
    const existingRaw = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
    const currentRevision = computeRevision(existingRaw);
    if (expectedRevision && currentRevision !== expectedRevision) {
      const err = new Error('.env 配置已在外部被修改，请先点击刷新后再保存');
      err.statusCode = 409;
      throw err;
    }

    const lines = existingRaw ? existingRaw.split(/\r?\n/) : ['# PAL MCP Server Configuration'];
    const nextValues = {};

    for (const k of ENV_KEYS) {
      if (SECRET_KEYS.has(k)) {
        if (clearSet.has(k)) {
          nextValues[k] = '';
        } else if (updates && Object.prototype.hasOwnProperty.call(updates, k)) {
          const cleaned = String(updates[k] ?? '').replace(/[\r\n]/g, '').trim();
          if (cleaned) {
            nextValues[k] = cleaned;
          }
          // Empty secret string without explicit clearSet preserves disk value
        }
      } else if (updates && Object.prototype.hasOwnProperty.call(updates, k)) {
        nextValues[k] = String(updates[k] ?? '').replace(/[\r\n]/g, '').trim();
      }
    }

    const seen = new Set();
    const outLines = lines.map((line) => {
      const trimmed = line.trim();
      const activeMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
      if (activeMatch) {
        const key = activeMatch[1];
        if (Object.prototype.hasOwnProperty.call(nextValues, key)) {
          seen.add(key);
          const val = nextValues[key];
          if (!val && SECRET_KEYS.has(key)) {
            return `${key}=`;
          }
          return `${key}=${formatEnvValue(val)}`;
        }
        return line;
      }
      const commentedMatch = /^#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(trimmed);
      if (commentedMatch) {
        const key = commentedMatch[1];
        if (Object.prototype.hasOwnProperty.call(nextValues, key) && nextValues[key]) {
          seen.add(key);
          return `${key}=${formatEnvValue(nextValues[key])}`;
        }
      }
      return line;
    });

    const missing = [];
    for (const [k, v] of Object.entries(nextValues)) {
      if (!seen.has(k) && (v || clearSet.has(k))) {
        missing.push(`${k}=${formatEnvValue(v)}`);
      }
    }
    if (missing.length > 0) {
      if (outLines.length > 0 && outLines[outLines.length - 1].trim() !== '') {
        outLines.push('');
      }
      outLines.push(...missing);
    }

    const finalText = outLines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
    atomicWriteFileStrict(envPath, finalText);
    return readEnvConfigPublic(serverDir);
  });
}

export function readModelCatalog(serverDir, catalogKey = 'custom') {
  const spec = MODEL_CATALOGS[catalogKey] || MODEL_CATALOGS.custom;
  const key = MODEL_CATALOGS[catalogKey] ? catalogKey : 'custom';
  const filePath = join(serverDir, 'conf', spec.file);
  if (!existsSync(filePath)) {
    return { catalog: key, label: spec.label, filePath, revision: 'empty', models: [], _README: {} };
  }
  const rawText = readFileSync(filePath, 'utf8');
  const rawObj = JSON.parse(rawText);
  const models = Array.isArray(rawObj?.models) ? rawObj.models : [];
  return {
    catalog: key,
    label: spec.label,
    filePath,
    revision: computeRevision(rawText),
    models,
    _README: rawObj?._README || {},
  };
}

function sanitizeModelEntry(m) {
  const modelName = String(m?.model_name ?? '').trim();
  if (!modelName) {
    throw new Error('model_name 不能为空');
  }
  const rawAliases = Array.isArray(m.aliases)
    ? m.aliases
    : String(m.aliases || '')
        .split(/[,，\n]/)
        .map((s) => s.trim());
  const aliases = [...new Set(rawAliases.map((s) => String(s).trim()).filter(Boolean))];
  const toPosInt = (v, fallback, min = 1, max = 100_000_000) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min) return fallback;
    return Math.min(max, Math.round(n));
  };
  const toScore = (v, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(20, Math.max(1, Math.round(n)));
  };
  const entry = {
    ...m,
    model_name: modelName,
    aliases,
    context_window: toPosInt(m.context_window, 128000, 1024, 50_000_000),
    max_output_tokens: toPosInt(m.max_output_tokens, 16384, 1, 10_000_000),
    supports_extended_thinking: Boolean(m.supports_extended_thinking),
    supports_json_mode: Boolean(m.supports_json_mode),
    supports_function_calling: Boolean(m.supports_function_calling),
    supports_images: Boolean(m.supports_images),
    max_image_size_mb: Boolean(m.supports_images)
      ? Math.max(1, Math.min(40, Number(m.max_image_size_mb) || 5.0))
      : 0.0,
    description: String(m.description ?? '').trim() || `${modelName} model`,
    intelligence_score: toScore(m.intelligence_score, 12),
  };
  if (m.supports_temperature === false) {
    entry.supports_temperature = false;
  } else if (m.supports_temperature === true) {
    entry.supports_temperature = true;
  }
  const allowedEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'off']);
  const effort = String(m.default_reasoning_effort ?? '').trim().toLowerCase();
  if (effort && allowedEfforts.has(effort)) {
    entry.default_reasoning_effort = effort;
  } else {
    delete entry.default_reasoning_effort;
  }
  if (m.use_openai_response_api === true) {
    entry.use_openai_response_api = true;
  } else {
    delete entry.use_openai_response_api;
  }
  return entry;
}

export function saveModelCatalog(serverDir, catalogKey, modelsInput, expectedRevision = null) {
  const spec = MODEL_CATALOGS[catalogKey];
  if (!spec) {
    throw new Error(`未知模型目录: ${catalogKey}`);
  }
  if (!Array.isArray(modelsInput)) {
    throw new Error('models 必须是数组');
  }
  const filePath = join(serverDir, 'conf', spec.file);

  return withFileLockSync(filePath, () => {
    const rawText = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
    const currentRevision = computeRevision(rawText);
    if (expectedRevision && currentRevision !== expectedRevision) {
      const err = new Error('模型目录文件已被其他窗口或外部修改，请先刷新再保存');
      err.statusCode = 409;
      throw err;
    }

    let rawObj = {};
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          rawObj = parsed;
        }
      } catch {
        rawObj = {};
      }
    }

    const seenNames = new Set();
    const sanitized = [];
    for (const rawModel of modelsInput) {
      const entry = sanitizeModelEntry(rawModel);
      const lower = entry.model_name.toLowerCase();
      if (seenNames.has(lower)) {
        throw new Error(`存在重复的模型 ID: ${entry.model_name}`);
      }
      seenNames.add(lower);
      sanitized.push(entry);
    }

    // Preserve any unknown top-level keys alongside _README & models
    const payload = {
      ...rawObj,
      models: sanitized,
    };
    atomicWriteFileStrict(filePath, JSON.stringify(payload, null, 2) + '\n');
    return readModelCatalog(serverDir, catalogKey);
  });
}

/**
 * Optional per-model pricing table stored separately from PAL model schemas (`conf/usage_pricing.json`).
 */
export function readPricingConfig(serverDir) {
  const filePath = join(serverDir, 'conf', 'usage_pricing.json');
  const defaults = { currency: 'USD', usdToCny: 7.2, models: {} };
  if (!existsSync(filePath)) {
    return { filePath, ...defaults };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const currency = raw?.currency === 'CNY' ? 'CNY' : 'USD';
    const usdToCny = Number.isFinite(Number(raw?.usdToCny)) && Number(raw.usdToCny) > 0
      ? Number(raw.usdToCny)
      : 7.2;
    const models = {};
    if (raw?.models && typeof raw.models === 'object') {
      for (const [k, v] of Object.entries(raw.models)) {
        const name = String(k || '').trim();
        if (!name || !v || typeof v !== 'object') continue;
        const inputPer1M = Math.max(0, Number(v.inputPer1M) || 0);
        const outputPer1M = Math.max(0, Number(v.outputPer1M) || 0);
        const cachedPer1M = v.cachedPer1M === '' || v.cachedPer1M == null
          ? null
          : Math.max(0, Number(v.cachedPer1M) || 0);
        models[name] = { inputPer1M, outputPer1M, ...(cachedPer1M !== null ? { cachedPer1M } : {}) };
      }
    }
    return { filePath, currency, usdToCny, models };
  } catch {
    return { filePath, ...defaults };
  }
}

export function savePricingConfig(serverDir, input = {}) {
  const filePath = join(serverDir, 'conf', 'usage_pricing.json');
  return withFileLockSync(filePath, () => {
    const currency = input?.currency === 'CNY' ? 'CNY' : 'USD';
    const usdToCny = Number.isFinite(Number(input?.usdToCny)) && Number(input.usdToCny) > 0
      ? Math.round(Number(input.usdToCny) * 1000) / 1000
      : 7.2;
    const models = {};
    if (input?.models && typeof input.models === 'object') {
      for (const [k, v] of Object.entries(input.models)) {
        const name = String(k || '').trim();
        if (!name || !v || typeof v !== 'object') continue;
        const inputPer1M = Math.max(0, Number(v.inputPer1M) || 0);
        const outputPer1M = Math.max(0, Number(v.outputPer1M) || 0);
        const hasCached = v.cachedPer1M !== '' && v.cachedPer1M != null && Number.isFinite(Number(v.cachedPer1M));
        const cachedPer1M = hasCached ? Math.max(0, Number(v.cachedPer1M)) : null;
        if (inputPer1M === 0 && outputPer1M === 0 && (cachedPer1M === null || cachedPer1M === 0)) {
          continue;
        }
        models[name] = {
          inputPer1M,
          outputPer1M,
          ...(cachedPer1M !== null ? { cachedPer1M } : {}),
        };
      }
    }
    const payload = { currency, usdToCny, models };
    atomicWriteFileStrict(filePath, JSON.stringify(payload, null, 2) + '\n');
    return readPricingConfig(serverDir);
  });
}

export function summarizeActiveProviders(env) {
  const providers = [];
  if (env.CUSTOM_API_URL) {
    providers.push({ id: 'custom', name: '自定义 OpenAI 兼容接口', detail: env.CUSTOM_API_URL, active: true });
  }
  if (env.OPENROUTER_API_KEY) {
    providers.push({ id: 'openrouter', name: 'OpenRouter', detail: '已配置 API Key', active: true });
  }
  if (env.OPENAI_API_KEY) {
    providers.push({ id: 'openai', name: 'OpenAI 原生', detail: '已配置 API Key', active: true });
  }
  if (env.GEMINI_API_KEY) {
    providers.push({ id: 'gemini', name: 'Google Gemini 原生', detail: env.GEMINI_BASE_URL || 'Google 官方端点', active: true });
  }
  if (env.XAI_API_KEY) {
    providers.push({ id: 'xai', name: 'xAI (Grok)', detail: '已配置 API Key', active: true });
  }
  if (env.AZURE_OPENAI_API_KEY && env.AZURE_OPENAI_ENDPOINT) {
    providers.push({ id: 'azure', name: 'Azure OpenAI', detail: env.AZURE_OPENAI_ENDPOINT, active: true });
  }
  if (env.DIAL_API_KEY) {
    providers.push({ id: 'dial', name: 'DIAL', detail: env.DIAL_API_HOST || '默认网关', active: true });
  }
  return providers;
}

export function normalizeUrlForCompare(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

function validateHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    const err = new Error('接口地址格式无效，请输入完整的 http:// 或 https:// 地址');
    err.statusCode = 400;
    throw err;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    const err = new Error('仅支持 http:// 或 https:// 协议');
    err.statusCode = 400;
    throw err;
  }
  const hostLower = u.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostLower) || hostLower.startsWith('169.254.')) {
    const err = new Error('出于安全限制，不允许向云元数据/链路本地地址发起请求');
    err.statusCode = 400;
    throw err;
  }
  if (u.username || u.password) {
    const err = new Error('请勿在 URL 中嵌入凭据，请使用 API Key 输入框');
    err.statusCode = 400;
    throw err;
  }
  return u.toString().replace(/\/+$/, '');
}

async function readBoundedText(res, maxBytes = MAX_REMOTE_RESPONSE_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const txt = await res.text();
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) {
      throw new Error(`上游响应超过大小限制 (${Math.round(maxBytes / 1024 / 1024)} MiB)`);
    }
    return txt;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`上游响应超过大小限制 (${Math.round(maxBytes / 1024 / 1024)} MiB)`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchOpenAICompatibleModels(rawBaseUrl, apiKey) {
  const base = validateHttpUrl(rawBaseUrl);
  const headers = { Accept: 'application/json' };
  if (apiKey && String(apiKey).trim()) {
    headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const started = Date.now();
  try {
    const modelsUrl = base.endsWith('/models') ? base : `${base}/models`;
    const res = await fetch(modelsUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    const text = await readBoundedText(res);
    let json = null;
    try { json = JSON.parse(text); } catch {}

    if (res.ok && json) {
      const list = Array.isArray(json.data)
        ? json.data
        : (Array.isArray(json.models) ? json.models : (Array.isArray(json) ? json : []));
      const ids = list
        .map((item) => (typeof item === 'string' ? item : (item?.id || item?.name || item?.model || '')))
        .map((s) => String(s).trim())
        .filter(Boolean);
      const uniqueIds = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
      return { ok: true, httpStatus: 200, status: res.status, latencyMs, url: modelsUrl, models: uniqueIds };
    }

    // Fallback for local Ollama root URL (/api/tags)
    const parsedBase = new URL(base);
    if (
      (parsedBase.hostname === 'localhost' || parsedBase.hostname === '127.0.0.1' || parsedBase.hostname === '::1') &&
      parsedBase.port === '11434'
    ) {
      const ollamaBase = base.replace(/\/v1$/i, '');
      const tagsUrl = `${ollamaBase}/api/tags`;
      const res2 = await fetch(tagsUrl, { method: 'GET', redirect: 'error', signal: controller.signal });
      if (res2.ok) {
        const j2 = JSON.parse(await readBoundedText(res2));
        const ids = (Array.isArray(j2?.models) ? j2.models : [])
          .map((m) => String(m?.name || m?.model || '').trim())
          .filter(Boolean);
        return { ok: true, httpStatus: 200, status: res2.status, latencyMs: Date.now() - started, url: tagsUrl, models: [...new Set(ids)] };
      }
    }

    const detail = json?.error?.message || json?.message || text.slice(0, 240) || `HTTP ${res.status}`;
    return {
      ok: false,
      httpStatus: 502,
      status: res.status,
      latencyMs,
      url: modelsUrl,
      error: detail,
      models: [],
    };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      httpStatus: isTimeout ? 504 : 502,
      status: 0,
      latencyMs: Date.now() - started,
      error: isTimeout
        ? '请求超时（15 秒）'
        : (err?.message?.includes('redirect') ? '上游返回了 HTTP 重定向，已出于安全原因拦截' : (err?.message || String(err))),
      models: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

const VALID_PROBE_EFFORTS = new Set(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function extractUsageFromObj(u) {
  if (!u || typeof u !== 'object') return null;
  const toNonNeg = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null);
  const inputTokens = toNonNeg(u.prompt_tokens ?? u.input_tokens);
  const outputTokens = toNonNeg(u.completion_tokens ?? u.output_tokens);
  const totalTokens = toNonNeg(u.total_tokens);
  const cachedTokens = toNonNeg(
    u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens
  ) ?? 0;
  const reasoningTokens = toNonNeg(
    u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens
  ) ?? 0;
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cachedTokens,
    reasoningTokens,
    totalTokens: totalTokens ?? ((inputTokens ?? 0) + (outputTokens ?? 0)),
  };
}

async function readProbeStreamResponse(res, startedMs, maxBytes = MAX_REMOTE_RESPONSE_BYTES) {
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  const isEventStream = ct.includes('text/event-stream');

  if (!isEventStream) {
    const text = await readBoundedText(res, maxBytes);
    const totalMs = Date.now() - startedMs;
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (json && typeof json === 'object') {
      const msg = json.choices?.[0]?.message;
      const reasoningChars =
        (typeof msg?.reasoning_content === 'string' ? msg.reasoning_content.length : 0) +
        (typeof msg?.reasoning === 'string' ? msg.reasoning.length : 0);
      return {
        sseSupported: false,
        ttftMs: totalMs,
        totalMs,
        responseModel: String(json.model || ''),
        usage: extractUsageFromObj(json.usage),
        reasoningChars,
        rawText: text,
        json,
      };
    }
    return {
      sseSupported: false,
      ttftMs: totalMs,
      totalMs,
      responseModel: '',
      usage: null,
      reasoningChars: 0,
      rawText: text,
      json: null,
    };
  }

  let ttftMs = null;
  let firstChunkMs = null;
  let responseModel = '';
  let usage = null;
  let reasoningChars = 0;
  let sawEventData = false;
  let totalBytes = 0;
  let buffer = '';

  const processLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(payload); } catch { return; }
    sawEventData = true;
    const elapsed = Math.max(0, Date.now() - startedMs);
    if (firstChunkMs === null) firstChunkMs = elapsed;
    if (obj?.model && !responseModel) responseModel = String(obj.model);
    if (obj?.usage) {
      const extracted = extractUsageFromObj(obj.usage);
      if (extracted) usage = extracted;
    }
    const delta = obj?.choices?.[0]?.delta;
    if (delta && typeof delta === 'object') {
      const rc = typeof delta.reasoning_content === 'string' ? delta.reasoning_content.length : 0;
      const r = typeof delta.reasoning === 'string' ? delta.reasoning.length : 0;
      const c = typeof delta.content === 'string' ? delta.content.length : 0;
      reasoningChars += rc + r;
      if (ttftMs === null && (c > 0 || rc > 0 || r > 0)) {
        ttftMs = elapsed;
      }
    }
  };

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error(`上游响应超过大小限制 (${Math.round(maxBytes / 1024 / 1024)} MiB)`);
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const ln of lines) processLine(ln);
      }
      buffer += decoder.decode();
      if (buffer) {
        for (const ln of buffer.split('\n')) processLine(ln);
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    const txt = await readBoundedText(res, maxBytes);
    for (const ln of txt.split('\n')) processLine(ln);
  }

  return {
    sseSupported: sawEventData || isEventStream,
    ttftMs: ttftMs ?? firstChunkMs ?? (Date.now() - startedMs),
    totalMs: Date.now() - startedMs,
    responseModel,
    usage,
    reasoningChars,
    rawText: '',
    json: null,
  };
}

/**
 * Send a tiny bounded Chat Completions SSE probe (`max_tokens: 16`) to verify:
 * connectivity, TTFT, SSE streaming, `stream_options.include_usage`, `reasoning_effort`,
 * and whether the gateway reports `reasoning_tokens` / `cached_tokens`.
 * Enforces the same anti-SSRF / no-redirect / credential-binding rules as `/api/fetch-models`.
 */
export async function probeOpenAICompatibleModel(rawBaseUrl, apiKey, modelName, rawEffort = 'xhigh') {
  const base = validateHttpUrl(rawBaseUrl);
  const model = String(modelName || '').trim();
  if (!model) {
    const err = new Error('请先填写要探测的模型 ID');
    err.statusCode = 400;
    throw err;
  }
  const requestedEffort = String(rawEffort ?? '').trim().toLowerCase();
  if (!VALID_PROBE_EFFORTS.has(requestedEffort)) {
    const err = new Error(`不支持的思考强度档位: ${rawEffort}`);
    err.statusCode = 400;
    throw err;
  }

  const chatUrl = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (apiKey && String(apiKey).trim()) {
    headers.Authorization = `Bearer ${String(apiKey).trim()}`;
  }

  const notes = [];
  let effectiveEffort = requestedEffort;
  let useStream = true;
  let useStreamOptions = true;
  let reasoningEffortAccepted = requestedEffort ? null : 'skipped';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const payload = {
        model,
        messages: [{ role: 'user', content: 'Reply OK.' }],
        max_tokens: 16,
        stream: useStream,
      };
      if (useStream && useStreamOptions) {
        payload.stream_options = { include_usage: true };
      }
      if (effectiveEffort) {
        payload.reasoning_effort = effectiveEffort;
      }

      const started = Date.now();
      const res = await fetch(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: controller.signal,
      });

      if (res.ok) {
        const parsed = await readProbeStreamResponse(res, started);
        if (requestedEffort) {
          reasoningEffortAccepted = effectiveEffort === requestedEffort ? true : (effectiveEffort ? 'downgraded' : false);
        }
        const includeUsageSupported = Boolean(useStreamOptions && parsed.usage);
        if (parsed.sseSupported && !parsed.usage) {
          notes.push('SSE 流式成功，但上游未在流尾返回 usage 字段');
        }
        if (!parsed.sseSupported && useStream) {
          notes.push('上游忽略 stream=true 并返回了普通 JSON 响应');
        }
        return {
          ok: true,
          httpStatus: 200,
          status: res.status,
          url: chatUrl,
          requestedModel: model,
          responseModel: parsed.responseModel || model,
          requestedEffort,
          effectiveEffort,
          ttftMs: parsed.ttftMs,
          totalMs: parsed.totalMs,
          sseSupported: parsed.sseSupported,
          includeUsageSupported,
          reasoningEffortAccepted,
          reasoningTokensReported: Boolean(parsed.usage && parsed.usage.reasoningTokens > 0),
          cachedTokensReported: Boolean(parsed.usage && parsed.usage.cachedTokens > 0),
          reasoningStreamDetected: parsed.reasoningChars > 0,
          usage: parsed.usage,
          notes,
        };
      }

      const errText = await readBoundedText(res, 64 * 1024);
      let errJson = null;
      try { errJson = JSON.parse(errText); } catch {}
      const detail = String(errJson?.error?.message || errJson?.message || errText.slice(0, 260) || `HTTP ${res.status}`);
      const lowDetail = detail.toLowerCase();

      if (res.status === 400 && attempt < 2) {
        if (useStream && useStreamOptions && /(stream_options|include_usage|extra_forbidden|unrecognized)/i.test(lowDetail)) {
          useStreamOptions = false;
          notes.push('上游不支持 stream_options.include_usage，已降级重探');
          continue;
        }
        if (useStream && /\bstream\b/i.test(lowDetail)) {
          useStream = false;
          useStreamOptions = false;
          notes.push('上游不支持 stream=true，已切换非流式重探');
          continue;
        }
        if (effectiveEffort && /(reasoning_effort|reasoning\.effort|reasoning|effort|extra_forbidden|unrecognized)/i.test(lowDetail)) {
          if (effectiveEffort === 'xhigh' || effectiveEffort === 'max') {
            notes.push(`上游拒绝 reasoning_effort='${effectiveEffort}'，已尝试降级为 'high'`);
            effectiveEffort = 'high';
            continue;
          }
          notes.push(`上游拒绝 reasoning_effort='${effectiveEffort}'，已去掉该字段重探`);
          effectiveEffort = '';
          continue;
        }
      }

      return {
        ok: false,
        httpStatus: 502,
        status: res.status,
        url: chatUrl,
        requestedModel: model,
        requestedEffort,
        effectiveEffort,
        totalMs: Date.now() - started,
        sseSupported: false,
        includeUsageSupported: false,
        reasoningEffortAccepted: false,
        error: detail,
        notes,
      };
    }
    return {
      ok: false,
      httpStatus: 502,
      status: 400,
      url: chatUrl,
      requestedModel: model,
      error: '探测重试次数已耗尽',
      notes,
    };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    return {
      ok: false,
      httpStatus: isTimeout ? 504 : 502,
      status: 0,
      url: chatUrl,
      requestedModel: model,
      error: isTimeout
        ? '探测超时（25 秒）'
        : (err?.message?.includes('redirect') ? '上游返回了 HTTP 重定向，已出于安全原因拦截' : (err?.message || String(err))),
      notes,
    };
  } finally {
    clearTimeout(timer);
  }
}

const LOCAL_CLI_SPECS = [
  { id: 'codex', name: 'Codex CLI (GPT)', command: 'codex', enforcementKind: 'os_sandbox' },
  { id: 'claude', name: 'Claude Code CLI', command: 'claude', enforcementKind: 'tool_permission' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', enforcementKind: 'unverified' },
];

let cliStatusCache = { checkedAt: 0, data: null };
const CLI_STATUS_CACHE_TTL_MS = 30_000;

async function findExecutablePath(cmd) {
  const isWin = process.platform === 'win32';
  try {
    const { stdout } = await execFileAsync(isWin ? 'where.exe' : 'which', [cmd], {
      timeout: 2500,
      windowsHide: true,
    });
    const candidates = String(stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (candidates.length === 0) return '';
    if (isWin) {
      const preferred =
        candidates.find((c) => /\.(exe|com)$/i.test(c)) ||
        candidates.find((c) => /\.(cmd|bat)$/i.test(c)) ||
        candidates.find((c) => /\.ps1$/i.test(c)) ||
        candidates[0];
      return preferred;
    }
    return candidates[0];
  } catch {
    return '';
  }
}

async function readCliVersion(binPath) {
  if (!binPath) return '';
  try {
    const isWin = process.platform === 'win32';
    let file = binPath;
    let args = ['--version'];
    if (isWin && /\.ps1$/i.test(binPath)) {
      file = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', binPath, '--version'];
    } else if (isWin && /\.(cmd|bat)$/i.test(binPath)) {
      // Avoid cmd.exe shell parsing pitfalls by preferring sibling .ps1 when present or running cmd safely
      const siblingPs1 = binPath.replace(/\.(cmd|bat)$/i, '.ps1');
      if (existsSync(siblingPs1)) {
        file = 'powershell.exe';
        args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', siblingPs1, '--version'];
      }
    }
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: 6000,
      windowsHide: true,
    });
    const firstLine = `${stdout || ''}\n${stderr || ''}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return (firstLine || '').slice(0, 64);
  } catch {
    return '';
  }
}

export async function detectLocalClis(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cliStatusCache.data && now - cliStatusCache.checkedAt < CLI_STATUS_CACHE_TTL_MS) {
    return cliStatusCache.data;
  }

  const clis = await Promise.all(
    LOCAL_CLI_SPECS.map(async (spec) => {
      const binPath = await findExecutablePath(spec.command);
      const installed = Boolean(binPath);
      const version = installed ? await readCliVersion(binPath) : '';
      return {
        id: spec.id,
        name: spec.name,
        installed,
        path: binPath,
        version,
        enforcementKind: spec.enforcementKind,
      };
    })
  );

  const data = { ok: true, checkedAt: Date.now(), clis };
  cliStatusCache = { checkedAt: data.checkedAt, data };
  return data;
}
