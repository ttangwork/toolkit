import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { AzError, createAzRunner } from './lib/az.js';
import { demoAz } from './lib/demo.js';
import { RANGES, metricsArgs, summarizeMetrics } from './lib/metrics.js';
import { RESOURCES } from './lib/resources.js';

const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const GUID_RE = new RegExp(`^${GUID}$`, 'i');
const STATIC = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
};
const STATUS = { bad_request: 400, not_found: 404, login: 401, az_missing: 503, timeout: 504 };

const bad = (message) => new AzError('bad_request', message);
const show = (args) => ['az', ...args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a}"`))].join(' ');

function getResource(key) {
  if (!Object.hasOwn(RESOURCES, key)) throw new AzError('not_found', `Unknown option: ${key}`);
  return RESOURCES[key];
}

/** A resource ID must be exactly of the type being asked about. */
export function isResourceId(id, armType) {
  const [provider, ...types] = armType.split('/');
  const tail = types.map((t) => `/${t}/[^/?#]+`).join('');
  return new RegExp(`^/subscriptions/${GUID}/resourceGroups/[^/?#]+/providers/${provider.replaceAll('.', '\\.')}${tail}$`, 'i').test(id);
}

async function api(url, az, demo, signal) {
  const [, , route, key] = url.pathname.split('/');
  const q = url.searchParams;

  if (route === 'options') {
    return {
      demo,
      options: Object.entries(RESOURCES).map(([k, r]) => ({ key: k, label: r.label })),
      ranges: Object.entries(RANGES).map(([k, r]) => ({ key: k, label: r.label })),
    };
  }
  if (route === 'subscriptions') {
    return ((await az(['account', 'list'], signal)) ?? []).map(({ id, name }) => ({ id, name }));
  }
  if (route === 'resources') {
    const resource = getResource(key);
    const sub = q.get('subscription') ?? '';
    if (!GUID_RE.test(sub)) throw bad('Subscription ID must be a GUID, like 00000000-0000-0000-0000-000000000000.');
    const commands = [];
    const warnings = [];
    const run = (args) => {
      commands.push(show(args));
      return az(args, signal);
    };
    const rows = await resource.list(run, sub, (w) => warnings.push(w));
    return {
      columns: resource.columns,
      metrics: resource.metrics.map(({ key: k, label, unit, freeOf, stat }) => ({ key: k, label, unit, freeOf, stat })),
      summary: resource.summary(rows).map(([label, value]) => ({ label, value })),
      rows, warnings, commands,
    };
  }
  if (route === 'metrics') {
    const resource = getResource(key);
    const id = q.get('resource') ?? '';
    const range = q.get('range') ?? '1h';
    if (!resource.metrics.length) throw bad('This option has no metrics.');
    if (!isResourceId(id, resource.armType)) throw bad('Invalid resource ID.');
    if (!Object.hasOwn(RANGES, range)) throw bad('Invalid time range.');
    // Scope to the resource's own subscription, not whatever az has as default.
    const args = [...metricsArgs(resource, id, range), '--subscription', id.split('/')[2]];
    const response = await az(args, signal);
    return { metrics: summarizeMetrics(resource, response, Number(q.get('capacity'))), command: show(args) };
  }
  throw new AzError('not_found', 'Not found');
}

export function createServer({ az, demo = false }) {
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

    // This server acts with your Azure login, so only answer this machine's own
    // page: the Host check stops DNS rebinding, Sec-Fetch-Site other websites.
    const { port } = req.socket.address();
    const site = req.headers['sec-fetch-site'];
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(req.headers.host)) return json(403, { message: 'Forbidden' });
    if (req.url.startsWith('/api/') && site && site !== 'same-origin' && site !== 'none') return json(403, { message: 'Forbidden' });
    if (req.method !== 'GET') return json(405, { message: 'Only GET is supported' });

    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return json(200, await api(url, az, demo, abort.signal));
      const file = Object.hasOwn(STATIC, url.pathname) && STATIC[url.pathname];
      if (!file) return json(404, { message: 'Not found' });
      send(200, file[1], await readFile(new URL(`public/${file[0]}`, import.meta.url)));
    } catch (err) {
      if (err.code === 'aborted') return;
      if (!(err instanceof AzError)) console.error(err);
      json(STATUS[err.code] ?? 502, { code: err.code ?? 'error', message: err.message });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT) || 4280;
  const az = demo ? demoAz : createAzRunner({ concurrency: Number(process.env.AZ_CONCURRENCY) || 4 });
  createServer({ az, demo })
    .on('error', (err) => {
      console.error(err.code === 'EADDRINUSE' ? `Port ${port} is in use. Set PORT to another one.` : err);
      process.exit(1);
    })
    .listen(port, '127.0.0.1', () => console.log(`Azure dashboard${demo ? ' (demo data)' : ''}: http://localhost:${port}`));
}
