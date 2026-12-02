import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

function isLockContentionError(err) {
  return Boolean(err && (err.code === 'EEXIST' || err.code === 'EACCES' || err.code === 'EPERM'));
}

/**
 * Synchronous cross-process atomic lockfile protocol shared with Python `usage_logger.py`.
 */
export function withFileLockSync(targetPath, fn, { timeoutMs = 3000, staleMs = 15000 } = {}) {
  const lockPath = `${targetPath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (!isLockContentionError(err)) throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          try {
            unlinkSync(lockPath);
            continue;
          } catch {}
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        const lockErr = new Error('文件正被其他进程占用，请稍后重试');
        lockErr.statusCode = 409;
        throw lockErr;
      }
      sleepSync(15 + Math.floor(Math.random() * 20));
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try { unlinkSync(lockPath); } catch {}
    }
  }
}

/**
 * Async cross-process atomic lockfile protocol shared with Python `usage_logger.py`.
 */
export async function withFileLock(targetPath, fn, { timeoutMs = 3000, staleMs = 15000 } = {}) {
  const lockPath = `${targetPath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    try {
      const handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
      } finally {
        await handle.close();
      }
      acquired = true;
      break;
    } catch (err) {
      if (!isLockContentionError(err)) throw err;
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          try {
            await unlink(lockPath);
            continue;
          } catch {}
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        const lockErr = new Error('文件正被其他进程占用，请稍后重试');
        lockErr.statusCode = 409;
        throw lockErr;
      }
      await sleepAsync(15 + Math.floor(Math.random() * 20));
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      try { await unlink(lockPath); } catch {}
    }
  }
}

/**
 * Strictly atomic file write: unique tmp file + bounded retry on Windows rename contention.
 * Never falls back to non-atomic in-place overwrite.
 */
export function atomicWriteFileStrict(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmpPath, text, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
        sleepSync(20 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  try { unlinkSync(tmpPath); } catch {}
  throw new Error(`原子写入文件失败 (${filePath}): ${lastErr?.message || lastErr}`);
}
