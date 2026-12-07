import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readPricingConfig } from './config-store.mjs';
import { withFileLock } from './file-lock.mjs';

const RETENTION_MAX_RECORDS = 5000;
const RETENTION_MAX_BYTES = 6 * 1024 * 1024;
const TRAJECTORY_CACHE_TTL_MS = 5000;

let trajectoryCache = { fetchedAt: 0, items: [] };
let inFlightTrajectories = null;
let parsedLogCache = { path: '', mtimeMs: -1, size: -1, calls: [] };

export function getUsageLogPath(serverDir) {
  if (process.env.PAL_USAGE_LOG_PATH) {
    return process.env.PAL_USAGE_LOG_PATH;
  }
  return join(serverDir, 'logs', 'usage_history.jsonl');
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function extractWorkspaceName(uri) {
  if (!uri || typeof uri !== 'string') return '';
  try {
    const decoded = decodeURIComponent(uri).replace(/\/+$/, '');
    const parts = decoded.split(/[/\\]+/).filter(Boolean);
    return parts.at(-1) || '';
  } catch {
    return '';
  }
}

async function fetchAntigravityTrajectories() {
  const now = Date.now();
  if (trajectoryCache.fetchedAt > 0 && now - trajectoryCache.fetchedAt < TRAJECTORY_CACHE_TTL_MS) {
    return trajectoryCache.items;
  }
  if (inFlightTrajectories) {
    return inFlightTrajectories;
  }

  const rawLsAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN || '').trim();
  if (!rawLsAddr || !csrf || rawLsAddr === 'test.invalid') {
    trajectoryCache = { fetchedAt: now, items: [] };
    return [];
  }

  const baseUrl = /^https?:\/\//i.test(rawLsAddr)
    ? rawLsAddr.replace(/\/+$/, '')
    : `http://${rawLsAddr.replace(/\/+$/, '')}`;

  inFlightTrajectories = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600);
    try {
      const res = await fetch(
        `${baseUrl}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': csrf,
          },
          body: '{}',
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        trajectoryCache = { fetchedAt: Date.now(), items: trajectoryCache.items };
        return trajectoryCache.items;
      }
      const payload = await res.json();
      const summaries = payload?.trajectorySummaries;
      if (!summaries || typeof summaries !== 'object') {
        trajectoryCache = { fetchedAt: Date.now(), items: [] };
        return [];
      }
      const items = [];
      for (const [id, entry] of Object.entries(summaries)) {
        if (!entry || typeof entry !== 'object') continue;
        const workspaces = Array.isArray(entry.workspaces)
          ? entry.workspaces.map((w) => extractWorkspaceName(w?.workspaceFolderAbsoluteUri)).filter(Boolean)
          : [];
        items.push({
          id,
          title: String(entry.summary || '').replace(/\s+/g, ' ').trim().slice(0, 120),
          status: String(entry.status || ''),
          createdMs: parseIsoMs(entry.createdTime),
          lastModifiedMs: parseIsoMs(entry.lastModifiedTime),
          workspaces,
        });
      }
      trajectoryCache = { fetchedAt: Date.now(), items };
      return items;
    } catch {
      trajectoryCache = { fetchedAt: Date.now(), items: trajectoryCache.items };
      return trajectoryCache.items;
    } finally {
      clearTimeout(timer);
      inFlightTrajectories = null;
    }
  })();

  return inFlightTrajectories;
}

/**
 * Parse JSONL strictly on LF (`\n`), merging append-only `record_type: "link"` events.
 * Cached by `(path, mtimeMs, size)`.
 */
async function readParsedCallRecords(serverDir) {
  const logPath = getUsageLogPath(serverDir);
  if (!existsSync(logPath)) {
    parsedLogCache = { path: logPath, mtimeMs: -1, size: -1, calls: [] };
    return { logPath, calls: [], fileBytes: 0 };
  }

  let st;
  try {
    st = await stat(logPath);
  } catch {
    return { logPath, calls: [], fileBytes: 0 };
  }

  if (
    parsedLogCache.path === logPath &&
    parsedLogCache.mtimeMs === st.mtimeMs &&
    parsedLogCache.size === st.size
  ) {
    return { logPath, calls: parsedLogCache.calls, fileBytes: st.size };
  }

  const text = await readFile(logPath, 'utf8');
  const calls = [];
  const linkMap = new Map();

  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.replace(/\r$/, '').trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.record_type === 'link') {
      const cid = String(obj.continuation_id || '').trim();
      const ids = Array.isArray(obj.record_ids) ? obj.record_ids : [];
      if (cid) {
        for (const id of ids) {
          if (id) linkMap.set(String(id), cid);
        }
      }
      continue;
    }
    calls.push(obj);
  }

  if (linkMap.size > 0) {
    for (const rec of calls) {
      if (!rec.continuation_id && rec.id && linkMap.has(String(rec.id))) {
        rec.continuation_id = linkMap.get(String(rec.id));
      }
    }
  }

  parsedLogCache = { path: logPath, mtimeMs: st.mtimeMs, size: st.size, calls };
  return { logPath, calls, fileBytes: st.size };
}

function findUnambiguousTrajectory(tsMs, ws, trajectories) {
  if (!tsMs || trajectories.length === 0) return null;
  const candidates = trajectories.filter((t) => {
    if (!t.createdMs && !t.lastModifiedMs) return false;
    const start = (t.createdMs || t.lastModifiedMs) - 10_000;
    const end = (t.lastModifiedMs || t.createdMs) + 120_000;
    return tsMs >= start && tsMs <= end;
  });
  if (candidates.length === 0) return null;

  const wsHits = ws
    ? candidates.filter((c) => c.workspaces.some((w) => w.toLowerCase() === ws.toLowerCase()))
    : [];
  const pool = wsHits.length > 0 ? wsHits : candidates;
  if (pool.length === 1) return pool[0];

  const isRecent = Date.now() - tsMs < 180_000;
  if (isRecent) {
    const running = pool.filter((c) => c.status.includes('RUNNING'));
    if (running.length === 1) return running[0];
  }
  // Ambiguous overlap -> refuse to guess
  return null;
}

function enrichSession(rec, trajectories, byId) {
  const convId = String(rec.conversation_id || '').trim();
  const attrSource = String(rec.attribution_source || '').trim();
  const contId = String(rec.continuation_id || '').trim();
  const ws = String(rec.workspace || '').trim();
  const tsMs = Number(rec.ts_ms) || parseIsoMs(rec.ts) || 0;

  // 1. Trusted explicit conversation_id
  if (convId) {
    const found = byId.get(convId);
    const title = String(rec.conversation_title || '').trim() || found?.title || `会话 ${convId.slice(0, 8)}`;
    return {
      sessionKey: `conv:${convId}`,
      sessionTitle: title,
      conversationId: convId,
      continuationId: contId,
      workspace: ws || found?.workspaces?.[0] || '',
      matchKind: attrSource === 'env' ? 'exact' : 'recorded',
    };
  }

  // 2. Deterministic PAL continuation_id thread (stable across polls; optionally enrich title only if unambiguous)
  if (contId) {
    const hinted = findUnambiguousTrajectory(tsMs, ws, trajectories);
    const title = hinted?.title
      ? `${hinted.title} · 线程 ${contId.slice(0, 8)}`
      : (ws ? `${ws} · 线程 ${contId.slice(0, 8)}` : `PAL 线程 ${contId.slice(0, 8)}`);
    return {
      sessionKey: `thread:${contId}`,
      sessionTitle: title,
      conversationId: hinted?.id || '',
      continuationId: contId,
      workspace: ws || hinted?.workspaces?.[0] || '',
      matchKind: 'thread',
    };
  }

  // 3. Unambiguous single-candidate Antigravity trajectory inference
  const inferred = findUnambiguousTrajectory(tsMs, ws, trajectories);
  if (inferred) {
    return {
      sessionKey: `conv:${inferred.id}`,
      sessionTitle: inferred.title || `会话 ${inferred.id.slice(0, 8)}`,
      conversationId: inferred.id,
      continuationId: '',
      workspace: ws || inferred.workspaces?.[0] || '',
      matchKind: 'inferred',
    };
  }

  // 4. Workspace fallback
  if (ws) {
    return {
      sessionKey: `ws:${ws}`,
      sessionTitle: `工作区: ${ws}`,
      conversationId: '',
      continuationId: '',
      workspace: ws,
      matchKind: 'workspace',
    };
  }

  return {
    sessionKey: 'standalone',
    sessionTitle: '未归属会话（独立调用）',
    conversationId: '',
    continuationId: '',
    workspace: '',
    matchKind: 'unattributed',
  };
}

function getLocalDayStartMs(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function lookupPrice(pricingModels, modelUsed, modelRequested) {
  if (!pricingModels) return null;
  if (pricingModels[modelUsed]) return pricingModels[modelUsed];
  if (modelRequested && pricingModels[modelRequested]) return pricingModels[modelRequested];
  const lowUsed = String(modelUsed || '').toLowerCase();
  const lowReq = String(modelRequested || '').toLowerCase();
  for (const [k, v] of Object.entries(pricingModels)) {
    const kl = k.toLowerCase();
    if (kl === lowUsed || (lowReq && kl === lowReq)) return v;
  }
  return null;
}

function estimateRecordCost(rec, pricingConfig) {
  if (rec.usageSource === 'unknown' || rec.status === 'error') {
    return { cost: 0, priced: false };
  }
  const price = lookupPrice(pricingConfig?.models, rec.modelUsed, rec.modelRequested);
  if (!price) return { cost: 0, priced: false };
  const cached = Math.min(rec.inputTokens, rec.cachedTokens);
  const uncachedInput = Math.max(0, rec.inputTokens - cached);
  const cachedRate = price.cachedPer1M != null ? price.cachedPer1M : price.inputPer1M;
  const cost =
    (uncachedInput * price.inputPer1M +
      cached * cachedRate +
      rec.outputTokens * price.outputPer1M) /
    1_000_000;
  return { cost, priced: true };
}

function formatBucketKey(tsMs, granularity) {
  const d = new Date(tsMs);
  const p2 = (n) => String(n).padStart(2, '0');
  const md = `${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  if (granularity === 'hour') {
    return { key: `${d.getFullYear()}-${md} ${p2(d.getHours())}:00`, label: `${p2(d.getHours())}:00` };
  }
  return { key: `${d.getFullYear()}-${md}`, label: md };
}

function buildTimeline(records, range) {
  if (records.length === 0) return { granularity: range === 'today' ? 'hour' : 'day', points: [] };
  const granularity = range === 'today' ? 'hour' : 'day';
  const buckets = new Map();

  for (const r of records) {
    if (!r.tsMs) continue;
    const { key, label } = formatBucketKey(r.tsMs, granularity);
    let b = buckets.get(key);
    if (!b) {
      b = { key, label, calls: 0, tokens: 0, cost: 0, errorCalls: 0 };
      buckets.set(key, b);
    }
    b.calls += 1;
    b.tokens += r.totalTokens;
    b.cost += r.estimatedCost;
    if (r.status === 'error') b.errorCalls += 1;
  }

  const points = [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
  return { granularity, points: points.slice(-31) };
}

function normalizeStatus(raw) {
  if (raw === 'error') return 'error';
  if (raw === 'blocked') return 'blocked';
  return 'ok';
}

function normalizeUsageSource(raw) {
  if (raw === 'api' || raw === 'estimated' || raw === 'unknown') return raw;
  return 'api';
}

function normalizeRecord(rec, trajectories, byId, pricingConfig) {
  const tsMs = Number(rec.ts_ms) || parseIsoMs(rec.ts) || 0;
  const inTok = Math.max(0, Number(rec.input_tokens) || 0);
  const outTok = Math.max(0, Number(rec.output_tokens) || 0);
  const cachedTok = Math.max(0, Number(rec.cached_tokens) || 0);
  const reasonTok = Math.max(0, Number(rec.reasoning_tokens) || 0);
  const totTok = Math.max(0, Number(rec.total_tokens) || (inTok + outTok));
  const latencyMs = Math.max(0, Number(rec.latency_ms) || 0);
  const rawTtft = rec.ttft_ms;
  const ttftMs =
    rawTtft !== null && rawTtft !== undefined && rawTtft !== '' && Number.isFinite(Number(rawTtft)) && Number(rawTtft) >= 0
      ? Math.round(Number(rawTtft))
      : null;
  const reasoningChars = Math.max(0, Number(rec.reasoning_chars) || 0);
  const retryCount = Math.max(0, Number(rec.retry_count) || 0);
  const internalStream = typeof rec.internal_stream === 'boolean' ? rec.internal_stream : null;
  const fallbackFrom = String(rec.fallback_from || '').trim();
  const fallbackReason = String(rec.fallback_reason || '').trim();
  const cacheHitPct = inTok > 0 ? Math.round((Math.min(inTok, cachedTok) / inTok) * 1000) / 10 : null;
  const thinkingRatioPct = outTok > 0 ? Math.round((reasonTok / outTok) * 1000) / 10 : null;
  const status = normalizeStatus(rec.status);
  const usageSource = status === 'error' && !rec.usage_source
    ? 'unknown'
    : normalizeUsageSource(rec.usage_source);

  const sess = enrichSession(rec, trajectories, byId);
  const provider = String(rec.provider || '');
  const providerLabel = String(rec.provider_label || provider || '');
  const modelRequested = String(rec.model_requested || '');
  const modelUsed = String(rec.model_used || modelRequested || 'unknown');

  const out = {
    id: String(rec.id || ''),
    ts: String(rec.ts || ''),
    tsMs,
    callGroupId: String(rec.call_group_id || ''),
    toolName: String(rec.tool_name || 'direct'),
    sessionKey: sess.sessionKey,
    sessionTitle: sess.sessionTitle,
    conversationId: sess.conversationId,
    continuationId: sess.continuationId,
    workspace: sess.workspace,
    matchKind: sess.matchKind,
    promptPreview: String(rec.prompt_preview || ''),
    provider,
    providerLabel,
    modelKey: `${provider || 'unknown'}::${modelUsed}`,
    modelRequested,
    modelUsed,
    reasoningEffort: String(rec.reasoning_effort || ''),
    inputTokens: inTok,
    outputTokens: outTok,
    cachedTokens: cachedTok,
    reasoningTokens: reasonTok,
    totalTokens: totTok,
    cacheHitPct,
    thinkingRatioPct,
    usageSource,
    latencyMs,
    ttftMs,
    reasoningChars,
    retryCount,
    internalStream,
    fallbackFrom,
    fallbackReason,
    status,
    error: String(rec.error || ''),
    estimatedCost: 0,
    priced: false,
  };
  const { cost, priced } = estimateRecordCost(out, pricingConfig);
  out.estimatedCost = Math.round(cost * 1_000_000) / 1_000_000;
  out.priced = priced;
  return out;
}

function applySecondaryFilters(records, filters) {
  const modelKey = String(filters.modelKey || '').trim();
  const model = String(filters.model || '').trim();
  const session = String(filters.session || '').trim();
  const tool = String(filters.tool || '').trim();
  const status = String(filters.status || '').trim();
  const q = String(filters.search || '').trim().toLowerCase();

  return records.filter((r) => {
    if (modelKey && r.modelKey !== modelKey) return false;
    if (model && r.modelUsed !== model) return false;
    if (session && r.sessionKey !== session) return false;
    if (tool && r.toolName !== tool) return false;
    if (status && r.status !== status) return false;
    if (q) {
      const hay = [
        r.sessionTitle,
        r.promptPreview,
        r.modelUsed,
        r.modelRequested,
        r.providerLabel,
        r.toolName,
        r.conversationId,
        r.continuationId,
        r.callGroupId,
        r.workspace,
        r.fallbackFrom,
        r.fallbackReason,
        r.error,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function aggregateMetrics(records) {
  let okCalls = 0;
  let blockedCalls = 0;
  let errorCalls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let estimatedCost = 0;
  let pricedCalls = 0;
  let latencySum = 0;
  let latencyCount = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let reasoningCalls = 0;
  let fallbackCalls = 0;
  let retriedCalls = 0;
  const errorBreakdownMap = new Map();

  const modelMap = new Map();
  const sessionMap = new Map();
  const toolMap = new Map();
  const groupMap = new Map();

  for (const r of records) {
    if (r.status === 'error') {
      errorCalls += 1;
      const errSig = String(r.error || 'Unknown error').split('\n')[0].slice(0, 72);
      errorBreakdownMap.set(errSig, (errorBreakdownMap.get(errSig) || 0) + 1);
    } else if (r.status === 'blocked') blockedCalls += 1;
    else okCalls += 1;

    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
    cachedTokens += r.cachedTokens;
    reasoningTokens += r.reasoningTokens;
    totalTokens += r.totalTokens;
    estimatedCost += r.estimatedCost;
    if (r.priced) pricedCalls += 1;
    if (r.reasoningTokens > 0) reasoningCalls += 1;
    if (r.fallbackFrom) fallbackCalls += 1;
    if (r.retryCount > 0) retriedCalls += 1;

    if (r.latencyMs > 0) {
      latencySum += r.latencyMs;
      latencyCount += 1;
    }
    if (r.ttftMs != null && r.ttftMs >= 0) {
      ttftSum += r.ttftMs;
      ttftCount += 1;
    }

    // By (provider, modelUsed)
    let m = modelMap.get(r.modelKey);
    if (!m) {
      m = {
        modelKey: r.modelKey,
        model: r.modelUsed,
        provider: r.provider,
        providerLabel: r.providerLabel || r.provider,
        calls: 0,
        okCalls: 0,
        blockedCalls: 0,
        errorCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        reasoningCalls: 0,
        totalTokens: 0,
        estimatedCost: 0,
        pricedCalls: 0,
        latencySum: 0,
        latencyCount: 0,
        ttftSum: 0,
        ttftCount: 0,
      };
      modelMap.set(r.modelKey, m);
    }
    m.calls += 1;
    if (r.status === 'error') m.errorCalls += 1;
    else if (r.status === 'blocked') m.blockedCalls += 1;
    else m.okCalls += 1;
    m.inputTokens += r.inputTokens;
    m.outputTokens += r.outputTokens;
    m.cachedTokens += r.cachedTokens;
    m.reasoningTokens += r.reasoningTokens;
    if (r.reasoningTokens > 0) m.reasoningCalls += 1;
    m.totalTokens += r.totalTokens;
    m.estimatedCost += r.estimatedCost;
    if (r.priced) m.pricedCalls += 1;
    if (r.latencyMs > 0) {
      m.latencySum += r.latencyMs;
      m.latencyCount += 1;
    }
    if (r.ttftMs != null && r.ttftMs >= 0) {
      m.ttftSum += r.ttftMs;
      m.ttftCount += 1;
    }

    // By session
    let s = sessionMap.get(r.sessionKey);
    if (!s) {
      s = {
        sessionKey: r.sessionKey,
        title: r.sessionTitle,
        conversationId: r.conversationId,
        continuationId: r.continuationId,
        workspace: r.workspace,
        matchKind: r.matchKind,
        calls: 0,
        okCalls: 0,
        blockedCalls: 0,
        errorCalls: 0,
        models: new Set(),
        tools: new Set(),
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        estimatedCost: 0,
        firstTs: r.ts,
        lastTs: r.ts,
        lastTsMs: r.tsMs,
      };
      sessionMap.set(r.sessionKey, s);
    }
    s.calls += 1;
    if (r.status === 'error') s.errorCalls += 1;
    else if (r.status === 'blocked') s.blockedCalls += 1;
    else s.okCalls += 1;
    s.models.add(r.modelUsed);
    s.tools.add(r.toolName);
    s.inputTokens += r.inputTokens;
    s.outputTokens += r.outputTokens;
    s.cachedTokens += r.cachedTokens;
    s.totalTokens += r.totalTokens;
    s.estimatedCost += r.estimatedCost;
    if (r.tsMs >= s.lastTsMs) {
      s.lastTsMs = r.tsMs;
      s.lastTs = r.ts;
    }

    // By tool
    let t = toolMap.get(r.toolName);
    if (!t) {
      t = { tool: r.toolName, calls: 0, totalTokens: 0, estimatedCost: 0, latencySum: 0, latencyCount: 0 };
      toolMap.set(r.toolName, t);
    }
    t.calls += 1;
    t.totalTokens += r.totalTokens;
    t.estimatedCost += r.estimatedCost;
    if (r.latencyMs > 0) {
      t.latencySum += r.latencyMs;
      t.latencyCount += 1;
    }

    // Collaboration groups (by PAL thread continuationId, else single-call callGroupId)
    const gKey = r.continuationId ? `thread:${r.continuationId}` : (r.callGroupId ? `call:${r.callGroupId}` : `id:${r.id}`);
    let g = groupMap.get(gKey);
    if (!g) {
      g = {
        groupKey: gKey,
        kind: r.continuationId ? 'thread' : 'call',
        continuationId: r.continuationId,
        sessionTitle: r.sessionTitle,
        matchKind: r.matchKind,
        tools: new Set(),
        models: new Set(),
        calls: 0,
        okCalls: 0,
        errorCalls: 0,
        blockedCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCost: 0,
        totalLatencyMs: 0,
        lastTs: r.ts,
        lastTsMs: r.tsMs,
        items: [],
      };
      groupMap.set(gKey, g);
    }
    g.calls += 1;
    if (r.status === 'error') g.errorCalls += 1;
    else if (r.status === 'blocked') g.blockedCalls += 1;
    else g.okCalls += 1;
    g.tools.add(r.toolName);
    g.models.add(r.modelUsed);
    g.inputTokens += r.inputTokens;
    g.outputTokens += r.outputTokens;
    g.totalTokens += r.totalTokens;
    g.estimatedCost += r.estimatedCost;
    g.totalLatencyMs += r.latencyMs;
    if (r.tsMs >= g.lastTsMs) {
      g.lastTsMs = r.tsMs;
      g.lastTs = r.ts;
    }
    g.items.push(r);
  }

  const byModel = [...modelMap.values()]
    .map((m) => ({
      ...m,
      estimatedCost: Math.round(m.estimatedCost * 1_000_000) / 1_000_000,
      avgLatencyMs: m.latencyCount > 0 ? Math.round(m.latencySum / m.latencyCount) : 0,
      avgTtftMs: m.ttftCount > 0 ? Math.round(m.ttftSum / m.ttftCount) : null,
      cacheHitPct: m.inputTokens > 0 ? Math.round((Math.min(m.inputTokens, m.cachedTokens) / m.inputTokens) * 1000) / 10 : 0,
      avgReasoningTokens: m.reasoningCalls > 0 ? Math.round(m.reasoningTokens / m.reasoningCalls) : 0,
      thinkingRatioPct: m.outputTokens > 0 ? Math.round((m.reasoningTokens / m.outputTokens) * 1000) / 10 : 0,
      sharePct: totalTokens > 0 ? Math.round((m.totalTokens / totalTokens) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls);

  const bySession = [...sessionMap.values()]
    .map((s) => ({
      ...s,
      models: [...s.models],
      tools: [...s.tools],
      estimatedCost: Math.round(s.estimatedCost * 1_000_000) / 1_000_000,
    }))
    .sort((a, b) => b.lastTsMs - a.lastTsMs);

  const byTool = [...toolMap.values()]
    .map((t) => ({
      ...t,
      estimatedCost: Math.round(t.estimatedCost * 1_000_000) / 1_000_000,
      avgLatencyMs: t.latencyCount > 0 ? Math.round(t.latencySum / t.latencyCount) : 0,
    }))
    .sort((a, b) => b.calls - a.calls);

  const groups = [...groupMap.values()]
    .map((g) => ({
      groupKey: g.groupKey,
      kind: g.kind,
      continuationId: g.continuationId,
      sessionTitle: g.sessionTitle,
      matchKind: g.matchKind,
      tools: [...g.tools],
      models: [...g.models],
      calls: g.calls,
      okCalls: g.okCalls,
      errorCalls: g.errorCalls,
      blockedCalls: g.blockedCalls,
      inputTokens: g.inputTokens,
      outputTokens: g.outputTokens,
      totalTokens: g.totalTokens,
      estimatedCost: Math.round(g.estimatedCost * 1_000_000) / 1_000_000,
      totalLatencyMs: g.totalLatencyMs,
      lastTs: g.lastTs,
      lastTsMs: g.lastTsMs,
      items: g.items.sort((a, b) => b.tsMs - a.tsMs),
    }))
    .sort((a, b) => b.lastTsMs - a.lastTsMs);

  const errorBreakdown = [...errorBreakdownMap.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  return {
    summary: {
      totalCalls: records.length,
      okCalls,
      blockedCalls,
      errorCalls,
      inputTokens,
      outputTokens,
      cachedTokens,
      reasoningTokens,
      reasoningCalls,
      totalTokens,
      avgCacheHitPct: inputTokens > 0 ? Math.round((Math.min(inputTokens, cachedTokens) / inputTokens) * 1000) / 10 : 0,
      avgReasoningTokens: reasoningCalls > 0 ? Math.round(reasoningTokens / reasoningCalls) : 0,
      thinkingRatioPct: outputTokens > 0 ? Math.round((reasoningTokens / outputTokens) * 1000) / 10 : 0,
      estimatedCost: Math.round(estimatedCost * 1_000_000) / 1_000_000,
      pricedCalls,
      avgLatencyMs: latencyCount > 0 ? Math.round(latencySum / latencyCount) : 0,
      avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
      fallbackCalls,
      retriedCalls,
      errorBreakdown,
      uniqueSessions: bySession.length,
      uniqueModels: byModel.length,
    },
    byModel,
    bySession,
    byTool,
    groups,
  };
}

export async function clearUsageRecords(serverDir) {
  const logPath = getUsageLogPath(serverDir);
  await withFileLock(logPath, async () => {
    await mkdir(dirname(logPath), { recursive: true });
    await writeFile(logPath, '', 'utf8');
    parsedLogCache = { path: logPath, mtimeMs: -1, size: -1, calls: [] };
  });
  return { ok: true, logPath, clearedAt: Date.now() };
}

async function computeFilteredDataset(serverDir, filters = {}) {
  const range = ['all', 'today', '7d', '30d'].includes(String(filters.range || ''))
    ? String(filters.range)
    : 'all';

  const [{ logPath, calls, fileBytes }, trajectories] = await Promise.all([
    readParsedCallRecords(serverDir),
    fetchAntigravityTrajectories(),
  ]);
  const pricingConfig = readPricingConfig(serverDir);
  const byId = new Map(trajectories.map((t) => [t.id, t]));

  const now = Date.now();
  const todayStartMs = getLocalDayStartMs(new Date(now));
  const rangeCutoffMs =
    range === 'today'
      ? todayStartMs
      : range === '7d'
        ? now - 7 * 86400_000
        : range === '30d'
          ? now - 30 * 86400_000
          : 0;

  let todayCalls = 0;
  let todayTokens = 0;
  let todayCost = 0;
  const inRangeRaw = [];

  for (const rec of calls) {
    const tsMs = Number(rec.ts_ms) || parseIsoMs(rec.ts) || 0;
    const inTok = Math.max(0, Number(rec.input_tokens) || 0);
    const outTok = Math.max(0, Number(rec.output_tokens) || 0);
    const totTok = Math.max(0, Number(rec.total_tokens) || (inTok + outTok));

    if (tsMs >= todayStartMs) {
      todayCalls += 1;
      todayTokens += totTok;
      const tmp = {
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: Math.max(0, Number(rec.cached_tokens) || 0),
        modelUsed: String(rec.model_used || rec.model_requested || ''),
        modelRequested: String(rec.model_requested || ''),
        status: normalizeStatus(rec.status),
        usageSource: normalizeUsageSource(rec.usage_source),
      };
      todayCost += estimateRecordCost(tmp, pricingConfig).cost;
    }

    if (rangeCutoffMs === 0 || tsMs >= rangeCutoffMs) {
      inRangeRaw.push(rec);
    }
  }

  const inRangeEnriched = inRangeRaw.map((r) => normalizeRecord(r, trajectories, byId, pricingConfig));
  const rangeAgg = aggregateMetrics(inRangeEnriched);
  const filtered = applySecondaryFilters(inRangeEnriched, filters).sort((a, b) => b.tsMs - a.tsMs);
  const filteredAgg = aggregateMetrics(filtered);

  return {
    range,
    logPath,
    fileBytes,
    allTimeCalls: calls.length,
    todayCalls,
    todayTokens,
    todayCost: Math.round(todayCost * 1_000_000) / 1_000_000,
    pricingConfig,
    rangeAgg,
    filtered,
    filteredAgg,
  };
}

export async function getUsageAnalytics(serverDir, filters = {}) {
  const ds = await computeFilteredDataset(serverDir, filters);
  const offset = Math.max(0, Number.parseInt(String(filters.offset ?? '0'), 10) || 0);
  const rawLimit = Number.parseInt(String(filters.limit ?? '100'), 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, rawLimit) : 100;

  const pageRecords = ds.filtered.slice(offset, offset + limit);
  const timeline = buildTimeline(ds.filtered, ds.range);

  return {
    ok: true,
    range: ds.range,
    logPath: ds.logPath,
    retention: {
      maxRecords: RETENTION_MAX_RECORDS,
      maxBytes: RETENTION_MAX_BYTES,
      currentBytes: ds.fileBytes,
    },
    pricing: {
      currency: ds.pricingConfig.currency,
      usdToCny: ds.pricingConfig.usdToCny,
      configuredModels: Object.keys(ds.pricingConfig.models).length,
    },
    summary: {
      ...ds.filteredAgg.summary,
      allTimeCalls: ds.allTimeCalls,
      rangeTotalCalls: ds.rangeAgg.summary.totalCalls,
      todayCalls: ds.todayCalls,
      todayTokens: ds.todayTokens,
      todayCost: ds.todayCost,
    },
    // Keep range-level byModel/bySession facets so clicking one filter doesn't hide sibling filters,
    // while also returning filtered aggregations & timeline.
    byModel: ds.rangeAgg.byModel,
    bySession: ds.rangeAgg.bySession,
    byTool: ds.rangeAgg.byTool,
    filteredByModel: ds.filteredAgg.byModel,
    timeline,
    groups: ds.filteredAgg.groups.slice(0, 200),
    totalGroups: ds.filteredAgg.groups.length,
    pagination: {
      offset,
      limit,
      total: ds.filtered.length,
      hasMore: offset + pageRecords.length < ds.filtered.length,
    },
    totalRecordCount: ds.filtered.length,
    records: pageRecords,
  };
}

function csvCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export async function exportUsageRecords(serverDir, filters = {}, format = 'csv') {
  const ds = await computeFilteredDataset(serverDir, filters);
  const records = ds.filtered;

  if (format === 'json') {
    const body = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        range: ds.range,
        currency: ds.pricingConfig.currency,
        retention: { maxRecords: RETENTION_MAX_RECORDS, maxBytes: RETENTION_MAX_BYTES },
        summary: ds.filteredAgg.summary,
        recordCount: records.length,
        records,
      },
      null,
      2
    );
    return {
      contentType: 'application/json; charset=utf-8',
      filename: `pal-usage-${ds.range}-${new Date().toISOString().slice(0, 10)}.json`,
      body,
      count: records.length,
    };
  }

  const headers = [
    '时间', '所属会话', '匹配方式', '会话ID', '线程ID', '工作区',
    '工具', '模型', '请求模型', '思考档位', '提供商',
    '总Token', '输入Token', '输出Token', '缓存Token', '缓存命中率%', '思考Token', '思考占比%', '用量来源',
    `预估费用(${ds.pricingConfig.currency})`, '耗时ms', '首字节TTFT(ms)', '重试次数', '内部流式', '降级来源', '降级原因',
    '状态', '错误信息', '提示词摘要',
  ];
  const lines = [headers.map(csvCell).join(',')];
  for (const r of records) {
    lines.push(
      [
        r.ts,
        r.sessionTitle,
        r.matchKind,
        r.conversationId,
        r.continuationId,
        r.workspace,
        r.toolName,
        r.modelUsed,
        r.modelRequested,
        r.reasoningEffort,
        r.providerLabel || r.provider,
        r.totalTokens,
        r.inputTokens,
        r.outputTokens,
        r.cachedTokens,
        r.cacheHitPct != null ? r.cacheHitPct : '',
        r.reasoningTokens,
        r.thinkingRatioPct != null ? r.thinkingRatioPct : '',
        r.usageSource,
        r.priced ? r.estimatedCost.toFixed(6) : '',
        r.latencyMs,
        r.ttftMs != null ? r.ttftMs : '',
        r.retryCount,
        r.internalStream === null ? '' : (r.internalStream ? 'SSE' : 'non-stream'),
        r.fallbackFrom,
        r.fallbackReason,
        r.status,
        r.error,
        r.promptPreview,
      ]
        .map(csvCell)
        .join(',')
    );
  }
  return {
    contentType: 'text/csv; charset=utf-8',
    filename: `pal-usage-${ds.range}-${new Date().toISOString().slice(0, 10)}.csv`,
    body: `\uFEFF${lines.join('\r\n')}`,
    count: records.length,
  };
}
