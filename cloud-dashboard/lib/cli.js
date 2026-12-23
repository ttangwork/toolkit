// Runs cloud CLIs without ever going through a shell.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Finds a CLI on PATH. On Windows most of them are batch files, which Node can
 * only start through cmd.exe, where arguments could be reinterpreted. Those
 * batch files just call a Python interpreter, so call that directly instead.
 *
 * `tool.windows` lists the known layouts. `marker` is the file to look for in a
 * PATH folder; `python` (relative to that folder) runs `args`, or without it
 * the marker is a real program. `{dir}` in args becomes that folder.
 */
export function findTool(tool, env = process.env, platform = process.platform, exists = existsSync) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);
  if (!win) {
    const dir = dirs.find((d) => exists(p.join(d, tool.command)));
    return dir ? { file: p.join(dir, tool.command), prefix: [] } : null;
  }
  // Default install folders, in case PATH predates the install.
  for (const root of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (root) for (const sub of tool.windowsDirs ?? []) dirs.push(p.join(root, sub));
  }
  for (const dir of dirs) {
    for (const { marker, python, args = [] } of tool.windows) {
      if (!exists(p.join(dir, marker))) continue;
      const file = p.join(dir, python ?? marker);
      if (exists(file)) return { file, prefix: args.map((a) => (a.startsWith('{dir}') ? p.join(dir, a.slice(5)) : a)) };
    }
  }
  return null;
}

/** Limits how many CLI processes run at once; each one is a full Python process. */
export function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      if (job.signal?.aborted) {
        job.reject(new CliError('aborted', 'Request cancelled'));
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

export function classifyError(tool, err, stderr = '') {
  if (err.name === 'AbortError') return new CliError('aborted', 'Request cancelled');
  if (err.code === 'ENOENT') return new CliError('missing', `${tool.name} could not be started.`);
  if (err.killed) return new CliError('timeout', `${tool.name} took too long to respond.`);
  const text = stderr
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith('WARNING:'))
    .join('\n')
    .replace(/^ERROR:\s*/, '')
    .slice(0, 1500);
  return new CliError(tool.loginError.test(text) ? 'login' : 'failed', text || err.message);
}

/** Returns run(tool, args, { signal, text }), giving parsed JSON, or a string with `text`. */
export function createRunner({ concurrency = 4, timeout = 180_000 } = {}) {
  const limit = createLimiter(concurrency);
  return (tool, args, { signal, text = false } = {}) =>
    limit(
      () =>
        new Promise((resolve, reject) => {
          const found = findTool(tool);
          if (!found) {
            reject(new CliError('missing', `${tool.name} was not found on this machine.`));
            return;
          }
          execFile(
            found.file,
            [...found.prefix, ...args, ...(text ? [] : tool.jsonArgs)],
            { signal, timeout, windowsHide: true, maxBuffer: 128 * 1024 * 1024, env: { ...process.env, ...tool.env } },
            (err, stdout, stderr) => {
              if (err) return reject(classifyError(tool, err, stderr));
              if (text) return resolve(stdout.trim());
              try {
                resolve(stdout.trim() ? JSON.parse(stdout) : null);
              } catch {
                reject(new CliError('bad_output', `${tool.name} returned output that is not JSON.`));
              }
            },
          );
        }),
      signal,
    );
}

/** GETs, or POSTs `body` as JSON if there is one. */
export async function fetchJson(url, { token, signal, body: payload }) {
  const signals = [AbortSignal.timeout(60_000), ...(signal ? [signal] : [])];
  let res;
  let body;
  try {
    res = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(payload && { 'Content-Type': 'application/json' }) },
      body: payload && JSON.stringify(payload),
      signal: AbortSignal.any(signals),
    });
    body = await res.json();
  } catch (err) {
    if (signal?.aborted) throw new CliError('aborted', 'Request cancelled');
    throw new CliError(err.name === 'TimeoutError' ? 'timeout' : 'failed', `Request to ${new URL(url).host} failed: ${err.message}`);
  }
  if (!res.ok) throw new CliError(res.status === 401 ? 'login' : 'failed', body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}
