#!/usr/bin/env node
/**
 * Cross-platform launcher for the PAL MCP Python server.
 * Resolves the plugin-local virtualenv (`server/.venv`) on Windows, macOS, and Linux
 * without hardcoding user-specific paths in `mcp_config.json`.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..');
const serverDir = join(pluginRoot, 'server');
const serverEntry = join(serverDir, 'server.py');

const isWin = process.platform === 'win32';
const venvPython = isWin
  ? join(serverDir, '.venv', 'Scripts', 'python.exe')
  : join(serverDir, '.venv', 'bin', 'python');

const pythonExe = existsSync(venvPython)
  ? venvPython
  : (process.env.PAL_PYTHON_EXE || (isWin ? 'python' : 'python3'));

if (!existsSync(venvPython)) {
  process.stderr.write(
    `[pal-mcp] Local virtualenv not found at ${venvPython}. Falling back to "${pythonExe}".\n` +
    `[pal-mcp] Run scripts/setup.ps1 (Windows) or scripts/setup.sh (macOS/Linux) to create the isolated environment.\n`
  );
}

const child = spawn(pythonExe, [serverEntry, ...process.argv.slice(2)], {
  cwd: serverDir,
  stdio: 'inherit',
  env: process.env,
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig);
  });
}

child.on('error', (err) => {
  process.stderr.write(`[pal-mcp] Failed to start Python server (${pythonExe}): ${err.message}\n`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
