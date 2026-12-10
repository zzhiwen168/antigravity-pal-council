/**
 * Regression tests for PAL Council Sidecar security boundaries, `.env` & catalog
 * concurrency, one-click model probe API, usage analytics/export, and cross-process locking.
 *
 * Run with:
 *   node tests/test_sidecar_security_and_usage.mjs
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SIDECAR_MAIN = join(REPO_ROOT, 'sidecars', 'pal_settings', 'main.mjs');

function startMockUpstream(handler) {
  return new Promise((resolveStart, rejectStart) => {
    const srv = createServer(handler);
    srv.on('error', rejectStart);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolveStart({
        server: srv,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

function startSidecarStandalone(serverDir) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [SIDECAR_MAIN, '--standalone-port=0'], {
      env: {
        ...process.env,
        PAL_SERVER_DIR: serverDir,
        ANTIGRAVITY_LS_ADDRESS: 'test.invalid',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      child.kill();
      rejectStart(new Error(`Sidecar startup timed out. stderr=${stderrBuf}`));
    }, 10000);

    child.stderr.on('data', (d) => {
      stderrBuf += d.toString('utf8');
    });
    child.stdout.on('data', (d) => {
      stdoutBuf += d.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        const line = stdoutBuf.slice(0, nl).trim();
        try {
          const info = JSON.parse(line);
          resolveStart({
            child,
            port: info.port,
            baseUrl: `http://127.0.0.1:${info.port}`,
            token: info.sessionToken,
            stop: () =>
              new Promise((r) => {
                child.once('exit', () => r());
                child.kill();
              }),
          });
        } catch (err) {
          child.kill();
          rejectStart(new Error(`Bad startup line: ${line} (${err.message})`));
        }
      }
    });
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  return Buffer.concat(chunks).toString('utf8');
}

async function runTests() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pal-sidecar-test-'));
  const confDir = join(tempRoot, 'conf');
  const logsDir = join(tempRoot, 'logs');
  mkdirSync(confDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  const trustedSeenAuth = [];
  const untrustedSeenAuth = [];
  let rejectXhighOnce = false;

  const trustedUpstream = await startMockUpstream(async (req, res) => {
    trustedSeenAuth.push({ path: req.url, auth: req.headers.authorization || '' });
    if (req.url === '/v1/redirect/models' || req.url === '/v1/redirect/chat/completions') {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/evil' });
      res.end();
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-5.2' }, { id: 'qwen3:32b' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      if (rejectXhighOnce && body.reasoning_effort === 'xhigh') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "Unsupported reasoning_effort 'xhigh'" } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const c1 = {
        id: 'cmpl-1',
        model: body.model || 'gpt-5.2',
        choices: [{ delta: { reasoning_content: 'thinking...' }, finish_reason: null }],
      };
      const c2 = {
        id: 'cmpl-1',
        model: body.model || 'gpt-5.2',
        choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 24,
          total_tokens: 124,
          prompt_tokens_details: { cached_tokens: 60 },
          completion_tokens_details: { reasoning_tokens: 18 },
        },
      };
      res.write(`data: ${JSON.stringify(c1)}\n\n`);
      res.write(`data: ${JSON.stringify(c2)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const untrustedUpstream = await startMockUpstream(async (req, res) => {
    untrustedSeenAuth.push({ path: req.url, auth: req.headers.authorization || '' });
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'untrusted-model' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'untrusted-model', choices: [{ message: { content: 'OK' } }] }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  const SECRET_KEY = 'sk-secret-unit-test-9876543210';
  writeFileSync(
    join(tempRoot, '.env'),
    [
      'PAL_MCP_FORCE_ENV_OVERRIDE=true',
      `CUSTOM_API_URL=${trustedUpstream.baseUrl}`,
      `CUSTOM_API_KEY=${SECRET_KEY}`,
      'DEFAULT_REASONING_EFFORT=xhigh',
      'REASONING_EFFORT_POLICY=floor',
      'PAL_OPENAI_INTERNAL_STREAMING=true',
      '',
    ].join('\n'),
    'utf8'
  );

  writeFileSync(
    join(confDir, 'custom_models.json'),
    JSON.stringify(
      {
        _README: { note: 'unit test catalog' },
        _custom_top_level: 'preserve-me',
        models: [
          {
            model_name: 'gpt-5.2',
            aliases: ['gpt5'],
            context_window: 200000,
            max_output_tokens: 32768,
            supports_extended_thinking: true,
            default_reasoning_effort: 'xhigh',
            description: 'Demo model',
            intelligence_score: 16,
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const sidecar = await startSidecarStandalone(tempRoot);

  const authedHeaders = (extra = {}) => ({
    'X-PAL-Session': sidecar.token,
    ...extra,
  });

  try {
    // 1. Standalone auth, origin, content-type, JSON & confirm guards
    const r401 = await fetch(`${sidecar.baseUrl}/api/state`);
    assert.equal(r401.status, 401, 'Missing session token must return 401');

    const r403Origin = await fetch(`${sidecar.baseUrl}/api/state`, {
      headers: authedHeaders({ Origin: 'https://evil.example' }),
    });
    assert.equal(r403Origin.status, 403, 'Non-loopback Origin must return 403');

    const r415 = await fetch(`${sidecar.baseUrl}/api/env`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'text/plain' }),
      body: '{}',
    });
    assert.equal(r415.status, 415, 'Non-JSON Content-Type must return 415');

    const r400Json = await fetch(`${sidecar.baseUrl}/api/env`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: 'not-json',
    });
    assert.equal(r400Json.status, 400, 'Malformed JSON must return 400');

    const r400Clear = await fetch(`${sidecar.baseUrl}/api/usage/clear`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({}),
    });
    assert.equal(r400Clear.status, 400, 'Clear without confirm:true must return 400');

    // 2. Zero plaintext secret echo + patch semantics + 409 optimistic lock
    const rState = await fetch(`${sidecar.baseUrl}/api/state`, { headers: authedHeaders() });
    assert.equal(rState.status, 200);
    const stateText = await rState.text();
    assert.ok(!stateText.includes(SECRET_KEY), 'GET /api/state MUST NEVER echo raw API keys');
    const stateJson = JSON.parse(stateText);
    assert.equal(stateJson.secretStatus.CUSTOM_API_KEY.configured, true);
    assert.equal(stateJson.env.PAL_CONSENSUS_CONCURRENCY, '2');
    assert.equal(stateJson.env.PAL_FALLBACK_MODEL, '');

    // Save fallback, concurrency & CLI routing while omitting secret -> secret must remain intact on disk
    const rEnvSave = await fetch(`${sidecar.baseUrl}/api/env`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        env: {
          PAL_FALLBACK_MODEL: 'qwen3:32b',
          PAL_CONSENSUS_CONCURRENCY: '3',
          PAL_REVIEW_ROUTING_MODE: 'cli_preferred',
          PAL_PREFERRED_CLI: 'codex',
          PAL_CLI_DEFAULT_SANDBOX: 'workspace-write',
          PAL_CLI_ALLOW_WRITE: 'true',
        },
        expectedRevision: stateJson.envRevision,
      }),
    });
    assert.equal(rEnvSave.status, 200);
    const envSavedText = await rEnvSave.text();
    assert.ok(!envSavedText.includes(SECRET_KEY), 'POST /api/env MUST NEVER echo raw API keys');
    const envSaved = JSON.parse(envSavedText);
    assert.equal(envSaved.env.PAL_FALLBACK_MODEL, 'qwen3:32b');
    assert.equal(envSaved.env.PAL_CONSENSUS_CONCURRENCY, '3');
    assert.equal(envSaved.env.PAL_REVIEW_ROUTING_MODE, 'cli_preferred');
    assert.equal(envSaved.env.PAL_PREFERRED_CLI, 'codex');
    assert.equal(envSaved.env.PAL_CLI_DEFAULT_SANDBOX, 'workspace-write');
    assert.equal(envSaved.env.PAL_CLI_ALLOW_WRITE, 'true');
    assert.ok(readFileSync(join(tempRoot, '.env'), 'utf8').includes(SECRET_KEY), 'Untouched secret must be preserved');

    // Local CLI detection endpoint returns structured metadata without errors
    const rCliStatus = await fetch(`${sidecar.baseUrl}/api/cli-status`, { headers: authedHeaders() });
    assert.equal(rCliStatus.status, 200);
    const cliStatus = await rCliStatus.json();
    assert.equal(cliStatus.ok, true);
    assert.ok(Array.isArray(cliStatus.clis) && cliStatus.clis.length === 3);
    assert.deepEqual(
      cliStatus.clis.map((c) => c.id),
      ['codex', 'claude', 'gemini']
    );
    assert.equal(cliStatus.clis[0].enforcementKind, 'os_sandbox');

    // Stale expectedRevision -> 409 Conflict
    const rEnv409 = await fetch(`${sidecar.baseUrl}/api/env`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ env: { LOG_LEVEL: 'DEBUG' }, expectedRevision: stateJson.envRevision }),
    });
    assert.equal(rEnv409.status, 409, 'Stale .env revision must return 409');

    // 3. /api/fetch-models & /api/probe-model credential binding & anti-SSRF / no-redirect
    const rFetchTrusted = await fetch(`${sidecar.baseUrl}/api/fetch-models`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: `${trustedUpstream.baseUrl}/` }),
    });
    assert.equal(rFetchTrusted.status, 200);
    const fetchTrusted = await rFetchTrusted.json();
    assert.equal(fetchTrusted.ok, true);
    assert.deepEqual(fetchTrusted.models, ['gpt-5.2', 'qwen3:32b']);
    assert.equal(trustedSeenAuth.at(-1).auth, `Bearer ${SECRET_KEY}`);

    // Non-matching baseUrl MUST NOT receive saved CUSTOM_API_KEY
    const rFetchUntrusted = await fetch(`${sidecar.baseUrl}/api/fetch-models`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: untrustedUpstream.baseUrl }),
    });
    assert.equal(rFetchUntrusted.status, 200);
    assert.equal(untrustedSeenAuth.at(-1).auth, '', 'Saved CUSTOM_API_KEY MUST NOT be sent to untrusted URL on /api/fetch-models');

    // Probe trusted endpoint -> SSE + usage + reasoning_effort + reasoning_tokens + cached_tokens
    const rProbeTrusted = await fetch(`${sidecar.baseUrl}/api/probe-model`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: trustedUpstream.baseUrl, model: 'gpt-5.2', reasoningEffort: 'xhigh' }),
    });
    assert.equal(rProbeTrusted.status, 200);
    const probeTrusted = await rProbeTrusted.json();
    assert.equal(probeTrusted.ok, true);
    assert.equal(probeTrusted.sseSupported, true);
    assert.equal(probeTrusted.includeUsageSupported, true);
    assert.equal(probeTrusted.reasoningEffortAccepted, true);
    assert.equal(probeTrusted.reasoningTokensReported, true);
    assert.equal(probeTrusted.cachedTokensReported, true);
    assert.equal(probeTrusted.reasoningStreamDetected, true);
    assert.equal(trustedSeenAuth.at(-1).auth, `Bearer ${SECRET_KEY}`);

    // Probe 400 xhigh downgrade -> auto-downgrades to high
    rejectXhighOnce = true;
    const rProbeDowngrade = await fetch(`${sidecar.baseUrl}/api/probe-model`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: trustedUpstream.baseUrl, model: 'gpt-5.2', reasoningEffort: 'xhigh' }),
    });
    rejectXhighOnce = false;
    assert.equal(rProbeDowngrade.status, 200);
    const probeDown = await rProbeDowngrade.json();
    assert.equal(probeDown.ok, true);
    assert.equal(probeDown.reasoningEffortAccepted, 'downgraded');
    assert.equal(probeDown.effectiveEffort, 'high');

    // Probe untrusted endpoint MUST NOT receive saved CUSTOM_API_KEY
    const rProbeUntrusted = await fetch(`${sidecar.baseUrl}/api/probe-model`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: untrustedUpstream.baseUrl, model: 'untrusted-model', reasoningEffort: 'high' }),
    });
    assert.equal(rProbeUntrusted.status, 200);
    assert.equal(untrustedSeenAuth.at(-1).auth, '', 'Saved CUSTOM_API_KEY MUST NOT be sent to untrusted URL on /api/probe-model');

    // Cloud metadata & embedded creds & redirects must be blocked
    const rSsrf = await fetch(`${sidecar.baseUrl}/api/probe-model`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: 'http://169.254.169.254/v1', model: 'gpt-5.2' }),
    });
    assert.equal(rSsrf.status, 400, 'Cloud metadata IP must be blocked with 400');

    const rCredsUrl = await fetch(`${sidecar.baseUrl}/api/probe-model`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: 'http://user:pass@127.0.0.1:9999/v1', model: 'gpt-5.2' }),
    });
    assert.equal(rCredsUrl.status, 400, 'Embedded URL credentials must be blocked with 400');

    const rRedir = await fetch(`${sidecar.baseUrl}/api/probe-model`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ provider: 'custom', baseUrl: `${trustedUpstream.baseUrl}/redirect`, model: 'gpt-5.2' }),
    });
    assert.equal(rRedir.status, 502);
    const redirJson = await rRedir.json();
    assert.equal(redirJson.ok, false);

    // 4. Model catalog 409 + colon ID + preserving top-level keys
    const rCat = await fetch(`${sidecar.baseUrl}/api/models?catalog=custom`, { headers: authedHeaders() });
    const cat = await rCat.json();
    const nextModels = [
      ...cat.models,
      { model_name: 'qwen3:32b', aliases: ['qwen'], context_window: 131072, max_output_tokens: 16384, description: 'Local Qwen' },
    ];
    const rCatSave = await fetch(`${sidecar.baseUrl}/api/models`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ catalog: 'custom', models: nextModels, expectedRevision: cat.revision }),
    });
    assert.equal(rCatSave.status, 200);
    const savedDiskCat = JSON.parse(readFileSync(join(confDir, 'custom_models.json'), 'utf8'));
    assert.equal(savedDiskCat._custom_top_level, 'preserve-me', 'Unknown top-level catalog keys must be preserved');
    assert.equal(savedDiskCat.models[1].model_name, 'qwen3:32b');

    const rCat409 = await fetch(`${sidecar.baseUrl}/api/models`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ catalog: 'custom', models: nextModels, expectedRevision: cat.revision }),
    });
    assert.equal(rCat409.status, 409, 'Stale model catalog revision must return 409');

    // 5. Usage analytics: 550 records + link event + TTFT/cache/thinking/fallback + pricing + full export
    const now = Date.now();
    const lines = [];
    for (let i = 0; i < 550; i += 1) {
      const isErr = i === 10;
      const isFallback = i === 11;
      lines.push(
        JSON.stringify({
          record_type: 'call',
          id: `rec-${i}`,
          ts: new Date(now - i * 1000).toISOString(),
          ts_ms: now - i * 1000,
          call_group_id: `grp-${Math.floor(i / 2)}`,
          tool_name: i % 2 === 0 ? 'codereview' : 'consensus',
          continuation_id: i === 0 ? '' : `thread-${i % 5}`,
          workspace: 'demo-repo',
          prompt_preview: i === 0 ? '=CMD|calc' : '',
          provider: 'custom',
          provider_label: 'Custom API',
          model_requested: isFallback ? 'gpt-6-primary' : 'gpt-5.2',
          model_used: 'gpt-5.2',
          reasoning_effort: 'xhigh',
          input_tokens: isErr ? 0 : 1000,
          output_tokens: isErr ? 0 : 400,
          cached_tokens: isErr ? 0 : 500,
          reasoning_tokens: isErr ? 0 : 200,
          total_tokens: isErr ? 0 : 1400,
          usage_source: isErr ? 'unknown' : 'api',
          latency_ms: 2000,
          ttft_ms: isErr ? null : 300,
          reasoning_chars: isErr ? 0 : 600,
          retry_count: isErr ? 3 : 0,
          internal_stream: true,
          fallback_from: isFallback ? 'gpt-6-primary' : '',
          fallback_reason: isFallback ? 'RuntimeError (HTTP 503): temporarily unavailable' : '',
          status: isErr ? 'error' : 'ok',
          error: isErr ? 'RuntimeError (HTTP 503): temporarily unavailable' : '',
        })
      );
    }
    lines.push(
      JSON.stringify({
        record_type: 'link',
        record_ids: ['rec-0'],
        continuation_id: 'linked-thread-0',
        ts: new Date(now).toISOString(),
        ts_ms: now,
      })
    );
    writeFileSync(join(logsDir, 'usage_history.jsonl'), lines.join('\n') + '\n', 'utf8');

    // Configure pricing
    const rPrice = await fetch(`${sidecar.baseUrl}/api/pricing`, {
      method: 'POST',
      headers: authedHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        currency: 'USD',
        usdToCny: 7.2,
        models: { 'gpt-5.2': { inputPer1M: 2.0, outputPer1M: 8.0, cachedPer1M: 0.5 } },
      }),
    });
    assert.equal(rPrice.status, 200);

    const rUsage = await fetch(`${sidecar.baseUrl}/api/usage?range=all&offset=0&limit=100`, { headers: authedHeaders() });
    assert.equal(rUsage.status, 200);
    const usage = await rUsage.json();
    assert.equal(usage.totalRecordCount, 550);
    assert.equal(usage.records.length, 100);
    assert.equal(usage.pagination.hasMore, true);
    assert.equal(usage.records[0].continuationId, 'linked-thread-0', 'Append-only link event must bind rec-0');
    assert.equal(usage.summary.avgCacheHitPct, 50);
    assert.equal(usage.summary.avgReasoningTokens, 200);
    assert.equal(usage.summary.thinkingRatioPct, 50);
    assert.equal(usage.summary.avgTtftMs, 300);
    assert.equal(usage.summary.fallbackCalls, 1);
    assert.equal(usage.summary.retriedCalls, 1);
    assert.equal(usage.summary.errorBreakdown.length, 1);
    assert.ok(usage.summary.estimatedCost > 0);

    // Full filtered CSV export (> 500 pagination limit) + formula neutralization
    const rCsv = await fetch(`${sidecar.baseUrl}/api/usage/export?range=all&format=csv`, { headers: authedHeaders() });
    assert.equal(rCsv.status, 200);
    assert.equal(rCsv.headers.get('x-export-count'), '550');
    const csvText = await rCsv.text();
    const csvRows = csvText.trim().split('\r\n');
    assert.equal(csvRows.length, 551, 'CSV export must include header + all 550 rows');
    assert.ok(csvRows[0].includes('首字节TTFT(ms)'), 'CSV header must include TTFT column');
    assert.ok(csvRows[0].includes('缓存命中率%'), 'CSV header must include cache hit rate column');
    assert.ok(csvText.includes("'=CMD|calc"), 'CSV formula injection must be neutralized');

    // 6. Python <-> Node cross-process lock stress check (best-effort if python3/python is on PATH)
    const pyBin = process.env.PAL_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const pyCheck = spawnSync(pyBin, ['--version'], { stdio: 'pipe' });
    if (pyCheck.status === 0) {
      const pyScript = `
import os, sys
sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'server'))})
os.environ['PAL_USAGE_LOG_PATH'] = ${JSON.stringify(join(logsDir, 'lock_stress.jsonl'))}
from utils.usage_logger import append_usage_record
for i in range(40):
    append_usage_record({'record_type': 'call', 'id': f'py-{i}', 'ts_ms': 1700000000000 + i, 'model_used': 'gpt-5.2', 'status': 'ok'})
`;
      const { withFileLock } = await import(new URL('../sidecars/pal_settings/file-lock.mjs', import.meta.url));
      const stressPath = join(logsDir, 'lock_stress.jsonl');
      const pyProc = spawn(pyBin, ['-c', pyScript], { stdio: 'pipe' });
      const nodeWrites = (async () => {
        for (let j = 0; j < 20; j += 1) {
          await withFileLock(stressPath, async () => {
            const cur = readFileSyncSafe(stressPath);
            writeFileSync(
              stressPath,
              cur + JSON.stringify({ record_type: 'call', id: `node-${j}`, ts_ms: 1700000001000 + j, model_used: 'gpt-5.2', status: 'ok' }) + '\n',
              'utf8'
            );
          });
        }
      })();
      const [pyExit] = await Promise.all([
        new Promise((r) => pyProc.once('exit', (code) => r(code))),
        nodeWrites,
      ]);
      assert.equal(pyExit, 0, 'Python stress writer should exit 0');
      const stressLines = readFileSync(stressPath, 'utf8').trim().split('\n');
      assert.equal(stressLines.length, 60, 'All 40 Python + 20 Node locked writes must survive');
      for (const ln of stressLines) {
        JSON.parse(ln);
      }
    }

    console.log('ALL SIDECAR SECURITY & USAGE TESTS PASSED');
  } finally {
    await sidecar.stop();
    await trustedUpstream.close();
    await untrustedUpstream.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function readFileSyncSafe(p) {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

runTests().catch((err) => {
  console.error('SIDECAR TEST FAILED:', err);
  process.exit(1);
});
