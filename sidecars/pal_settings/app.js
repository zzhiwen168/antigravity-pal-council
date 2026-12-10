(() => {
  const API_BASE = window.location.pathname.replace(/\/full\/?$/, '').replace(/\/$/, '');
  const apiUrl = (p) => `${API_BASE}${p}`;
  const SESSION_TOKEN = document.querySelector('meta[name="pal-session-token"]')?.content || '';

  const NON_SECRET_INPUT_IDS = [
    'CUSTOM_API_URL',
    'CUSTOM_ALLOWED_MODELS',
    'CUSTOM_CONNECT_TIMEOUT',
    'CUSTOM_READ_TIMEOUT',
    'OPENAI_ALLOWED_MODELS',
    'GEMINI_BASE_URL',
    'GOOGLE_ALLOWED_MODELS',
    'XAI_ALLOWED_MODELS',
    'AZURE_OPENAI_ENDPOINT',
    'AZURE_OPENAI_API_VERSION',
    'AZURE_OPENAI_ALLOWED_MODELS',
    'DIAL_API_HOST',
    'DIAL_API_VERSION',
    'DEFAULT_MODEL',
    'LOCALE',
    'DEFAULT_THINKING_MODE_THINKDEEP',
    'DEFAULT_REASONING_EFFORT',
    'REASONING_EFFORT_POLICY',
    'PAL_FALLBACK_MODEL',
    'PAL_CONSENSUS_CONCURRENCY',
    'PAL_REVIEW_ROUTING_MODE',
    'PAL_PREFERRED_CLI',
    'PAL_CLI_DEFAULT_SANDBOX',
    'PAL_CLI_DEFAULT_MODEL',
    'PAL_CLI_TIMEOUT_SECONDS',
    'PAL_CLI_ALLOWED_ROOTS',
    'LOG_LEVEL',
  ];

  const SECRET_KEY_IDS = [
    'CUSTOM_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'XAI_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'DIAL_API_KEY',
  ];

  const state = {
    env: {},
    envPath: '',
    envRevision: '',
    secretStatus: {},
    clearSecrets: new Set(),
    activeProviders: [],
    allTools: [],
    catalogs: [],
    currentCatalogKey: 'custom',
    catalogRevision: '',
    catalogReqSeq: 0,
    catalogSaving: false,
    models: [],
    catalogFilePath: '',
    remoteModels: [],
    configSync: { needsRestart: false },

    // Usage state
    usageRange: 'all',
    usageData: null,
    usageRecords: [],
    usageOffset: 0,
    usageLimit: 100,
    usageFilterModelKey: '',
    usageFilterSession: '',
    usageFilterTool: '',
    usageFilterStatus: '',
    usageSearch: '',
    usageView: 'flat',
    expandedRecordIds: new Set(),
    trendMetric: 'tokens',
    usageReqSeq: 0,
    usageAbort: null,
    clearEpoch: 0,
    clearing: false,
    autoRefreshTimer: null,
    searchDebounceTimer: null,

    // Pricing state
    pricing: { currency: 'USD', usdToCny: 7.2, models: {} },
    cliStatus: [],
  };

  const $ = (id) => document.getElementById(id);

  let toastTimer = null;
  function showToast(msg, kind = 'ok') {
    const el = $('toast');
    el.textContent = msg;
    el.className = `toast ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  function showReloadBanner() {
    $('reload-banner').classList.remove('hidden');
  }

  function buildHeaders(extra = {}) {
    const h = { ...extra };
    if (SESSION_TOKEN) h['X-PAL-Session'] = SESSION_TOKEN;
    return h;
  }

  async function apiFetch(path, options = {}) {
    const headers = buildHeaders({ 'Content-Type': 'application/json', ...(options.headers || {}) });
    const res = await fetch(apiUrl(path), { ...options, headers });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-panel').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `tab-${tabName}`);
    });
    if (tabName === 'usage') {
      loadUsage({ silent: true, resetPage: true });
    }
  }

  /* ==================== Formatting Helpers ==================== */
  function formatInt(n) {
    const num = Number(n);
    if (!Number.isFinite(num)) return '0';
    return Math.round(num).toLocaleString('zh-CN');
  }

  function formatTokensCompact(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) return '0';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
    return formatInt(num);
  }

  function currencySymbol(code) {
    return code === 'CNY' ? '¥' : '$';
  }

  function formatCost(val, currency = state.usageData?.pricing?.currency || state.pricing.currency || 'USD') {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return '—';
    const sym = currencySymbol(currency);
    if (num < 0.0001) return `<${sym}0.0001`;
    if (num < 0.01) return `${sym}${num.toFixed(4)}`;
    if (num < 1) return `${sym}${num.toFixed(3)}`;
    return `${sym}${num.toFixed(2)}`;
  }

  function formatLatency(ms) {
    const num = Number(ms);
    if (!Number.isFinite(num) || num <= 0) return '—';
    if (num < 1000) return `${Math.round(num)}ms`;
    return `${(num / 1000).toFixed(2)}s`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatLocalTime(tsMs, tsIso, full = false) {
    const ms = Number(tsMs) || (tsIso ? Date.parse(tsIso) : 0);
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    const d = new Date(ms);
    const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    return full ? `${d.getFullYear()}-${md} ${hms}` : `${md} ${hms}`;
  }

  function matchKindShort(kind) {
    if (kind === 'exact') return '精确';
    if (kind === 'recorded') return '记录';
    if (kind === 'thread') return '线程';
    if (kind === 'inferred') return '推断';
    if (kind === 'workspace') return '工作区';
    return '独立';
  }

  function matchKindLabel(kind) {
    if (kind === 'exact') return '由环境变量精确关联到 Antigravity 会话';
    if (kind === 'recorded') return '日志中已记录的会话 ID（历史来源未标记）';
    if (kind === 'thread') return '按 PAL continuation_id 线程稳定归组';
    if (kind === 'inferred') return '按唯一匹配的时间窗口与工作区推断';
    if (kind === 'workspace') return '按工作区目录归组';
    return '未归属会话（独立调用）';
  }

  function usageSourceBadge(src) {
    if (src === 'estimated') return { text: '估', title: '上游未返回 usage 字段，按字符数估算' };
    if (src === 'unknown') return { text: '未知', title: '调用失败或上游/CLI 未报告 Token 用量' };
    return null;
  }

  function statusMeta(status) {
    if (status === 'error') return { cls: 'err', text: '失败' };
    if (status === 'blocked') return { cls: 'warn', text: '拦截' };
    return { cls: 'ok', text: '成功' };
  }

  /* ==================== Usage Query & Rendering ==================== */
  function buildUsageQueryParams({ includePagination = true, offsetOverride = null } = {}) {
    const params = new URLSearchParams();
    params.set('range', state.usageRange);
    if (state.usageFilterModelKey) params.set('modelKey', state.usageFilterModelKey);
    if (state.usageFilterSession) params.set('session', state.usageFilterSession);
    if (state.usageFilterTool) params.set('tool', state.usageFilterTool);
    if (state.usageFilterStatus) params.set('status', state.usageFilterStatus);
    if (state.usageSearch.trim()) params.set('search', state.usageSearch.trim());
    if (includePagination) {
      params.set('offset', String(offsetOverride !== null ? offsetOverride : state.usageOffset));
      params.set('limit', String(state.usageLimit));
    }
    return params;
  }

  function syncUsageSelectOptions(selectEl, entries, placeholder, currentValue) {
    const seen = new Set();
    const list = [];
    for (const item of entries) {
      if (!item.value || seen.has(item.value)) continue;
      seen.add(item.value);
      list.push(item);
    }
    if (currentValue && !seen.has(currentValue)) {
      list.unshift({ value: currentValue, label: currentValue });
    }
    selectEl.innerHTML = '';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = placeholder;
    selectEl.appendChild(first);
    for (const item of list) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      if (item.value === currentValue) opt.selected = true;
      selectEl.appendChild(opt);
    }
  }

  function renderTrendChart(timeline, currency) {
    const wrap = $('usage-trend-chart');
    wrap.innerHTML = '';
    const granEl = $('trend-granularity');
    granEl.textContent = timeline?.granularity === 'hour' ? '（按小时）' : '（按天）';

    const points = Array.isArray(timeline?.points) ? timeline.points : [];
    if (points.length === 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '当前筛选条件下暂无趋势数据。';
      wrap.appendChild(p);
      return;
    }

    const metric = state.trendMetric;
    const values = points.map((pt) => (metric === 'calls' ? pt.calls : metric === 'cost' ? pt.cost : pt.tokens));
    const maxVal = Math.max(...values, 0);
    if (maxVal <= 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = metric === 'cost' ? '尚未配置对应模型单价，暂无费用趋势。' : '当前筛选范围内该指标全为 0。';
      wrap.appendChild(p);
      return;
    }

    const svgNS = 'http://www.w3.org/2000/svg';
    const W = 720;
    const H = 152;
    const padL = 52;
    const padR = 14;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'trend-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'PAL 用量趋势图');

    const defs = document.createElementNS(svgNS, 'defs');
    const grad = document.createElementNS(svgNS, 'linearGradient');
    grad.setAttribute('id', 'palBarGrad');
    grad.setAttribute('x1', '0');
    grad.setAttribute('y1', '0');
    grad.setAttribute('x2', '0');
    grad.setAttribute('y2', '1');
    const s1 = document.createElementNS(svgNS, 'stop');
    s1.setAttribute('offset', '0%');
    s1.setAttribute('stop-color', '#38bdf8');
    const s2 = document.createElementNS(svgNS, 'stop');
    s2.setAttribute('offset', '100%');
    s2.setAttribute('stop-color', '#6366f1');
    grad.append(s1, s2);
    defs.appendChild(grad);
    svg.appendChild(defs);

    const fmtTick = (v) =>
      metric === 'calls' ? formatInt(v) : metric === 'cost' ? formatCost(v, currency) : formatTokensCompact(v);

    for (const frac of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - frac);
      const line = document.createElementNS(svgNS, 'line');
      line.setAttribute('x1', String(padL));
      line.setAttribute('x2', String(W - padR));
      line.setAttribute('y1', String(y));
      line.setAttribute('y2', String(y));
      line.setAttribute('class', 'trend-grid-line');
      svg.appendChild(line);

      const lbl = document.createElementNS(svgNS, 'text');
      lbl.setAttribute('x', String(padL - 6));
      lbl.setAttribute('y', String(y + 3));
      lbl.setAttribute('text-anchor', 'end');
      lbl.setAttribute('class', 'trend-axis-label');
      lbl.textContent = frac === 0 ? '0' : fmtTick(maxVal * frac);
      svg.appendChild(lbl);
    }

    const slotW = plotW / points.length;
    const barW = Math.max(6, Math.min(36, slotW * 0.62));
    const labelEvery = Math.max(1, Math.ceil(points.length / 8));

    points.forEach((pt, idx) => {
      const val = values[idx];
      const h = val > 0 ? Math.max(2, (val / maxVal) * plotH) : 0;
      const x = padL + idx * slotW + (slotW - barW) / 2;
      const y = padT + plotH - h;

      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', x.toFixed(1));
      rect.setAttribute('y', y.toFixed(1));
      rect.setAttribute('width', barW.toFixed(1));
      rect.setAttribute('height', h.toFixed(1));
      rect.setAttribute('rx', '3');
      rect.setAttribute('class', 'trend-bar');
      const title = document.createElementNS(svgNS, 'title');
      title.textContent = `${pt.key}\n调用: ${formatInt(pt.calls)} 次 (失败 ${formatInt(pt.errorCalls)})\nToken: ${formatInt(pt.tokens)}\n费用: ${formatCost(pt.cost, currency)}`;
      rect.appendChild(title);
      svg.appendChild(rect);

      if (idx % labelEvery === 0 || idx === points.length - 1) {
        const xl = document.createElementNS(svgNS, 'text');
        xl.setAttribute('x', (padL + idx * slotW + slotW / 2).toFixed(1));
        xl.setAttribute('y', String(H - 6));
        xl.setAttribute('text-anchor', 'middle');
        xl.setAttribute('class', 'trend-axis-label');
        xl.textContent = pt.label;
        svg.appendChild(xl);
      }
    });

    wrap.appendChild(svg);
  }

  function renderUsageByModel(byModel, currency) {
    const box = $('usage-by-model');
    box.innerHTML = '';
    $('btn-clear-model-filter').classList.toggle('hidden', !state.usageFilterModelKey);

    if (!byModel || byModel.length === 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '当前时间范围内暂无模型调用。';
      box.appendChild(p);
      return;
    }

    const totalCalls = byModel.reduce((acc, m) => acc + (m.calls || 0), 0) || 1;
    const hasTokens = byModel.some((m) => (m.totalTokens || 0) > 0);

    for (const m of byModel) {
      const row = document.createElement('div');
      row.className = `bar-row${state.usageFilterModelKey === m.modelKey ? ' selected' : ''}`;
      row.title = '点击按该通道与模型筛选';

      const top = document.createElement('div');
      top.className = 'bar-top';
      const name = document.createElement('span');
      name.className = 'bar-name';
      name.textContent = m.model;
      const val = document.createElement('span');
      val.className = 'bar-val';
      const pct = hasTokens ? m.sharePct : Math.round(((m.calls || 0) / totalCalls) * 1000) / 10;
      val.textContent = `${formatTokensCompact(m.totalTokens)} (${pct}%)`;
      top.append(name, val);

      const track = document.createElement('div');
      track.className = 'bar-track';
      const fill = document.createElement('div');
      fill.className = 'bar-fill';
      fill.style.width = `${Math.max(pct > 0 ? 3 : 0, Math.min(100, pct))}%`;
      track.appendChild(fill);

      const meta = document.createElement('div');
      meta.className = 'bar-meta';
      const parts = [
        m.providerLabel ? `通道 ${m.providerLabel}` : null,
        `${formatInt(m.calls)} 次${m.errorCalls > 0 ? ` (失败 ${formatInt(m.errorCalls)})` : ''}${m.blockedCalls > 0 ? ` (拦截 ${formatInt(m.blockedCalls)})` : ''}`,
        `入 ${formatTokensCompact(m.inputTokens)} / 出 ${formatTokensCompact(m.outputTokens)}`,
        m.cachedTokens > 0 ? `缓存 ${formatTokensCompact(m.cachedTokens)} (${m.cacheHitPct ?? 0}%)` : null,
        m.reasoningTokens > 0 ? `均思考 ${formatTokensCompact(m.avgReasoningTokens)} tok (占比 ${m.thinkingRatioPct ?? 0}%)` : null,
        m.estimatedCost > 0 ? `估费 ${formatCost(m.estimatedCost, currency)}` : null,
        m.avgTtftMs != null ? `均首字 ${formatLatency(m.avgTtftMs)}` : null,
        `均耗时 ${formatLatency(m.avgLatencyMs)}`,
      ].filter(Boolean);
      for (const txt of parts) {
        const span = document.createElement('span');
        span.textContent = txt;
        meta.appendChild(span);
      }

      row.append(top, track, meta);
      row.addEventListener('click', () => {
        state.usageFilterModelKey = state.usageFilterModelKey === m.modelKey ? '' : m.modelKey;
        $('filter-usage-model').value = state.usageFilterModelKey;
        loadUsage({ resetPage: true });
      });
      box.appendChild(row);
    }
  }

  function renderUsageBySession(bySession, currency) {
    const box = $('usage-by-session');
    box.innerHTML = '';
    $('btn-clear-session-filter').classList.toggle('hidden', !state.usageFilterSession);

    if (!bySession || bySession.length === 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '当前时间范围内暂无会话记录。';
      box.appendChild(p);
      return;
    }

    for (const sess of bySession) {
      const row = document.createElement('div');
      row.className = `session-row${state.usageFilterSession === sess.sessionKey ? ' selected' : ''}`;
      row.title = [
        sess.title,
        matchKindLabel(sess.matchKind),
        sess.conversationId ? `会话 ID: ${sess.conversationId}` : null,
        sess.continuationId ? `PAL 线程: ${sess.continuationId}` : null,
        sess.workspace ? `工作区: ${sess.workspace}` : null,
      ].filter(Boolean).join('\n');

      const top = document.createElement('div');
      top.className = 'session-top';
      const title = document.createElement('span');
      title.className = 'session-title';
      title.textContent = sess.title;
      const val = document.createElement('span');
      val.className = 'bar-val';
      val.textContent = sess.estimatedCost > 0
        ? `${formatTokensCompact(sess.totalTokens)} · ${formatCost(sess.estimatedCost, currency)}`
        : `${formatTokensCompact(sess.totalTokens)} tok`;
      top.append(title, val);

      const meta = document.createElement('div');
      meta.className = 'session-meta';

      const mTag = document.createElement('span');
      mTag.className = 'match-tag';
      mTag.textContent = matchKindShort(sess.matchKind);
      meta.appendChild(mTag);

      const callsSpan = document.createElement('span');
      callsSpan.textContent = `${formatInt(sess.calls)} 次${sess.errorCalls > 0 ? ` (失败 ${formatInt(sess.errorCalls)})` : ''}`;
      meta.appendChild(callsSpan);

      if (Array.isArray(sess.models) && sess.models.length > 0) {
        const modelsSpan = document.createElement('span');
        const preview = sess.models.slice(0, 2).join(', ');
        modelsSpan.textContent = `模型: ${preview}${sess.models.length > 2 ? ` +${sess.models.length - 2}` : ''}`;
        meta.appendChild(modelsSpan);
      }

      const timeSpan = document.createElement('span');
      timeSpan.textContent = `最近 ${formatLocalTime(sess.lastTsMs, sess.lastTs)}`;
      meta.appendChild(timeSpan);

      row.append(top, meta);
      row.addEventListener('click', () => {
        state.usageFilterSession = state.usageFilterSession === sess.sessionKey ? '' : sess.sessionKey;
        loadUsage({ resetPage: true });
      });
      box.appendChild(row);
    }
  }

  function buildDetailRowDom(r) {
    const trDet = document.createElement('tr');
    trDet.className = 'detail-row';
    const td = document.createElement('td');
    td.colSpan = 8;

    const grid = document.createElement('div');
    grid.className = 'detail-grid';

    const addField = (label, value) => {
      if (value === null || value === undefined || value === '') return;
      const item = document.createElement('div');
      item.className = 'detail-item';
      const lbl = document.createElement('span');
      lbl.className = 'detail-label';
      lbl.textContent = label;
      const val = document.createElement('span');
      val.className = 'detail-value';
      val.textContent = String(value);
      item.append(lbl, val);
      grid.appendChild(item);
    };

    addField('请求模型 → 实际模型', r.modelRequested && r.modelRequested !== r.modelUsed ? `${r.modelRequested} → ${r.modelUsed}` : r.modelUsed);
    if (r.fallbackFrom) {
      addField('自动降级', `由 ${r.fallbackFrom} 切换${r.fallbackReason ? ` (${r.fallbackReason})` : ''}`);
    }
    addField('思考档位', r.reasoningEffort || '—');
    addField(
      '思考深度',
      r.reasoningTokens > 0
        ? `${formatInt(r.reasoningTokens)} tok${r.thinkingRatioPct != null ? ` (占输出 ${r.thinkingRatioPct}%)` : ''}${r.reasoningChars > 0 ? ` · 流式 ${formatInt(r.reasoningChars)} 字符` : ''}`
        : (r.reasoningChars > 0 ? `流式 ${formatInt(r.reasoningChars)} 字符` : '0')
    );
    addField(
      '缓存命中率',
      r.inputTokens > 0
        ? `${r.cacheHitPct ?? 0}% (${formatInt(r.cachedTokens)} / ${formatInt(r.inputTokens)})`
        : '—'
    );
    addField(
      '耗时与传输',
      `总 ${formatLatency(r.latencyMs)}${r.ttftMs != null ? ` · 首字 ${formatLatency(r.ttftMs)}` : ''} · ${
        r.internalStream === true ? 'SSE 流式' : (r.internalStream === false ? '非流式' : '默认')
      }${r.retryCount > 0 ? ` · 重试 ${r.retryCount} 次` : ''}`
    );
    addField('PAL 线程 (continuation_id)', r.continuationId || '—');
    addField('调用组 (call_group_id)', r.callGroupId || '—');
    if (r.workspace) addField('工作区', r.workspace);
    if (r.conversationId) addField('Antigravity 会话 ID', r.conversationId);
    addField('记录 ID', r.id || '—');

    td.appendChild(grid);

    if (r.error) {
      const errBox = document.createElement('div');
      errBox.className = 'detail-error';
      errBox.textContent = `错误详情: ${r.error}`;
      td.appendChild(errBox);
    }

    trDet.appendChild(td);
    return trDet;
  }

  function renderErrorBreakdown(errorBreakdown) {
    const bar = $('usage-error-breakdown');
    if (!bar) return;
    bar.innerHTML = '';
    if (!Array.isArray(errorBreakdown) || errorBreakdown.length === 0) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const title = document.createElement('span');
    title.className = 'error-breakdown-title';
    title.textContent = '高频错误分布:';
    bar.appendChild(title);
    for (const item of errorBreakdown) {
      const chip = document.createElement('span');
      chip.className = 'error-chip';
      chip.textContent = `${item.count}× ${item.label}`;
      chip.title = `${item.label} (${item.count} 次)`;
      bar.appendChild(chip);
    }
  }

  function renderUsageFlatTable(currency) {
    const tbody = $('usage-records-tbody');
    tbody.innerHTML = '';
    const records = state.usageRecords || [];
    const pg = state.usageData?.pagination || { total: 0, hasMore: false };

    if (records.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 8;
      td.className = 'hint';
      td.style.textAlign = 'center';
      td.style.padding = '18px';
      td.textContent = '当前筛选条件下暂无调用记录';
      tr.appendChild(td);
      tbody.appendChild(tr);
      $('usage-pagination-bar').classList.add('hidden');
      return;
    }

    for (const r of records) {
      const recKey = r.id || `${r.tsMs}-${r.modelUsed}-${r.latencyMs}`;
      const isExpanded = state.expandedRecordIds.has(recKey);
      const tr = document.createElement('tr');
      tr.className = `usage-row-clickable${isExpanded ? ' expanded' : ''}`;
      tr.title = '点击展开/收起完整诊断详情';

      // Time
      const tdTime = document.createElement('td');
      tdTime.className = 'cell-time';
      const chev = document.createElement('span');
      chev.className = 'expand-chevron';
      chev.textContent = isExpanded ? '▾' : '▸';
      tdTime.append(chev, document.createTextNode(formatLocalTime(r.tsMs, r.ts)));
      tdTime.title = formatLocalTime(r.tsMs, r.ts, true);

      // Session
      const tdSess = document.createElement('td');
      const sLine = document.createElement('div');
      sLine.style.display = 'flex';
      sLine.style.alignItems = 'center';
      sLine.style.gap = '6px';
      const sTitle = document.createElement('span');
      sTitle.className = 'cell-session-title';
      sTitle.textContent = r.sessionTitle;
      const sTag = document.createElement('span');
      sTag.className = 'match-tag';
      sTag.textContent = matchKindShort(r.matchKind);
      sLine.append(sTitle, sTag);
      sLine.title = [
        r.sessionTitle,
        matchKindLabel(r.matchKind),
        r.conversationId ? `会话 ID: ${r.conversationId}` : null,
        r.continuationId ? `PAL 线程: ${r.continuationId}` : null,
        r.workspace ? `工作区: ${r.workspace}` : null,
      ].filter(Boolean).join('\n');
      tdSess.appendChild(sLine);

      if (r.promptPreview) {
        const prev = document.createElement('div');
        prev.className = 'cell-preview';
        prev.textContent = r.promptPreview;
        prev.title = r.promptPreview;
        tdSess.appendChild(prev);
      }

      // Tool
      const tdTool = document.createElement('td');
      const toolCode = document.createElement('code');
      toolCode.textContent = r.toolName;
      tdTool.appendChild(toolCode);

      // Model
      const tdModel = document.createElement('td');
      const mMain = document.createElement('div');
      mMain.className = 'cell-model';
      mMain.textContent = r.modelUsed;
      if (r.reasoningEffort) {
        const ef = document.createElement('span');
        ef.className = 'match-tag';
        ef.style.marginLeft = '5px';
        ef.textContent = r.reasoningEffort;
        ef.title = `本次调用实际发送的思考强度档位: ${r.reasoningEffort}`;
        mMain.appendChild(ef);
      }
      if (r.fallbackFrom) {
        const fb = document.createElement('span');
        fb.className = 'match-tag tag-warn';
        fb.style.marginLeft = '4px';
        fb.textContent = '降级';
        fb.title = `原请求模型 ${r.fallbackFrom} 瞬态失败后自动切换`;
        mMain.appendChild(fb);
      }
      if (r.modelRequested && r.modelRequested !== r.modelUsed) {
        mMain.title = `请求模型: ${r.modelRequested} → 实际响应: ${r.modelUsed}`;
      }
      const mSub = document.createElement('div');
      mSub.className = 'cell-sub';
      const subParts = [r.providerLabel || r.provider || '—'];
      if (r.internalStream === true) subParts.push('SSE');
      if (r.retryCount > 0) subParts.push(`重试×${r.retryCount}`);
      mSub.textContent = subParts.join(' · ');
      tdModel.append(mMain, mSub);

      // Tokens
      const tdTok = document.createElement('td');
      tdTok.className = 'num';
      const tMain = document.createElement('div');
      tMain.style.fontWeight = '700';
      tMain.textContent = r.usageSource === 'unknown' ? '—' : formatInt(r.totalTokens);
      const srcBadge = usageSourceBadge(r.usageSource);
      if (srcBadge) {
        const b = document.createElement('span');
        b.className = 'match-tag';
        b.style.marginLeft = '4px';
        b.textContent = srcBadge.text;
        b.title = srcBadge.title;
        tMain.appendChild(b);
      }
      const tSub = document.createElement('div');
      tSub.className = 'cell-sub';
      if (r.usageSource === 'unknown') {
        tSub.textContent = '无用量数据';
      } else {
        const tokParts = [`入 ${formatInt(r.inputTokens)}`, `出 ${formatInt(r.outputTokens)}`];
        if (r.cachedTokens > 0) tokParts.push(`缓 ${r.cacheHitPct ?? 0}%`);
        if (r.reasoningTokens > 0) tokParts.push(`思 ${formatInt(r.reasoningTokens)}`);
        tSub.textContent = tokParts.join(' / ');
      }
      tdTok.append(tMain, tSub);

      // Cost
      const tdCost = document.createElement('td');
      tdCost.className = 'num';
      tdCost.textContent = r.priced ? formatCost(r.estimatedCost, currency) : '—';

      // Latency + TTFT
      const tdLat = document.createElement('td');
      tdLat.className = 'num';
      const latMain = document.createElement('div');
      latMain.textContent = formatLatency(r.latencyMs);
      tdLat.appendChild(latMain);
      if (r.ttftMs != null) {
        const latSub = document.createElement('div');
        latSub.className = 'cell-sub';
        latSub.textContent = `首字 ${formatLatency(r.ttftMs)}`;
        tdLat.appendChild(latSub);
      }

      // Status
      const tdStatus = document.createElement('td');
      const st = statusMeta(r.status);
      const pill = document.createElement('span');
      pill.className = `status-pill ${st.cls}`;
      pill.textContent = st.text;
      if (r.error) pill.title = r.error;
      tdStatus.appendChild(pill);

      tr.append(tdTime, tdSess, tdTool, tdModel, tdTok, tdCost, tdLat, tdStatus);
      tr.addEventListener('click', () => {
        if (state.expandedRecordIds.has(recKey)) {
          state.expandedRecordIds.delete(recKey);
        } else {
          state.expandedRecordIds.add(recKey);
        }
        renderUsageFlatTable(currency);
      });
      tbody.appendChild(tr);
      if (isExpanded) {
        tbody.appendChild(buildDetailRowDom(r));
      }
    }

    const pgBar = $('usage-pagination-bar');
    if (pg.hasMore) {
      pgBar.classList.remove('hidden');
      $('usage-pagination-info').textContent = `已加载 ${formatInt(records.length)} / 共 ${formatInt(pg.total)} 条匹配记录`;
    } else {
      pgBar.classList.add('hidden');
    }
  }

  function renderUsageGroups(groups, currency) {
    const wrap = $('usage-groups-wrap');
    wrap.innerHTML = '';
    if (!groups || groups.length === 0) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = '当前筛选条件下暂无协同分组记录。';
      wrap.appendChild(p);
      return;
    }

    for (const g of groups) {
      const det = document.createElement('details');
      det.className = 'group-card';
      if (g.calls > 1) det.open = false;

      const sum = document.createElement('summary');
      const left = document.createElement('div');
      left.className = 'group-left';

      const title = document.createElement('div');
      title.className = 'group-title';
      const titleText = document.createElement('span');
      titleText.textContent = g.sessionTitle;
      const badge = document.createElement('span');
      badge.className = 'match-tag';
      badge.textContent = g.kind === 'thread' ? `线程协同 (${g.calls} 次)` : `单次工具 (${g.calls} 次)`;
      title.append(titleText, badge);

      const meta = document.createElement('div');
      meta.className = 'group-meta';
      [
        `工具: ${g.tools.join(', ')}`,
        `模型: ${g.models.join(', ')}`,
        `最近 ${formatLocalTime(g.lastTsMs, g.lastTs)}`,
        `累计耗时 ${formatLatency(g.totalLatencyMs)}`,
      ].forEach((txt) => {
        const sp = document.createElement('span');
        sp.textContent = txt;
        meta.appendChild(sp);
      });
      left.append(title, meta);

      const right = document.createElement('div');
      right.className = 'group-right';
      right.textContent = g.estimatedCost > 0
        ? `${formatInt(g.totalTokens)} tok · ${formatCost(g.estimatedCost, currency)}`
        : `${formatInt(g.totalTokens)} tok`;
      sum.append(left, right);

      const itemsBox = document.createElement('div');
      itemsBox.className = 'group-items';
      for (const item of g.items || []) {
        const row = document.createElement('div');
        row.className = 'group-item-row';
        const l = document.createElement('div');
        l.textContent = `${formatLocalTime(item.tsMs, item.ts)} · [${item.toolName}] ${item.modelUsed} (${item.providerLabel || item.provider})`;
        const r = document.createElement('div');
        const st = statusMeta(item.status);
        r.textContent = `${item.usageSource === 'unknown' ? '未知' : `${formatInt(item.totalTokens)} tok`}${item.priced ? ` · ${formatCost(item.estimatedCost, currency)}` : ''} · ${formatLatency(item.latencyMs)} · ${st.text}`;
        row.append(l, r);
        itemsBox.appendChild(row);
      }

      det.append(sum, itemsBox);
      wrap.appendChild(det);
    }
  }

  function renderUsage() {
    const data = state.usageData;
    if (!data) return;
    const s = data.summary || {};
    const currency = data.pricing?.currency || state.pricing.currency || 'USD';

    $('tab-usage-count').textContent = formatInt(s.allTimeCalls || 0);
    $('kpi-calls').textContent = formatInt(s.totalCalls || 0);
    $('kpi-calls-sub').textContent = `成功 ${formatInt(s.okCalls)} · 拦截 ${formatInt(s.blockedCalls)} · 失败 ${formatInt(s.errorCalls)}`;

    const kpiTok = $('kpi-tokens');
    kpiTok.textContent = formatTokensCompact(s.totalTokens || 0);
    kpiTok.title = `${formatInt(s.totalTokens || 0)} tokens`;

    const tokSub = [`入 ${formatTokensCompact(s.inputTokens)}`, `出 ${formatTokensCompact(s.outputTokens)}`];
    if (s.cachedTokens > 0) tokSub.push(`缓存命中 ${s.avgCacheHitPct ?? 0}%`);
    if (s.avgReasoningTokens > 0) tokSub.push(`均思考 ${formatTokensCompact(s.avgReasoningTokens)}`);
    $('kpi-tokens-sub').textContent = tokSub.join(' · ');

    const kpiCost = $('kpi-cost');
    if (s.pricedCalls > 0) {
      kpiCost.textContent = formatCost(s.estimatedCost, currency);
      kpiCost.title = `${currencySymbol(currency)}${Number(s.estimatedCost || 0).toFixed(6)}`;
      $('kpi-cost-sub').textContent = `已计价 ${formatInt(s.pricedCalls)} / ${formatInt(s.totalCalls)} 次 (${currency})`;
    } else {
      kpiCost.textContent = '—';
      kpiCost.title = '';
      $('kpi-cost-sub').textContent = '点击「单价配置」开启费用估算';
    }

    const kpiToday = $('kpi-today');
    kpiToday.textContent = formatTokensCompact(s.todayTokens || 0);
    kpiToday.title = `${formatInt(s.todayTokens || 0)} tokens`;
    $('kpi-today-sub').textContent = `今日 ${formatInt(s.todayCalls)} 次${s.todayCost > 0 ? ` · ${formatCost(s.todayCost, currency)}` : ''}`;

    $('kpi-latency').textContent = formatLatency(s.avgLatencyMs);
    const covParts = [`${formatInt(s.uniqueSessions)} 会话`, `${formatInt(s.uniqueModels)} 模型`];
    if (s.avgTtftMs != null) covParts.push(`均首字 ${formatLatency(s.avgTtftMs)}`);
    if (s.fallbackCalls > 0) covParts.push(`降级 ${formatInt(s.fallbackCalls)} 次`);
    $('kpi-coverage-sub').textContent = covParts.join(' · ');

    const isAllEmpty = (s.allTimeCalls || 0) === 0;
    $('usage-empty-state').classList.toggle('hidden', !isAllEmpty);
    $('usage-analytics-wrap').classList.toggle('hidden', isAllEmpty);
    $('btn-export-csv').disabled = isAllEmpty || state.clearing;
    $('btn-export-json').disabled = isAllEmpty || state.clearing;
    if (isAllEmpty) return;

    syncUsageSelectOptions(
      $('filter-usage-model'),
      (data.byModel || []).map((m) => ({
        value: m.modelKey,
        label: m.providerLabel ? `${m.model} (${m.providerLabel})` : m.model,
      })),
      '全部模型',
      state.usageFilterModelKey
    );
    syncUsageSelectOptions(
      $('filter-usage-tool'),
      (data.byTool || []).map((t) => ({ value: t.tool, label: t.tool })),
      '全部工具',
      state.usageFilterTool
    );

    const retBytes = data.retention?.currentBytes || 0;
    const retKb = retBytes > 1024 * 1024 ? `${(retBytes / 1024 / 1024).toFixed(2)} MiB` : `${Math.round(retBytes / 1024)} KiB`;
    $('usage-filtered-count').textContent = formatInt(data.totalRecordCount || 0);
    $('usage-log-path').textContent = data.logPath ? `日志：${data.logPath}（${retKb} / 上限 6 MiB）` : '';

    renderTrendChart(data.timeline, currency);
    renderUsageByModel(data.byModel || [], currency);
    renderUsageBySession(data.bySession || [], currency);
    renderErrorBreakdown(s.errorBreakdown || []);

    const isGrouped = state.usageView === 'grouped';
    $('usage-flat-wrap').classList.toggle('hidden', isGrouped);
    $('usage-groups-wrap').classList.toggle('hidden', !isGrouped);
    if (isGrouped) {
      renderUsageGroups(data.groups || [], currency);
    } else {
      renderUsageFlatTable(currency);
    }
  }

  async function loadUsage({ silent = false, resetPage = true, append = false } = {}) {
    if (state.clearing) return;

    if (resetPage && !append) {
      state.usageOffset = 0;
    }
    const offsetToFetch = append ? state.usageRecords.length : 0;

    if (state.usageAbort) {
      try { state.usageAbort.abort(); } catch {}
    }
    const controller = new AbortController();
    state.usageAbort = controller;
    const reqSeq = ++state.usageReqSeq;
    const epochAtStart = state.clearEpoch;
    const rangeAtStart = state.usageRange;

    try {
      const qs = buildUsageQueryParams({ includePagination: true, offsetOverride: offsetToFetch }).toString();
      const data = await apiFetch(`/api/usage?${qs}`, { signal: controller.signal });
      // Drop stale responses if newer request, range change, or clear happened in the meantime
      if (reqSeq !== state.usageReqSeq || epochAtStart !== state.clearEpoch || rangeAtStart !== state.usageRange) {
        return;
      }
      state.usageData = data;
      if (append) {
        state.usageRecords = [...state.usageRecords, ...(data.records || [])];
      } else {
        state.usageRecords = data.records || [];
      }
      state.usageOffset = state.usageRecords.length;
      renderUsage();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (!silent) showToast(`读取调用记录失败: ${err.message}`, 'err');
    }
  }

  async function exportAllFiltered(format) {
    if (state.clearing) return;
    try {
      const params = buildUsageQueryParams({ includePagination: false });
      params.set('format', format);
      const res = await fetch(apiUrl(`/api/usage/export?${params.toString()}`), {
        headers: buildHeaders(),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }
      const text = await res.text();
      const count = res.headers.get('X-Export-Count') || '';
      const mime = format === 'json' ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8';
      const stamp = new Date().toISOString().slice(0, 10);
      const ext = format === 'json' ? 'json' : 'csv';
      const blob = new Blob([text], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pal-usage-${state.usageRange}-${stamp}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`已全量导出${count ? ` ${count} 条` : ''}筛选记录 (${ext.toUpperCase()})`);
    } catch (err) {
      showToast(`导出失败: ${err.message}`, 'err');
    }
  }

  /* ==================== Pricing Drawer ==================== */
  function collectKnownModelNames() {
    const names = new Set(Object.keys(state.pricing.models || {}));
    for (const m of state.models || []) {
      if (m.model_name) names.add(m.model_name);
    }
    for (const m of state.usageData?.byModel || []) {
      if (m.model) names.add(m.model);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  function createPricingRowDom(modelName = '', price = {}) {
    const row = document.createElement('div');
    row.className = 'pricing-row';

    const inpModel = document.createElement('input');
    inpModel.type = 'text';
    inpModel.placeholder = '模型 ID，如 gpt-5.2';
    inpModel.value = modelName;
    inpModel.dataset.priceField = 'model';

    const inpIn = document.createElement('input');
    inpIn.type = 'number';
    inpIn.min = '0';
    inpIn.step = '0.001';
    inpIn.placeholder = '输入 / 1M';
    inpIn.value = price.inputPer1M != null ? String(price.inputPer1M) : '';
    inpIn.dataset.priceField = 'inputPer1M';

    const inpOut = document.createElement('input');
    inpOut.type = 'number';
    inpOut.min = '0';
    inpOut.step = '0.001';
    inpOut.placeholder = '输出 / 1M';
    inpOut.value = price.outputPer1M != null ? String(price.outputPer1M) : '';
    inpOut.dataset.priceField = 'outputPer1M';

    const inpCached = document.createElement('input');
    inpCached.type = 'number';
    inpCached.min = '0';
    inpCached.step = '0.001';
    inpCached.placeholder = '缓存 / 1M (可选)';
    inpCached.value = price.cachedPer1M != null ? String(price.cachedPer1M) : '';
    inpCached.dataset.priceField = 'cachedPer1M';

    const btnDel = document.createElement('button');
    btnDel.type = 'button';
    btnDel.className = 'btn btn-ghost btn-sm';
    btnDel.textContent = '移除';
    btnDel.addEventListener('click', () => row.remove());

    row.append(inpModel, inpIn, inpOut, inpCached, btnDel);
    return row;
  }

  function renderPricingDrawer() {
    $('pricing-currency').value = state.pricing.currency || 'USD';
    const box = $('pricing-rows');
    box.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'pricing-row pricing-header';
    ['模型 ID', '输入价 / 1M', '输出价 / 1M', '缓存价 / 1M', ''].forEach((t) => {
      const sp = document.createElement('span');
      sp.textContent = t;
      head.appendChild(sp);
    });
    box.appendChild(head);

    const names = collectKnownModelNames();
    if (names.length === 0) {
      box.appendChild(createPricingRowDom('', {}));
    } else {
      for (const n of names) {
        box.appendChild(createPricingRowDom(n, state.pricing.models?.[n] || {}));
      }
    }
  }

  async function loadPricing() {
    try {
      const res = await apiFetch('/api/pricing');
      state.pricing = {
        currency: res.currency || 'USD',
        usdToCny: res.usdToCny || 7.2,
        models: res.models || {},
      };
    } catch {}
  }

  async function savePricing() {
    const models = {};
    document.querySelectorAll('#pricing-rows .pricing-row:not(.pricing-header)').forEach((row) => {
      const name = row.querySelector('[data-price-field="model"]')?.value?.trim();
      if (!name) return;
      const inVal = row.querySelector('[data-price-field="inputPer1M"]')?.value?.trim();
      const outVal = row.querySelector('[data-price-field="outputPer1M"]')?.value?.trim();
      const cachedVal = row.querySelector('[data-price-field="cachedPer1M"]')?.value?.trim();
      models[name] = {
        inputPer1M: Number(inVal) || 0,
        outputPer1M: Number(outVal) || 0,
        ...(cachedVal !== '' && cachedVal != null ? { cachedPer1M: Number(cachedVal) || 0 } : {}),
      };
    });
    try {
      const res = await apiFetch('/api/pricing', {
        method: 'POST',
        body: JSON.stringify({
          currency: $('pricing-currency').value || 'USD',
          usdToCny: state.pricing.usdToCny || 7.2,
          models,
        }),
      });
      state.pricing = { currency: res.currency, usdToCny: res.usdToCny, models: res.models || {} };
      showToast('单价配置已保存并重算费用');
      await loadUsage({ resetPage: true });
    } catch (err) {
      showToast(`保存单价失败: ${err.message}`, 'err');
    }
  }

  /* ==================== Providers, Secrets & Tools ==================== */
  function setMiniBadge(id, on) {
    const el = $(id);
    if (!el) return;
    el.textContent = on ? '已配置' : '未配置';
    el.classList.toggle('on', Boolean(on));
  }

  function renderHeaderBadges() {
    const wrap = $('status-badges');
    wrap.innerHTML = '';
    if (state.configSync?.needsRestart) {
      const rb = document.createElement('span');
      rb.className = 'badge warn';
      rb.textContent = '配置待重启生效';
      rb.title = '磁盘配置已更新，请在插件页关闭再开启 pal-mcp 使其生效';
      wrap.appendChild(rb);
    }
    if (state.activeProviders.length === 0) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = '未配置提供商';
      wrap.appendChild(b);
    } else {
      for (const p of state.activeProviders) {
        const b = document.createElement('span');
        b.className = 'badge ok';
        b.textContent = p.name;
        wrap.appendChild(b);
      }
    }
    const mBadge = document.createElement('span');
    mBadge.className = 'badge';
    mBadge.textContent = `${state.currentCatalogKey}: ${state.models.length} 个模型`;
    wrap.appendChild(mBadge);
  }

  function renderSecretBadges() {
    for (const key of SECRET_KEY_IDS) {
      const input = $(`env-${key}`);
      const badge = $(`secret-badge-${key}`);
      const btnClear = document.querySelector(`[data-clear-secret="${key}"]`);
      const st = state.secretStatus[key] || { configured: false, hint: '' };
      const markedClear = state.clearSecrets.has(key);

      if (badge) {
        if (markedClear) {
          badge.textContent = '保存时将清空';
          badge.className = 'secret-tag clearing';
        } else if (st.configured) {
          badge.textContent = `已配置 (${st.hint})`;
          badge.className = 'secret-tag';
        } else {
          badge.textContent = '未配置';
          badge.className = 'secret-tag';
          badge.style.color = 'var(--muted)';
        }
        if (markedClear || st.configured) badge.style.color = '';
      }
      if (input) {
        input.placeholder = markedClear
          ? '已标记清空（输入新密钥可取消清空）'
          : (st.configured ? `已保存 (${st.hint})，留空则保持不变` : '未配置，输入新密钥');
      }
      if (btnClear) {
        btnClear.classList.toggle('active', markedClear);
        btnClear.textContent = markedClear ? '撤销清空' : '清除';
      }
    }
  }

  function renderEnvForm() {
    for (const key of NON_SECRET_INPUT_IDS) {
      const el = $(`env-${key}`);
      if (el) el.value = state.env[key] ?? '';
    }
    for (const key of SECRET_KEY_IDS) {
      const el = $(`env-${key}`);
      if (el) el.value = '';
    }
    state.clearSecrets.clear();
    renderSecretBadges();

    const streamCb = $('env-PAL_OPENAI_INTERNAL_STREAMING');
    if (streamCb) {
      streamCb.checked = String(state.env.PAL_OPENAI_INTERNAL_STREAMING || 'true').toLowerCase() !== 'false';
    }
    const previewCb = $('env-PAL_LOG_PROMPT_PREVIEW');
    if (previewCb) {
      previewCb.checked = String(state.env.PAL_LOG_PROMPT_PREVIEW || '').toLowerCase() === 'true';
    }
    const cliWriteCb = $('env-PAL_CLI_ALLOW_WRITE');
    if (cliWriteCb) {
      cliWriteCb.checked = String(state.env.PAL_CLI_ALLOW_WRITE || 'true').toLowerCase() !== 'false';
    }

    $('env-file-path').textContent = state.envPath || '';
    setMiniBadge('badge-openrouter', Boolean(state.secretStatus.OPENROUTER_API_KEY?.configured));
    setMiniBadge('badge-openai', Boolean(state.secretStatus.OPENAI_API_KEY?.configured));
    setMiniBadge('badge-gemini', Boolean(state.secretStatus.GEMINI_API_KEY?.configured));
    setMiniBadge('badge-xai', Boolean(state.secretStatus.XAI_API_KEY?.configured));
    setMiniBadge(
      'badge-azure',
      Boolean(state.secretStatus.AZURE_OPENAI_API_KEY?.configured && state.env.AZURE_OPENAI_ENDPOINT)
    );
    setMiniBadge('badge-dial', Boolean(state.secretStatus.DIAL_API_KEY?.configured));
    renderToolsGrid();
    renderModelSuggestions();
  }

  function renderToolsGrid() {
    const disabledSet = new Set(
      String(state.env.DISABLED_TOOLS || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    );
    const grid = $('tools-grid');
    grid.innerHTML = '';
    for (const tool of state.allTools) {
      const label = document.createElement('label');
      label.className = 'tool-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.toolId = tool.id;
      cb.checked = !disabledSet.has(tool.id.toLowerCase());
      const box = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'tool-name';
      title.textContent = tool.name;
      const desc = document.createElement('div');
      desc.className = 'tool-desc';
      desc.textContent = tool.desc;
      box.append(title, desc);
      label.append(cb, box);
      grid.appendChild(label);
    }
  }

  function renderModelSuggestions() {
    const dl = $('model-suggestions');
    dl.innerHTML = '';
    const opts = ['auto'];
    for (const m of state.models) {
      if (m.model_name) opts.push(m.model_name);
      if (Array.isArray(m.aliases)) {
        for (const a of m.aliases) opts.push(a);
      }
    }
    for (const v of [...new Set(opts)]) {
      const o = document.createElement('option');
      o.value = v;
      dl.appendChild(o);
    }
    const probeInp = $('probe-model-name');
    if (probeInp && !probeInp.value && state.models.length > 0 && state.models[0]?.model_name) {
      probeInp.value = state.models[0].model_name;
    }
  }

  function collectEnvPatch() {
    const patch = {};
    for (const key of NON_SECRET_INPUT_IDS) {
      const el = $(`env-${key}`);
      if (!el) continue;
      const cur = el.value.trim();
      const prev = String(state.env[key] ?? '').trim();
      if (cur !== prev) {
        patch[key] = cur;
      }
    }
    for (const key of SECRET_KEY_IDS) {
      const el = $(`env-${key}`);
      if (!el) continue;
      const val = el.value.trim();
      if (val) {
        patch[key] = val;
        state.clearSecrets.delete(key);
      }
    }

    const streamCb = $('env-PAL_OPENAI_INTERNAL_STREAMING');
    if (streamCb) {
      const curStream = streamCb.checked ? 'true' : 'false';
      const prevStream = String(state.env.PAL_OPENAI_INTERNAL_STREAMING || 'true').toLowerCase() !== 'false' ? 'true' : 'false';
      if (curStream !== prevStream) {
        patch.PAL_OPENAI_INTERNAL_STREAMING = curStream;
      }
    }

    const previewCb = $('env-PAL_LOG_PROMPT_PREVIEW');
    if (previewCb) {
      const curPreview = previewCb.checked ? 'true' : 'false';
      const prevPreview = String(state.env.PAL_LOG_PROMPT_PREVIEW || 'false').toLowerCase() === 'true' ? 'true' : 'false';
      if (curPreview !== prevPreview) {
        patch.PAL_LOG_PROMPT_PREVIEW = curPreview;
      }
    }

    const cliWriteCb = $('env-PAL_CLI_ALLOW_WRITE');
    if (cliWriteCb) {
      const curWrite = cliWriteCb.checked ? 'true' : 'false';
      const prevWrite = String(state.env.PAL_CLI_ALLOW_WRITE || 'true').toLowerCase() !== 'false' ? 'true' : 'false';
      if (curWrite !== prevWrite) {
        patch.PAL_CLI_ALLOW_WRITE = curWrite;
      }
    }

    const disabled = [];
    document.querySelectorAll('#tools-grid input[type="checkbox"]').forEach((cb) => {
      if (!cb.checked) disabled.push(cb.dataset.toolId);
    });
    const nextDisabled = disabled.join(',');
    const prevDisabled = String(state.env.DISABLED_TOOLS || '').trim();
    if (nextDisabled !== prevDisabled) {
      patch.DISABLED_TOOLS = nextDisabled;
    }

    return { patch, clearSecrets: [...state.clearSecrets] };
  }

  async function saveEnv() {
    const { patch, clearSecrets } = collectEnvPatch();
    if (Object.keys(patch).length === 0 && clearSecrets.length === 0) {
      showToast('配置未发生变化');
      return;
    }
    try {
      const res = await apiFetch('/api/env', {
        method: 'POST',
        body: JSON.stringify({
          env: patch,
          clearSecrets,
          expectedRevision: state.envRevision,
        }),
      });
      state.env = res.env || {};
      state.envRevision = res.envRevision || '';
      state.secretStatus = res.secretStatus || {};
      state.activeProviders = res.activeProviders || [];
      state.configSync = res.configSync || { needsRestart: true };
      renderEnvForm();
      renderHeaderBadges();
      showReloadBanner();
      showToast('配置已安全保存到 .env');
    } catch (err) {
      showToast(err.status === 409 ? `${err.message}` : `保存失败: ${err.message}`, 'err');
    }
  }

  /* ==================== Model Catalogs ==================== */
  function renderCatalogSelect() {
    const sel = $('select-catalog');
    sel.innerHTML = '';
    for (const c of state.catalogs) {
      const opt = document.createElement('option');
      opt.value = c.key;
      opt.textContent = c.label;
      if (c.key === state.currentCatalogKey) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function formatK(n) {
    const num = Number(n);
    if (!Number.isFinite(num) || num <= 0) return '—';
    return num >= 1000 ? `${Math.round(num / 1000)}K` : String(num);
  }

  function renderModelsList() {
    const q = ($('local-model-filter').value || '').trim().toLowerCase();
    $('models-count').textContent = String(state.models.length);
    $('catalog-file-path').textContent = state.catalogFilePath || '';
    const list = $('models-list');
    list.innerHTML = '';

    const entries = state.models
      .map((m, idx) => ({ m, idx }))
      .filter(({ m }) => {
        if (!q) return true;
        const hay = [m.model_name, ...(m.aliases || []), m.description || ''].join(' ').toLowerCase();
        return hay.includes(q);
      });

    if (entries.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = q ? '没有匹配的模型。' : '当前目录暂无模型，点击「+ 新增模型」或从上方「拉取可用模型列表」一键添加。';
      list.appendChild(empty);
      return;
    }

    for (const { m, idx } of entries) {
      const card = document.createElement('div');
      card.className = 'model-card';

      const head = document.createElement('div');
      head.className = 'model-card-head';
      const idEl = document.createElement('div');
      idEl.className = 'model-id';
      idEl.textContent = m.model_name;
      const scoreEl = document.createElement('span');
      scoreEl.className = 'tag';
      scoreEl.textContent = `评分 ${m.intelligence_score ?? 12}`;
      head.append(idEl, scoreEl);

      const meta = document.createElement('div');
      meta.className = 'model-meta';
      const ctx = document.createElement('span');
      ctx.className = 'tag';
      ctx.textContent = `上下文 ${formatK(m.context_window)}`;
      const out = document.createElement('span');
      out.className = 'tag';
      out.textContent = `输出 ${formatK(m.max_output_tokens)}`;
      meta.append(ctx, out);

      if (Array.isArray(m.aliases) && m.aliases.length > 0) {
        const al = document.createElement('span');
        al.className = 'tag';
        al.textContent = `别名: ${m.aliases.join(', ')}`;
        meta.appendChild(al);
      }
      if (m.supports_images) {
        const t = document.createElement('span');
        t.className = 'tag cap';
        t.textContent = 'Vision';
        meta.appendChild(t);
      }
      if (m.supports_extended_thinking) {
        const t = document.createElement('span');
        t.className = 'tag cap';
        t.textContent = m.default_reasoning_effort ? `Thinking:${m.default_reasoning_effort}` : 'Thinking';
        meta.appendChild(t);
      } else if (m.default_reasoning_effort) {
        const t = document.createElement('span');
        t.className = 'tag cap';
        t.textContent = `思考:${m.default_reasoning_effort}`;
        meta.appendChild(t);
      }
      if (m.use_openai_response_api) {
        const t = document.createElement('span');
        t.className = 'tag cap';
        t.textContent = 'Responses';
        meta.appendChild(t);
      }
      if (m.supports_json_mode) {
        const t = document.createElement('span');
        t.className = 'tag cap';
        t.textContent = 'JSON';
        meta.appendChild(t);
      }

      const desc = document.createElement('p');
      desc.className = 'model-desc';
      desc.textContent = m.description || '';

      const actions = document.createElement('div');
      actions.className = 'model-actions';
      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn btn-secondary btn-sm';
      btnEdit.textContent = '编辑';
      btnEdit.addEventListener('click', () => openModelEditor(idx));

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'btn btn-danger btn-sm';
      btnDel.textContent = '删除';
      btnDel.addEventListener('click', () => deleteModel(idx));

      actions.append(btnEdit, btnDel);
      card.append(head, meta, desc, actions);
      list.appendChild(card);
    }
  }

  function renderRemoteModels() {
    const box = $('remote-models-list');
    const filterEl = $('remote-filter');
    if (state.remoteModels.length === 0) {
      box.classList.add('hidden');
      filterEl.classList.add('hidden');
      return;
    }
    box.classList.remove('hidden');
    filterEl.classList.remove('hidden');
    const q = (filterEl.value || '').trim().toLowerCase();
    const existingLower = new Set(state.models.map((m) => String(m.model_name || '').toLowerCase()));
    box.innerHTML = '';

    const filtered = state.remoteModels.filter((id) => !q || id.toLowerCase().includes(q));
    for (const id of filtered.slice(0, 150)) {
      const pill = document.createElement('div');
      const isAdded = existingLower.has(id.toLowerCase());
      pill.className = `remote-pill${isAdded ? ' added' : ''}`;
      const span = document.createElement('span');
      span.textContent = id;
      pill.appendChild(span);

      if (isAdded) {
        const ok = document.createElement('span');
        ok.textContent = '已添加';
        pill.appendChild(ok);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '+ 添加';
        btn.addEventListener('click', () => quickAddRemoteModel(id));
        pill.appendChild(btn);
      }
      box.appendChild(pill);
    }
  }

  function guessModelPreset(modelId) {
    const low = modelId.toLowerCase();
    const isVision = /(gpt-4o|gpt-5|gpt-6|claude|gemini|vision|vl|pixtral)/i.test(low);
    const isReasoner = /(^o[134]|reasoner|deepseek-r1|thinking)/i.test(low);
    const shortAlias = modelId.includes('/') ? modelId.split('/').pop() : '';
    const aliases = shortAlias && shortAlias !== modelId ? [shortAlias] : [];
    return {
      model_name: modelId,
      aliases,
      context_window: low.includes('gemini') ? 1000000 : (low.includes('claude') || low.includes('gpt-5') ? 200000 : 128000),
      max_output_tokens: 16384,
      supports_extended_thinking: false,
      supports_json_mode: /(gpt|gemini|deepseek|qwen)/i.test(low),
      supports_function_calling: /(gpt|claude|gemini|qwen|kimi)/i.test(low),
      supports_images: isVision,
      max_image_size_mb: isVision ? 5.0 : 0.0,
      ...(isReasoner ? { supports_temperature: false } : {}),
      description: `${modelId} (${state.currentCatalogKey})`,
      intelligence_score: /(opus|gpt-5|gpt-6|o3|pro|r1|reasoner)/i.test(low) ? 16 : 13,
    };
  }

  async function saveCatalogModels(nextModels, successMsg) {
    if (state.catalogSaving) {
      showToast('正在保存上一个模型修改，请稍候...', 'err');
      return false;
    }
    const targetCatalog = state.currentCatalogKey;
    const expectedRev = state.catalogRevision;
    state.catalogSaving = true;
    try {
      const res = await apiFetch('/api/models', {
        method: 'POST',
        body: JSON.stringify({
          catalog: targetCatalog,
          models: nextModels,
          expectedRevision: expectedRev,
        }),
      });
      state.configSync = res.configSync || { needsRestart: true };
      // Only mutate UI if user is still viewing the same catalog
      if (state.currentCatalogKey === targetCatalog) {
        state.models = res.models || nextModels;
        state.catalogRevision = res.revision || '';
        renderModelsList();
        renderRemoteModels();
        renderModelSuggestions();
      }
      renderHeaderBadges();
      showReloadBanner();
      showToast(successMsg);
      return true;
    } catch (err) {
      showToast(err.message, 'err');
      return false;
    } finally {
      state.catalogSaving = false;
    }
  }

  async function quickAddRemoteModel(modelId) {
    const next = [...state.models, guessModelPreset(modelId)];
    await saveCatalogModels(next, `已添加模型 ${modelId}`);
  }

  function openModelEditor(index = -1) {
    const card = $('model-editor-card');
    $('m-edit-index').value = String(index);
    if (index >= 0 && state.models[index]) {
      const m = state.models[index];
      $('editor-title').textContent = `编辑模型：${m.model_name}`;
      $('m-model_name').value = m.model_name || '';
      $('m-aliases').value = Array.isArray(m.aliases) ? m.aliases.join(', ') : '';
      $('m-context_window').value = m.context_window ?? 128000;
      $('m-max_output_tokens').value = m.max_output_tokens ?? 16384;
      $('m-intelligence_score').value = m.intelligence_score ?? 14;
      $('m-default_reasoning_effort').value = m.default_reasoning_effort || '';
      $('m-description').value = m.description || '';
      $('m-supports_images').checked = Boolean(m.supports_images);
      $('m-supports_json_mode').checked = Boolean(m.supports_json_mode);
      $('m-supports_function_calling').checked = Boolean(m.supports_function_calling);
      $('m-supports_extended_thinking').checked = Boolean(m.supports_extended_thinking);
      $('m-use_openai_response_api').checked = Boolean(m.use_openai_response_api);
      $('m-disable_temperature').checked = m.supports_temperature === false;
    } else {
      $('editor-title').textContent = '新增模型';
      $('m-model_name').value = '';
      $('m-aliases').value = '';
      $('m-context_window').value = 128000;
      $('m-max_output_tokens').value = 16384;
      $('m-intelligence_score').value = 14;
      $('m-default_reasoning_effort').value = '';
      $('m-description').value = '';
      $('m-supports_images').checked = true;
      $('m-supports_json_mode').checked = false;
      $('m-supports_function_calling').checked = true;
      $('m-supports_extended_thinking').checked = false;
      $('m-use_openai_response_api').checked = false;
      $('m-disable_temperature').checked = false;
    }
    card.classList.remove('hidden');
    $('m-model_name').focus();
  }

  function closeModelEditor() {
    $('model-editor-card').classList.add('hidden');
  }

  async function saveModelFromForm(ev) {
    ev.preventDefault();
    const idx = Number($('m-edit-index').value);
    const existing = idx >= 0 ? (state.models[idx] || {}) : {};
    const entry = {
      ...existing,
      model_name: $('m-model_name').value.trim(),
      aliases: $('m-aliases').value
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      context_window: Number($('m-context_window').value) || 128000,
      max_output_tokens: Number($('m-max_output_tokens').value) || 16384,
      intelligence_score: Number($('m-intelligence_score').value) || 14,
      description: $('m-description').value.trim(),
      supports_images: $('m-supports_images').checked,
      supports_json_mode: $('m-supports_json_mode').checked,
      supports_function_calling: $('m-supports_function_calling').checked,
      supports_extended_thinking: $('m-supports_extended_thinking').checked,
    };
    if ($('m-disable_temperature').checked) {
      entry.supports_temperature = false;
    } else {
      delete entry.supports_temperature;
    }
    const effortVal = $('m-default_reasoning_effort').value.trim();
    if (effortVal) {
      entry.default_reasoning_effort = effortVal;
    } else {
      delete entry.default_reasoning_effort;
    }
    if ($('m-use_openai_response_api').checked) {
      entry.use_openai_response_api = true;
    } else {
      delete entry.use_openai_response_api;
    }

    const next = [...state.models];
    if (idx >= 0) next[idx] = entry;
    else next.push(entry);

    const ok = await saveCatalogModels(next, '模型已保存');
    if (ok) closeModelEditor();
  }

  async function deleteModel(idx) {
    const target = state.models[idx];
    if (!target) return;
    const next = state.models.filter((_, i) => i !== idx);
    await saveCatalogModels(next, `已删除模型 ${target.model_name}`);
  }

  async function fetchModelsForProvider(provider, statusEl) {
    if (statusEl) {
      statusEl.textContent = '正在连接接口...';
      statusEl.className = 'inline-result';
    }
    const body = { provider };
    if (provider === 'custom') {
      body.baseUrl = $('env-CUSTOM_API_URL').value.trim();
      const k = $('env-CUSTOM_API_KEY').value.trim();
      if (k) body.apiKey = k;
    } else if (provider === 'openrouter') {
      const k = $('env-OPENROUTER_API_KEY').value.trim();
      if (k) body.apiKey = k;
    } else if (provider === 'openai') {
      const k = $('env-OPENAI_API_KEY').value.trim();
      if (k) body.apiKey = k;
    } else if (provider === 'xai') {
      const k = $('env-XAI_API_KEY').value.trim();
      if (k) body.apiKey = k;
    }

    try {
      const res = await fetch(apiUrl('/api/fetch-models'), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || !data.ok) {
        if (statusEl) {
          statusEl.textContent = `连接失败: ${data.error || `HTTP ${res.status}`}`;
          statusEl.className = 'inline-result err';
        }
        return data;
      }
      state.remoteModels = data.models || [];
      renderRemoteModels();
      if (statusEl) {
        statusEl.textContent = `连接成功 (${data.latencyMs}ms)，拉取到 ${state.remoteModels.length} 个模型`;
        statusEl.className = 'inline-result ok';
      }
      return data;
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = `请求异常: ${err.message}`;
        statusEl.className = 'inline-result err';
      }
      return { ok: false };
    }
  }

  function renderProbeResult(box, data) {
    box.classList.remove('hidden');
    box.innerHTML = '';

    const badges = document.createElement('div');
    badges.className = 'probe-badges';
    const addPill = (text, cls = '') => {
      const sp = document.createElement('span');
      sp.className = `probe-pill${cls ? ` ${cls}` : ''}`;
      sp.textContent = text;
      badges.appendChild(sp);
    };

    if (!data?.ok) {
      addPill(`探测失败${data?.status ? ` (HTTP ${data.status})` : ''}`, 'err');
      if (data?.totalMs != null) addPill(`耗时 ${formatLatency(data.totalMs)}`);
      box.appendChild(badges);
      const errDiv = document.createElement('div');
      errDiv.className = 'probe-notes';
      errDiv.style.color = 'var(--danger)';
      errDiv.textContent = data?.error || '未知探测错误';
      box.appendChild(errDiv);
      if (Array.isArray(data?.notes) && data.notes.length > 0) {
        const nDiv = document.createElement('div');
        nDiv.className = 'probe-notes';
        nDiv.textContent = data.notes.join('；');
        box.appendChild(nDiv);
      }
      return;
    }

    addPill(`连通正常 (TTFT ${formatLatency(data.ttftMs)} / 总 ${formatLatency(data.totalMs)})`, 'ok');
    addPill(data.sseSupported ? 'SSE 流式: 支持' : 'SSE 流式: 服务端返回非流式', data.sseSupported ? 'ok' : 'warn');
    addPill(data.includeUsageSupported ? 'include_usage: 支持' : 'include_usage: 未返回', data.includeUsageSupported ? 'ok' : 'warn');

    if (data.reasoningEffortAccepted === true) {
      addPill(`reasoning_effort=${data.effectiveEffort}: 支持`, 'ok');
    } else if (data.reasoningEffortAccepted === 'downgraded') {
      addPill(`reasoning_effort 降级至 ${data.effectiveEffort}`, 'warn');
    } else if (data.reasoningEffortAccepted === false) {
      addPill('reasoning_effort: 上游拒绝', 'warn');
    } else {
      addPill('reasoning_effort: 未测试');
    }

    if (data.usage) {
      addPill(
        data.reasoningTokensReported
          ? `reasoning_tokens: ${formatInt(data.usage.reasoningTokens)}`
          : 'reasoning_tokens: 0',
        data.reasoningTokensReported ? 'ok' : ''
      );
      if (data.cachedTokensReported) {
        addPill(`cached_tokens: ${formatInt(data.usage.cachedTokens)}`, 'ok');
      }
    }
    if (data.reasoningStreamDetected) {
      addPill('流式思考增量: 已检测到', 'ok');
    }

    box.appendChild(badges);

    const metaLines = [];
    if (data.responseModel) {
      metaLines.push(`响应模型: ${data.responseModel}`);
    }
    if (data.usage) {
      metaLines.push(`实测 Token: 入 ${formatInt(data.usage.inputTokens)} / 出 ${formatInt(data.usage.outputTokens)} / 总 ${formatInt(data.usage.totalTokens)}`);
    }
    if (Array.isArray(data.notes) && data.notes.length > 0) {
      metaLines.push(...data.notes);
    }
    if (metaLines.length > 0) {
      const notesEl = document.createElement('div');
      notesEl.className = 'probe-notes';
      notesEl.textContent = metaLines.join(' · ');
      box.appendChild(notesEl);
    }
  }

  async function probeCustomModel() {
    const model = ($('probe-model-name')?.value || '').trim();
    const reasoningEffort = $('probe-reasoning-effort')?.value ?? 'xhigh';
    const box = $('custom-probe-result');
    const btn = $('btn-probe-custom');
    if (!model) {
      showToast('请先输入要探测的模型 ID', 'err');
      $('probe-model-name')?.focus();
      return;
    }
    const body = {
      provider: 'custom',
      baseUrl: $('env-CUSTOM_API_URL').value.trim(),
      model,
      reasoningEffort,
    };
    const explicitKey = $('env-CUSTOM_API_KEY').value.trim();
    if (explicitKey) body.apiKey = explicitKey;

    if (btn) btn.disabled = true;
    box.classList.remove('hidden');
    box.textContent = `正在探测 ${model} (${reasoningEffort || '无 effort'})，预计 2–15 秒...`;
    try {
      const res = await fetch(apiUrl('/api/probe-model'), {
        method: 'POST',
        headers: buildHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      renderProbeResult(box, data);
    } catch (err) {
      renderProbeResult(box, { ok: false, error: `请求异常: ${err.message}` });
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function renderCliStatus() {
    const box = $('cli-status-badges');
    if (!box) return;
    box.innerHTML = '';
    if (!Array.isArray(state.cliStatus) || state.cliStatus.length === 0) {
      const sp = document.createElement('span');
      sp.className = 'hint';
      sp.textContent = '尚未检测到本地 CLI 状态，可点击右侧按钮重新检测。';
      box.appendChild(sp);
      return;
    }
    const kindLabel = (k) => (k === 'os_sandbox' ? 'OS 沙箱' : k === 'tool_permission' ? '工具权限' : '无沙箱验证');
    for (const cli of state.cliStatus) {
      const pill = document.createElement('span');
      pill.className = `cli-pill${cli.installed ? ' ok' : ''}`;
      pill.textContent = cli.installed
        ? `${cli.name}: 已就绪${cli.version ? ` (${cli.version})` : ''} · ${kindLabel(cli.enforcementKind)}`
        : `${cli.name}: 未安装`;
      if (cli.path) pill.title = cli.path;
      box.appendChild(pill);
    }
  }

  async function loadCliStatus(forceRefresh = false) {
    try {
      const res = await apiFetch(`/api/cli-status${forceRefresh ? '?refresh=true' : ''}`);
      state.cliStatus = Array.isArray(res.clis) ? res.clis : [];
      renderCliStatus();
      if (forceRefresh) showToast('已刷新本机 CLI 检测状态');
    } catch (err) {
      if (forceRefresh) showToast(`检测 CLI 失败: ${err.message}`, 'err');
    }
  }

  async function loadAll(catalogKey = state.currentCatalogKey) {
    try {
      const data = await apiFetch(`/api/state?catalog=${encodeURIComponent(catalogKey)}`);
      state.env = data.env || {};
      state.envPath = data.envPath || '';
      state.envRevision = data.envRevision || '';
      state.secretStatus = data.secretStatus || {};
      state.activeProviders = data.activeProviders || [];
      state.allTools = data.allTools || [];
      state.catalogs = data.catalogs || [];
      state.currentCatalogKey = data.currentCatalog?.catalog || 'custom';
      state.catalogRevision = data.currentCatalog?.revision || '';
      state.models = data.currentCatalog?.models || [];
      state.catalogFilePath = data.currentCatalog?.filePath || '';
      state.configSync = data.configSync || { needsRestart: false };

      if (state.configSync.needsRestart) showReloadBanner();
      renderCatalogSelect();
      renderEnvForm();
      renderModelsList();
      renderHeaderBadges();
    } catch (err) {
      showToast(`读取配置失败: ${err.message}`, 'err');
    }
  }

  function setupAutoRefresh() {
    if (state.autoRefreshTimer) clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = setInterval(() => {
      const cb = $('usage-auto-refresh');
      const tabActive = $('tab-usage')?.classList.contains('active');
      if (cb?.checked && tabActive && !document.hidden && !state.clearing && state.usageRecords.length <= state.usageLimit) {
        loadUsage({ silent: true, resetPage: true });
      }
    }, 5000);
  }

  function bindEvents() {
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.querySelectorAll('[data-toggle-secret]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const input = $(btn.dataset.toggleSecret);
        if (!input) return;
        const isPwd = input.type === 'password';
        input.type = isPwd ? 'text' : 'password';
        btn.textContent = isPwd ? '隐藏' : '显示';
      });
    });

    document.querySelectorAll('[data-clear-secret]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.clearSecret;
        if (!key) return;
        if (state.clearSecrets.has(key)) {
          state.clearSecrets.delete(key);
        } else {
          state.clearSecrets.add(key);
          const input = $(`env-${key}`);
          if (input) input.value = '';
        }
        renderSecretBadges();
      });
    });

    for (const key of SECRET_KEY_IDS) {
      const input = $(`env-${key}`);
      if (input) {
        input.addEventListener('input', () => {
          if (input.value.trim() && state.clearSecrets.has(key)) {
            state.clearSecrets.delete(key);
            renderSecretBadges();
          }
        });
      }
    }

    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.preset;
        if (p === 'ollama') {
          $('env-CUSTOM_API_URL').value = 'http://localhost:11434/v1';
          $('env-CUSTOM_API_KEY').value = '';
        } else if (p === 'lmstudio') {
          $('env-CUSTOM_API_URL').value = 'http://localhost:1234/v1';
        } else if (p === 'relay') {
          $('env-CUSTOM_API_URL').value = 'https://api.example.com/v1';
          $('env-CUSTOM_API_URL').focus();
        }
      });
    });

    $('btn-refresh').addEventListener('click', () => {
      loadAll(state.currentCatalogKey);
      loadPricing();
      loadUsage({ resetPage: true });
    });
    $('btn-dismiss-banner').addEventListener('click', () => $('reload-banner').classList.add('hidden'));
    $('btn-save-env').addEventListener('click', saveEnv);
    $('btn-save-general').addEventListener('click', saveEnv);

    // Usage range, trend metric, view mode
    document.querySelectorAll('[data-usage-range]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.usageRange = btn.dataset.usageRange || 'all';
        document.querySelectorAll('[data-usage-range]').forEach((b) => b.classList.toggle('active', b === btn));
        loadUsage({ resetPage: true });
      });
    });

    document.querySelectorAll('[data-trend-metric]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.trendMetric = btn.dataset.trendMetric || 'tokens';
        document.querySelectorAll('[data-trend-metric]').forEach((b) => b.classList.toggle('active', b === btn));
        if (state.usageData) {
          renderTrendChart(state.usageData.timeline, state.usageData.pricing?.currency || state.pricing.currency);
        }
      });
    });

    document.querySelectorAll('[data-usage-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.usageView = btn.dataset.usageView || 'flat';
        document.querySelectorAll('[data-usage-view]').forEach((b) => b.classList.toggle('active', b === btn));
        renderUsage();
      });
    });

    // Filters
    $('filter-usage-model').addEventListener('change', (e) => {
      state.usageFilterModelKey = e.target.value;
      loadUsage({ resetPage: true });
    });
    $('filter-usage-tool').addEventListener('change', (e) => {
      state.usageFilterTool = e.target.value;
      loadUsage({ resetPage: true });
    });
    $('filter-usage-status').addEventListener('change', (e) => {
      state.usageFilterStatus = e.target.value;
      loadUsage({ resetPage: true });
    });
    $('filter-usage-search').addEventListener('input', (e) => {
      state.usageSearch = e.target.value || '';
      clearTimeout(state.searchDebounceTimer);
      state.searchDebounceTimer = setTimeout(() => loadUsage({ resetPage: true }), 220);
    });
    $('btn-clear-model-filter').addEventListener('click', () => {
      state.usageFilterModelKey = '';
      $('filter-usage-model').value = '';
      loadUsage({ resetPage: true });
    });
    $('btn-clear-session-filter').addEventListener('click', () => {
      state.usageFilterSession = '';
      loadUsage({ resetPage: true });
    });

    $('btn-load-more').addEventListener('click', () => loadUsage({ resetPage: false, append: true }));
    $('btn-export-csv').addEventListener('click', () => exportAllFiltered('csv'));
    $('btn-export-json').addEventListener('click', () => exportAllFiltered('json'));

    // Pricing drawer
    $('btn-toggle-pricing').addEventListener('click', async () => {
      const card = $('pricing-card');
      const willOpen = card.classList.contains('hidden');
      if (willOpen) {
        await loadPricing();
        renderPricingDrawer();
        card.classList.remove('hidden');
      } else {
        card.classList.add('hidden');
      }
    });
    $('btn-close-pricing').addEventListener('click', () => $('pricing-card').classList.add('hidden'));
    $('btn-add-price-row').addEventListener('click', () => $('pricing-rows').appendChild(createPricingRowDom('', {})));
    $('btn-save-pricing').addEventListener('click', savePricing);

    // Clear history (explicit confirm: true + immediate local snapshot invalidation)
    $('btn-clear-usage').addEventListener('click', () => $('clear-confirm-bar').classList.toggle('hidden'));
    $('btn-clear-cancel').addEventListener('click', () => $('clear-confirm-bar').classList.add('hidden'));
    $('btn-clear-confirm').addEventListener('click', async () => {
      state.clearing = true;
      state.clearEpoch += 1;
      if (state.usageAbort) {
        try { state.usageAbort.abort(); } catch {}
      }
      $('btn-export-csv').disabled = true;
      $('btn-export-json').disabled = true;
      try {
        await apiFetch('/api/usage/clear', {
          method: 'POST',
          body: JSON.stringify({ confirm: true }),
        });
        $('clear-confirm-bar').classList.add('hidden');
        state.usageData = null;
        state.usageRecords = [];
        state.usageOffset = 0;
        state.usageFilterModelKey = '';
        state.usageFilterSession = '';
        state.usageFilterTool = '';
        state.usageFilterStatus = '';
        state.usageSearch = '';
        $('filter-usage-search').value = '';
        $('filter-usage-status').value = '';
        showToast('已清空所有 PAL 调用记录');
      } catch (err) {
        showToast(`清空失败: ${err.message}`, 'err');
      } finally {
        state.clearing = false;
        await loadUsage({ resetPage: true });
      }
    });

    $('btn-goto-providers').addEventListener('click', () => switchTab('providers'));
    $('btn-goto-models').addEventListener('click', () => switchTab('models'));

    // Providers & models events
    $('btn-test-custom').addEventListener('click', async () => {
      const data = await fetchModelsForProvider('custom', $('custom-test-result'));
      if (data.ok && data.models?.length > 0) {
        $('select-fetch-provider').value = 'custom';
        $('fetch-status').textContent = `已拉取 ${data.models.length} 个模型`;
        $('fetch-status').className = 'inline-result ok';
        switchTab('models');
      }
    });

    $('btn-probe-custom')?.addEventListener('click', probeCustomModel);
    $('btn-detect-clis')?.addEventListener('click', () => loadCliStatus(true));

    document.querySelectorAll('.btn-test-provider').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.dataset.provider;
        fetchModelsForProvider(p, $(`test-result-${p}`));
      });
    });

    $('select-catalog').addEventListener('change', async (e) => {
      const nextKey = e.target.value;
      const reqId = ++state.catalogReqSeq;
      try {
        const res = await apiFetch(`/api/models?catalog=${encodeURIComponent(nextKey)}`);
        if (reqId !== state.catalogReqSeq) return;
        state.currentCatalogKey = res.catalog;
        state.catalogRevision = res.revision || '';
        state.models = res.models || [];
        state.catalogFilePath = res.filePath || '';
        closeModelEditor();
        renderModelsList();
        renderRemoteModels();
        renderHeaderBadges();
        renderModelSuggestions();
      } catch (err) {
        showToast(err.message, 'err');
      }
    });

    $('btn-fetch-remote').addEventListener('click', () => {
      const p = $('select-fetch-provider').value;
      fetchModelsForProvider(p, $('fetch-status'));
    });

    $('remote-filter').addEventListener('input', renderRemoteModels);
    $('local-model-filter').addEventListener('input', renderModelsList);
    $('btn-new-model').addEventListener('click', () => openModelEditor(-1));
    $('btn-close-editor').addEventListener('click', closeModelEditor);
    $('btn-cancel-editor').addEventListener('click', closeModelEditor);
    $('model-form').addEventListener('submit', saveModelFromForm);
  }

  bindEvents();
  setupAutoRefresh();
  loadAll('custom');
  loadPricing();
  loadCliStatus(false);
  loadUsage({ resetPage: true });
})();
