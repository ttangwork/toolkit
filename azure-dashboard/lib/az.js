// Runs the Azure CLI without ever going through a shell.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export class AzError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * On Windows `az` is a batch file, which Node can only start through cmd.exe,
 * where arguments could be reinterpreted. The batch file just calls a Python
 * interpreter, so call that directly instead.
 */
export function findAz(env = process.env, platform = process.platform, exists = existsSync) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);
  if (win) {
    // Default installer location, in case PATH predates the install.
    for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
      if (root) dirs.push(p.join(root, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin'));
    }
  }
  for (const dir of dirs) {
    if (!win) {
      if (exists(p.join(dir, 'az'))) return { file: p.join(dir, 'az'), prefix: [] };
      continue;
    }
    if (!exists(p.join(dir, 'az.cmd')) && !exists(p.join(dir, 'az.bat'))) continue;
    // MSI layout: <root>/wbin/az.cmd + <root>/python.exe. pip layout: Scripts/{az.bat,python.exe}.
    for (const python of [p.join(dir, '..', 'python.exe'), p.join(dir, 'python.exe')]) {
      if (exists(python)) return { file: python, prefix: ['-X', 'utf8', '-IBm', 'azure.cli'] };
    }
  }
  return null;
}

/** Limits how many az processes run at once; each one is a full Python process. */
export function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      if (job.signal?.aborted) {
        job.reject(new AzError('aborted', 'Request cancelled'));
        continue;
      }
      active++;
      job.fn().then(job.resolve, job.reject).finally(() => {
        active--;
        next();
      });
    }
  };
  return (fn, signal) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, signal, resolve, reject });
      next();
    });
}

export function classifyError(err, stderr = '') {
  if (err.name === 'AbortError') return new AzError('aborted', 'Request cancelled');
  if (err.code === 'ENOENT') return new AzError('az_missing', 'Azure CLI could not be started.');
  if (err.killed) return new AzError('timeout', 'The Azure CLI took too long to respond.');
  const text = stderr
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith('WARNING:'))
    .join('\n')
    .replace(/^ERROR:\s*/, '')
    .slice(0, 1500);
  if (/az login|AADSTS\d+/i.test(text)) return new AzError('login', text);
  return new AzError('az_failed', text || err.message);
}

export function createAzRunner({ concurrency = 4, timeout = 180_000 } = {}) {
  const limit = createLimiter(concurrency);
  return (args, signal) =>
    limit(
      () =>
        new Promise((resolve, reject) => {
          const az = findAz();
          if (!az) {
            reject(new AzError('az_missing', 'Azure CLI was not found on this machine.'));
            return;
          }
          execFile(
            az.file,
            [...az.prefix, ...args, '--only-show-errors', '--output', 'json'],
            {
              signal,
              timeout,
              windowsHide: true,
              maxBuffer: 128 * 1024 * 1024,
            },
            (err, stdout, stderr) => {
              if (err) return reject(classifyError(err, stderr));
              try {
                resolve(stdout.trim() ? JSON.parse(stdout) : null);
              } catch {
                reject(new AzError('bad_output', 'The Azure CLI returned output that is not JSON.'));
              }
            },
          );
        }),
      signal,
    );
}

/** Follows ARM paging, which `az rest` does not do itself. */
export async function restList(run, url) {
  const items = [];
  for (let next = url; next; ) {
    const page = await run(['rest', '--method', 'get', '--url', next]);
    items.push(...(page?.value ?? []));
    next = page?.nextLink;
  }
  return items;
}
