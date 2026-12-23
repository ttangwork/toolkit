import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { CliError } from '../lib/cli.js';
import { demoIo } from '../lib/demo/index.js';
import { PROVIDERS } from '../lib/providers/index.js';
import { createServer } from '../server.js';

const SUB = '11111111-2222-3333-4444-555555555555';
const SCOPES = { azure: { sub: SUB }, aws: { profile: '', region: 'us-east-1, eu-west-1' }, gcp: { project: 'demo-project' } };
let server;
const calls = [];
before(() => new Promise((r) => {
  const run = (tool, args) => (calls.push(args), demoIo.run(tool, args));
  server = createServer({ ...demoIo, run, demo: true }).listen(0, '127.0.0.1', r);
}));
after(() => server.close());

function send(path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      port: server.address().port, host: '127.0.0.1', path, method: body ? 'POST' : 'GET',
      headers: { ...(body && { 'content-type': 'application/json' }), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, body: res.headers['content-type'].includes('json') ? JSON.parse(text) : text }));
    }).on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}

for (const [cloud, provider] of Object.entries(PROVIDERS)) {
  for (const [key, resource] of Object.entries(provider.resources)) {
    test(`${cloud} ${key}: lists rows with metrics`, { concurrency: true }, async () => {
      const scope = SCOPES[cloud];
      const { status, body } = await send(`/api/resources/${cloud}/${key}?${new URLSearchParams(scope)}`);
      assert.equal(status, 200, body.message);
      assert.ok(body.rows.length);
      assert.equal(new Set(body.rows.map((r) => r.id)).size, body.rows.length, 'row IDs are unique');
      for (const row of body.rows) {
        assert.ok(provider.validRow(resource, row), row.id);
        for (const c of body.columns) assert.ok(c.key in row, `missing ${c.key}`);
      }
      if (!resource.metrics.length) return;
      const rows = body.rows.slice(0, provider.batch).map(({ id, capacity, location }) => ({ id, capacity, location }));
      const res = await send(`/api/metrics/${cloud}/${key}`, { body: { scope, range: '1h', rows } });
      assert.equal(res.status, 200, res.body.message);
      for (const m of resource.metrics) {
        assert.ok(rows.some((r) => res.body.metrics[r.id][m.key]?.series.length), `no ${m.key}`);
        for (const r of rows) {
          const series = res.body.metrics[r.id][m.key]?.series ?? [];
          assert.deepEqual(series, series.toSorted((a, b) => Date.parse(a[0]) - Date.parse(b[0])), 'oldest first');
        }
      }
    });
  }
}

test('rejects bad input before any CLI runs', async () => {
  const n = calls.length;
  const metrics = async (path, id, scope) => (await send(`/api/metrics/${path}`, { body: { scope, range: '1h', rows: [{ id }] } })).status;
  assert.equal((await send('/api/resources/azure/vms?sub=--help')).status, 400);
  assert.equal((await send('/api/resources/aws/vms?region=us-east-1&profile=--debug')).status, 400);
  assert.equal((await send('/api/resources/aws/vms?region=us-east-1,evil')).status, 400);
  assert.equal((await send('/api/resources/aws/vms')).status, 400);
  assert.equal((await send('/api/resources/gcp/vms?project=--format')).status, 400);
  assert.equal((await send(`/api/resources/azure/constructor?sub=${SUB}`)).status, 404);
  assert.equal((await send('/api/resources/__proto__/vms')).status, 404);
  assert.equal(await metrics('azure/vms', '--debug', SCOPES.azure), 400);
  assert.equal(await metrics('azure/vms', `/subscriptions/${SUB}/resourceGroups/g/providers/Microsoft.Compute/disks/d`, SCOPES.azure), 400);
  assert.equal(await metrics('aws/vms', '--debug/i-1', SCOPES.aws), 400);
  assert.equal(await metrics('gcp/vms', 'a"b', SCOPES.gcp), 400);
  assert.equal(calls.length, n);
});

test('refuses other hosts, other sites and non-JSON posts', async () => {
  assert.equal((await send('/api/providers', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await send('/api/providers', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await send('/api/metrics/gcp/vms', { headers: { 'content-type': 'text/plain' }, body: {} })).status, 400);
  assert.equal((await send('/')).status, 200);
  assert.equal((await send('/../server.js')).status, 404);
});

test('never sends an access token to the page', async () => {
  const azureVm = `/subscriptions/${SUB}/resourceGroups/rg-demo/providers/Microsoft.Compute/virtualMachines/web-01`;
  for (const [cloud, row] of [['gcp', { id: '101' }], ['azure', { id: azureVm, location: 'australiaeast' }]]) {
    const { status, body } = await send(`/api/metrics/${cloud}/vms`, { body: { scope: SCOPES[cloud], range: '1h', rows: [row] } });
    assert.equal(status, 200, body.message);
    assert.ok(!JSON.stringify(body).includes('demo-token'), cloud);
  }
});

const context = (tool, fail) => {
  const warnings = [];
  return {
    warnings,
    warn: (w) => warnings.push(w),
    run: async (args) => {
      if (fail(args)) throw new CliError('failed', 'denied');
      return demoIo.run(tool, args);
    },
  };
};

test('a failed size lookup is a warning, not an error, on every cloud', async () => {
  const match = { azure: (a) => a[0] === 'rest', aws: (a) => a[1] === 'describe-instance-types', gcp: (a) => a[1] === 'machine-types' };
  for (const [cloud, provider] of Object.entries(PROVIDERS)) {
    const ctx = context(provider.tool, match[cloud]);
    const rows = await provider.resources.vms.list(ctx, SCOPES[cloud]);
    assert.ok(rows.length && rows.some((r) => r.vcpus === null), cloud);
    assert.ok(ctx.warnings.length, cloud);
  }
});

test('AWS: one failing region is a warning, all failing is an error', async () => {
  const { aws } = PROVIDERS;
  const one = context(aws.tool, (a) => a.includes('eu-west-1'));
  assert.ok((await aws.resources.vms.list(one, SCOPES.aws)).length);
  assert.match(one.warnings[0], /eu-west-1 was skipped/);
  await assert.rejects(aws.resources.vms.list(context(aws.tool, () => true), SCOPES.aws), /denied/);
});
