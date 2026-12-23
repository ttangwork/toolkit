import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { CliError, createRunner, fetchJson } from './lib/cli.js';
import { demoIo } from './lib/demo/index.js';
import { RANGES } from './lib/metrics.js';
import { PROVIDERS } from './lib/providers/index.js';

const STATIC = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};
const STATUS = { bad_request: 400, not_found: 404, login: 401, missing: 503, timeout: 504 };
const MAX_BODY = 2 * 1024 * 1024;

const bad = (message) => new CliError('bad_request', message);
const show = (tool, args) =>
  [tool.command, ...args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`))].join(' ');

function lookup(map, key, what) {
  if (typeof key !== 'string' || !Object.hasOwn(map, key)) throw new CliError('not_found', `Unknown ${what}`);
  return map[key];
}

function readScope(provider, input) {
  return Object.fromEntries(provider.scope.map((field) => {
    const value = String(input?.[field.key] ?? '').trim();
    if (field.required && !value) throw bad(`${field.label} is required.`);
    if (value && !field.pattern.test(value)) throw bad(field.error);
    return [field.key, value];
  }));
}

async function readBody(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw bad('Expected JSON.');
  let body = '';
  for await (const part of req.setEncoding('utf8')) {
    body += part;
    if (body.length > MAX_BODY) throw bad('Request is too large.');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw bad('Invalid JSON.');
  }
}

/** What a provider gets to work with: its CLI, tied to this request, with a log of what ran. */
function createContext(io, provider, signal) {
  const commands = [];
  const warnings = [];
  return {
    commands,
    warnings,
    warn: (message) => warnings.push(message),
    run(args, options) {
      commands.push(show(provider.tool, args));
      return io.run(provider.tool, args, { ...options, signal });
    },
    fetchJson(url, token, body) {
      commands.push(`${body ? 'POST' : 'GET'} ${decodeURIComponent(url)}`);
      return io.fetchJson(url, { token, signal, body });
    },
  };
}

function describe() {
  return Object.values(PROVIDERS).map((p) => ({
    key: p.key, label: p.label, help: p.help, batch: p.batch,
    scope: p.scope.map(({ key, label, placeholder, required }) => ({ key, label, placeholder, required: !!required })),
    options: Object.entries(p.resources).map(([key, r]) => ({ key, label: r.label })),
  }));
}

async function api(req, url, io, demo, signal) {
  const [, , route, providerKey, optionKey] = url.pathname.split('/');
  if ((req.method === 'POST') !== (route === 'metrics')) throw bad('Wrong method.');
  if (route === 'providers') {
    return { demo, providers: describe(), ranges: Object.entries(RANGES).map(([key, r]) => ({ key, label: r.label })) };
  }
  if (!['suggest', 'resources', 'metrics'].includes(route)) throw new CliError('not_found', 'Not found');

  const provider = lookup(PROVIDERS, providerKey, 'cloud');
  const ctx = createContext(io, provider, signal);
  if (route === 'suggest') return provider.suggest(ctx);

  const resource = lookup(provider.resources, optionKey, 'option');
  if (route === 'resources') {
    const scope = readScope(provider, Object.fromEntries(url.searchParams));
    // The note is a nicety, so its failure must not hide the results.
    const [rows, note] = await Promise.all([resource.list(ctx, scope), provider.note?.(ctx, scope).catch(() => null)]);
    return {
      columns: resource.columns,
      metrics: resource.metrics.map(({ key, label, unit, stat }) => ({ key, label, unit, stat: stat ?? 'avg' })),
      summary: resource.summary(rows).map(([label, value]) => ({ label, value })),
      rows, note: note ?? null, warnings: ctx.warnings, commands: ctx.commands,
    };
  }

  const body = await readBody(req);
  const scope = readScope(provider, body?.scope);
  const range = lookup(RANGES, body.range, 'time range');
  if (!resource.metrics.length) throw bad('This option has no metrics.');
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > provider.batch) throw bad('Invalid rows.');
  const rows = body.rows.map((r) => ({
    id: String(r?.id ?? ''), capacity: Number(r?.capacity) || null, location: typeof r?.location === 'string' ? r.location : null,
  }));
  if (!rows.every((r) => provider.validRow(resource, r))) throw bad('Invalid resource ID.');
  return { metrics: await provider.metrics(ctx, resource, scope, range, rows), commands: ctx.commands };
}

export function createServer({ run, fetchJson, demo = false }) {
  const io = { run, fetchJson };
  return http.createServer(async (req, res) => {
    const send = (status, type, body) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': `${type}; charset=utf-8`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
      });
      res.end(body);
    };
    const json = (status, body) => send(status, 'application/json', JSON.stringify(body));

    // This server acts with your cloud logins, so only answer this machine's own
    // page: the Host check stops DNS rebinding, Sec-Fetch-Site other websites.
    const { port } = req.socket.address();
    const site = req.headers['sec-fetch-site'];
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return json(403, { message: 'Forbidden' });
    if (req.url.startsWith('/api/') && site && site !== 'same-origin' && site !== 'none') return json(403, { message: 'Forbidden' });
    if (!['GET', 'POST'].includes(req.method)) return json(405, { message: 'Method not allowed' });

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return json(200, await api(req, url, io, demo, abort.signal));
      const file = Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
      if (!file) return json(404, { message: 'Not found' });
      send(200, file[1], await readFile(new URL(`public/${file[0]}`, import.meta.url)));
    } catch (err) {
      if (err.code === 'aborted') return;
      if (!(err instanceof CliError)) console.error(err);
      json(STATUS[err.code] ?? 502, { code: err.code ?? 'error', message: err.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT) || 4280;
  // AZ_CONCURRENCY is the name from when this was Azure only.
  const concurrency = Number(process.env.CLI_CONCURRENCY ?? process.env.AZ_CONCURRENCY) || 4;
  createServer(demo ? { ...demoIo, demo } : { run: createRunner({ concurrency }), fetchJson })
    .on('error', (err) => {
      console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use. Set PORT to another one.` : err);
      process.exit(1);
    })
    .listen(port, '127.0.0.1', () => console.log(`Cloud dashboard${demo ? ' (demo data)' : ''}: http://localhost:${port}`));
}
