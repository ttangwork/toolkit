import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { AzError } from '../lib/az.js';
import { demoAz } from '../lib/demo.js';
import { metricsArgs, summarizeMetrics } from '../lib/metrics.js';
import { RESOURCES, vmFamily } from '../lib/resources.js';
import { createServer, isResourceId } from '../server.js';

const SUB = '11111111-2222-3333-4444-555555555555';
let server;
const calls = [];
before(() => new Promise((r) => {
  server = createServer({ az: (args) => (calls.push(args), demoAz(args)), demo: true }).listen(0, '127.0.0.1', r);
}));
after(() => server.close());

function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ port: server.address().port, host: '127.0.0.1', path, headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body: res.headers['content-type'].includes('json') ? JSON.parse(body) : body }));
    }).on('error', reject);
  });
}

for (const [key, resource] of Object.entries(RESOURCES)) {
  test(`${key}: lists rows, and metrics for a listed row`, async () => {
    const { status, body } = await get(`/api/resources/${key}?subscription=${SUB}`);
    assert.equal(status, 200);
    assert.ok(body.rows.length);
    for (const row of body.rows) {
      assert.ok(isResourceId(row.id, resource.armType), row.id);
      for (const c of body.columns) assert.ok(c.key in row, `${key} is missing ${c.key}`);
    }
    if (!resource.metrics.length) return;
    const row = body.rows[0];
    const res = await get(`/api/metrics/${key}?${new URLSearchParams({ resource: row.id, range: '1h', capacity: row.memoryBytes ?? '' })}`);
    assert.equal(res.status, 200);
    for (const m of resource.metrics) assert.ok(res.body.metrics[m.key].series.length, m.key);
    assert.equal(calls.at(-1).at(-1), SUB);
  });
}

test('rejects bad input before az runs', async () => {
  const n = calls.length;
  assert.equal((await get('/api/resources/vms?subscription=--help')).status, 400);
  assert.equal((await get(`/api/resources/constructor?subscription=${SUB}`)).status, 404);
  assert.equal((await get('/api/metrics/vms?resource=--debug')).status, 400);
  const disk = `/subscriptions/${SUB}/resourceGroups/g/providers/Microsoft.Compute/disks/d`;
  assert.equal((await get(`/api/metrics/vms?resource=${disk}`)).status, 400);
  assert.equal(calls.length, n);
});

test('refuses other hosts and other sites', async () => {
  assert.equal((await get('/api/options', { host: 'evil.example' })).status, 403);
  assert.equal((await get('/api/options', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get('/')).status, 200);
  assert.equal((await get('/../server.js')).status, 404);
});

test('a VM size lookup failure is a warning, not an error', async () => {
  const warnings = [];
  const run = async (args) => {
    if (args[0] === 'rest') throw new AzError('az_failed', 'denied');
    return demoAz(args);
  };
  const rows = await RESOURCES.vms.list(run, SUB, (w) => warnings.push(w));
  assert.ok(rows.length && rows[0].vcpus === null);
  assert.equal(warnings.length, 2);
});

test('summarises metrics', () => {
  const metric = (value, data) => ({ name: { value }, timeseries: [{ data }] });
  const response = {
    value: [
      metric('Percentage CPU', [{ timeStamp: 'a', average: 10, maximum: 30 }, { timeStamp: 'b' }, { timeStamp: 'c', average: 20, maximum: 25 }]),
      metric('Available Memory Bytes', [{ timeStamp: 'a', average: 50, minimum: 20 }]),
      metric('Network In Total', [{ timeStamp: 'a', total: 5 }, { timeStamp: 'b', total: 7 }]),
    ],
  };
  const out = summarizeMetrics(RESOURCES.vms, response, 200);
  assert.deepEqual(out.cpu, { value: 15, peak: 30, series: [['a', 10], ['c', 20]] });
  assert.equal(out.memory.value, 75);
  assert.equal(out.memory.peak, 90);
  assert.equal(out.netIn.value, 12);
  assert.equal(out.diskRead, null);
  assert.equal(summarizeMetrics(RESOURCES.vms, response, 0).memory, null);
});

test('storage capacity always looks back at least a day', () => {
  const args = metricsArgs(RESOURCES.storage, 'id', '1h');
  assert.equal(args[args.indexOf('--offset') + 1], '1d');
});

test('VM sizes map to compute tiers', () => {
  assert.equal(vmFamily('Standard_B2s'), 'Burstable');
  assert.equal(vmFamily('Standard_DC4s_v3'), 'Confidential');
  assert.equal(vmFamily('Standard_NC6s_v3'), 'GPU');
  assert.equal(vmFamily(undefined), null);
});
