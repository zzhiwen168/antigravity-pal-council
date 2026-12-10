import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALL_TOOLS,
  MODEL_CATALOGS,
  detectLocalClis,
  fetchOpenAICompatibleModels,
  normalizeUrlForCompare,
  probeOpenAICompatibleModel,
  readEnvConfig,
  readEnvConfigPublic,
  readModelCatalog,
  readPricingConfig,
  resolveServerDir,
  saveEnvConfig,
  saveModelCatalog,
  savePricingConfig,
  summarizeActiveProviders,
} from './config-store.mjs';
import { clearUsageRecords, exportUsageRecords, getUsageAnalytics } from './usage-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolveServerDir(__dirname);
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };
const MAX_POST_BODY_BYTES = 1024 * 1024;
const SERVER_BOOT_MS = Date.now();
const STANDALONE_SESSION_TOKEN = randomBytes(24).toString('hex');

let lastConfigSavedAt = 0;

function readAsset(filename) {
  return readFileSync(join(__dirname, filename), 'utf8');
}

function renderHtml(sessionToken = '') {
  const html = readAsset('index.html');
  if (!sessionToken) return html;
  return html.replace(
    '</head>',
    `  <meta name="pal-session-token" content="${sessionToken}" />\n</head>`
  );
}

function jsonPayload(body, status = 200) {
  return { status, body };
}

function isLoopbackHost(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return false;
  return (
    h === 'localhost' ||
    h.startsWith('localhost:') ||
    h === '127.0.0.1' ||
    h.startsWith('127.0.0.1:') ||
    h === '[::1]' ||
    h.startsWith('[::1]:')
  );
}

function isAllowedLoopbackOrigin(originHeader, expectedPort) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (!isLocal) return false;
    if (expectedPort && u.port && Number(u.port) !== Number(expectedPort)) return false;
    return true;
  } catch {
    return false;
  }
}

function resolveProviderEndpointAndKey(provider, data, env) {
  const explicitKey = typeof data?.apiKey === 'string' ? data.apiKey.trim() : '';
  let baseUrl = '';
  let apiKey = '';

  if (provider === 'custom') {
    const reqUrl = typeof data?.baseUrl === 'string' ? data.baseUrl.trim() : '';
    baseUrl = reqUrl || String(env.CUSTOM_API_URL || '').trim();
    // SECURITY: Only reuse saved CUSTOM_API_KEY when destination matches saved CUSTOM_API_URL!
    const sameSavedEndpoint =
      Boolean(env.CUSTOM_API_URL) &&
      normalizeUrlForCompare(baseUrl) !== '' &&
      normalizeUrlForCompare(baseUrl) === normalizeUrlForCompare(env.CUSTOM_API_URL);
    if (explicitKey) {
      apiKey = explicitKey;
    } else if (sameSavedEndpoint) {
      apiKey = String(env.CUSTOM_API_KEY || '').trim();
    } else {
      apiKey = '';
    }
  } else if (provider === 'openrouter') {
    baseUrl = 'https://openrouter.ai/api/v1';
    apiKey = explicitKey || String(env.OPENROUTER_API_KEY || '').trim();
  } else if (provider === 'openai') {
    baseUrl = 'https://api.openai.com/v1';
    apiKey = explicitKey || String(env.OPENAI_API_KEY || '').trim();
  } else if (provider === 'xai') {
    baseUrl = 'https://api.x.ai/v1';
    apiKey = explicitKey || String(env.XAI_API_KEY || '').trim();
  } else {
    return { error: `不支持该提供商接口操作: ${provider}`, status: 400 };
  }

  if (!baseUrl) {
    return { error: '请先填写接口地址 (Base URL)', status: 400 };
  }
  return { baseUrl, apiKey };
}

async function dispatchApi(route, method, data) {
  try {
    if (route === '/api/state' && method === 'GET') {
      const pub = readEnvConfigPublic(SERVER_DIR);
      const catalogKey = typeof data?.catalog === 'string' && MODEL_CATALOGS[data.catalog] ? data.catalog : 'custom';
      const catalogData = readModelCatalog(SERVER_DIR, catalogKey);
      const customCount = catalogKey === 'custom'
        ? catalogData.models.length
        : readModelCatalog(SERVER_DIR, 'custom').models.length;
      return jsonPayload({
        ok: true,
        envPath: pub.envPath,
        envRevision: pub.revision,
        env: pub.env,
        secretStatus: pub.secretStatus,
        activeProviders: pub.activeProviders,
        allTools: ALL_TOOLS,
        catalogs: Object.entries(MODEL_CATALOGS).map(([key, v]) => ({ key, label: v.label, file: v.file })),
        currentCatalog: catalogData,
        customModelCount: customCount,
        configSync: {
          serverBootMs: SERVER_BOOT_MS,
          lastConfigSavedAt,
          needsRestart: lastConfigSavedAt > SERVER_BOOT_MS,
        },
      });
    }

    if (route === '/api/env' && method === 'POST') {
      const updates = data && typeof data === 'object' ? (data.env || data) : {};
      const clearSecrets = Array.isArray(data?.clearSecrets) ? data.clearSecrets : [];
      const expectedRevision = typeof data?.expectedRevision === 'string' ? data.expectedRevision : null;
      const saved = saveEnvConfig(SERVER_DIR, updates, clearSecrets, expectedRevision);
      lastConfigSavedAt = Date.now();
      return jsonPayload({
        ok: true,
        envPath: saved.envPath,
        envRevision: saved.revision,
        env: saved.env,
        secretStatus: saved.secretStatus,
        activeProviders: saved.activeProviders,
        reloadNotice: true,
        configSync: {
          serverBootMs: SERVER_BOOT_MS,
          lastConfigSavedAt,
          needsRestart: true,
        },
      });
    }

    if (route === '/api/models' && method === 'GET') {
      const catalogKey = typeof data?.catalog === 'string' && MODEL_CATALOGS[data.catalog] ? data.catalog : 'custom';
      return jsonPayload({ ok: true, ...readModelCatalog(SERVER_DIR, catalogKey) });
    }

    if (route === '/api/models' && method === 'POST') {
      const catalogKey = typeof data?.catalog === 'string' ? data.catalog : 'custom';
      const models = Array.isArray(data?.models) ? data.models : null;
      const expectedRevision = typeof data?.expectedRevision === 'string' ? data.expectedRevision : null;
      const saved = saveModelCatalog(SERVER_DIR, catalogKey, models, expectedRevision);
      lastConfigSavedAt = Date.now();
      return jsonPayload({
        ok: true,
        ...saved,
        reloadNotice: true,
        configSync: {
          serverBootMs: SERVER_BOOT_MS,
          lastConfigSavedAt,
          needsRestart: true,
        },
      });
    }

    if (route === '/api/fetch-models' && method === 'POST') {
      const provider = String(data?.provider || 'custom');
      const { env } = readEnvConfig(SERVER_DIR);
      const resolved = resolveProviderEndpointAndKey(provider, data, env);
      if (resolved.error) {
        return jsonPayload({ ok: false, error: resolved.error }, resolved.status || 400);
      }
      const result = await fetchOpenAICompatibleModels(resolved.baseUrl, resolved.apiKey);
      return jsonPayload(result, result.httpStatus || (result.ok ? 200 : 502));
    }

    if (route === '/api/probe-model' && method === 'POST') {
      const provider = String(data?.provider || 'custom');
      const { env } = readEnvConfig(SERVER_DIR);
      const resolved = resolveProviderEndpointAndKey(provider, data, env);
      if (resolved.error) {
        return jsonPayload({ ok: false, error: resolved.error }, resolved.status || 400);
      }
      const model = typeof data?.model === 'string' ? data.model.trim() : '';
      const effort = typeof data?.reasoningEffort === 'string' ? data.reasoningEffort.trim() : 'xhigh';
      const result = await probeOpenAICompatibleModel(resolved.baseUrl, resolved.apiKey, model, effort);
      return jsonPayload(result, result.httpStatus || (result.ok ? 200 : 502));
    }

    if (route === '/api/usage' && method === 'GET') {
      return jsonPayload(await getUsageAnalytics(SERVER_DIR, data || {}));
    }

    if (route === '/api/usage/export' && method === 'GET') {
      const fmt = String(data?.format || 'csv').toLowerCase() === 'json' ? 'json' : 'csv';
      const exported = await exportUsageRecords(SERVER_DIR, data || {}, fmt);
      return {
        status: 200,
        rawText: exported.body,
        contentType: exported.contentType,
        headers: {
          ...NO_STORE,
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'X-Export-Count': String(exported.count),
        },
      };
    }

    if (route === '/api/usage/clear' && method === 'POST') {
      if (!data || data.confirm !== true) {
        return jsonPayload({ ok: false, error: '清空调用记录必须传入显式确认字段 { "confirm": true }' }, 400);
      }
      return jsonPayload(await clearUsageRecords(SERVER_DIR));
    }

    if (route === '/api/pricing' && method === 'GET') {
      return jsonPayload({ ok: true, ...readPricingConfig(SERVER_DIR) });
    }

    if (route === '/api/pricing' && method === 'POST') {
      return jsonPayload({ ok: true, ...savePricingConfig(SERVER_DIR, data || {}) });
    }

    if (route === '/api/cli-status' && method === 'GET') {
      const force = String(data?.refresh || '').toLowerCase() === 'true' || data?.refresh === '1';
      return jsonPayload(await detectLocalClis(force));
    }

    return jsonPayload({ ok: false, error: `Unknown route: ${method} ${route}` }, 404);
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
    return jsonPayload({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
  }
}

async function startSidecar() {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();

  const htmlHandler = () =>
    new Response(renderHtml(''), {
      contentType: 'text/html; charset=utf-8',
      headers: NO_STORE,
    });

  app.page('/', htmlHandler);
  app.page('/full', htmlHandler);
  app.page('/styles.css', () =>
    new Response(readAsset('styles.css'), {
      contentType: 'text/css; charset=utf-8',
      headers: NO_STORE,
    })
  );
  app.page('/app.js', () =>
    new Response(readAsset('app.js'), {
      contentType: 'application/javascript; charset=utf-8',
      headers: NO_STORE,
    })
  );

  const registerApi = (path, method) => {
    app.api(
      path,
      async (data) => {
        const res = await dispatchApi(path, method, data || {});
        if (typeof res.rawText === 'string') {
          return new Response(res.rawText, {
            contentType: res.contentType || 'text/plain; charset=utf-8',
            status: res.status,
            headers: res.headers || NO_STORE,
          });
        }
        return new Response(JSON.stringify(res.body), {
          contentType: 'application/json; charset=utf-8',
          status: res.status,
          headers: NO_STORE,
        });
      },
      method
    );
  };

  registerApi('/api/state', 'GET');
  registerApi('/api/env', 'POST');
  registerApi('/api/models', 'GET');
  registerApi('/api/models', 'POST');
  registerApi('/api/fetch-models', 'POST');
  registerApi('/api/probe-model', 'POST');
  registerApi('/api/usage', 'GET');
  registerApi('/api/usage/export', 'GET');
  registerApi('/api/usage/clear', 'POST');
  registerApi('/api/pricing', 'GET');
  registerApi('/api/pricing', 'POST');
  registerApi('/api/cli-status', 'GET');

  process.once('SIGINT', () => process.exit(0));
  process.once('SIGTERM', () => process.exit(0));

  await app.run();
}

function readJsonBodyStrict(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      const err = new Error('Content-Type 必须为 application/json');
      err.statusCode = 415;
      reject(err);
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('aborted', () => {
      const err = new Error('请求连接已中断');
      err.statusCode = 400;
      fail(err);
    });
    req.on('error', (err) => fail(err));
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_POST_BODY_BYTES) {
        const err = new Error('请求体超过 1 MiB 大小限制');
        err.statusCode = 413;
        fail(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        const err = new Error('请求体不能为空 JSON');
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('请求体必须是 JSON 对象');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('无效的 JSON 请求体');
        err.statusCode = 400;
        reject(err);
      }
    });
  });
}

function startStandalone(port) {
  let boundPort = port;
  const server = createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
      res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && (pathname === '/' || pathname === '/full')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
      res.end(renderHtml(STANDALONE_SESSION_TOKEN));
      return;
    }
    if (method === 'GET' && pathname === '/styles.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE });
      res.end(readAsset('styles.css'));
      return;
    }
    if (method === 'GET' && pathname === '/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE });
      res.end(readAsset('app.js'));
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!isAllowedLoopbackOrigin(req.headers.origin, boundPort)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
        return;
      }
      const tokenHeader = String(req.headers['x-pal-session'] || url.searchParams.get('_token') || '').trim();
      if (tokenHeader !== STANDALONE_SESSION_TOKEN) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
        res.end(JSON.stringify({ ok: false, error: 'Missing or invalid session token' }));
        return;
      }

      let data = Object.fromEntries(url.searchParams.entries());
      if (method === 'POST') {
        try {
          data = await readJsonBodyStrict(req);
        } catch (err) {
          const status = Number.isInteger(err?.statusCode) ? err.statusCode : 400;
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
          res.end(JSON.stringify({ ok: false, error: err.message }));
          return;
        }
      }

      const out = await dispatchApi(pathname, method, data);
      if (typeof out.rawText === 'string') {
        res.writeHead(out.status, { 'Content-Type': out.contentType || 'text/plain; charset=utf-8', ...(out.headers || NO_STORE) });
        res.end(out.rawText);
        return;
      }
      res.writeHead(out.status, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
      res.end(JSON.stringify(out.body));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1', () => {
    const addr = server.address();
    boundPort = addr.port;
    console.log(
      JSON.stringify({
        listening: true,
        port: addr.port,
        serverDir: SERVER_DIR,
        sessionToken: STANDALONE_SESSION_TOKEN,
      })
    );
  });
}

const standaloneArg = process.argv.find((a) => a.startsWith('--standalone-port='));
if (standaloneArg) {
  const port = Number(standaloneArg.split('=')[1]);
  startStandalone(Number.isInteger(port) && port >= 0 ? port : 0);
} else {
  startSidecar().catch((err) => {
    console.error('[pal_settings] fatal:', err);
    process.exit(1);
  });
}
