import assert from 'node:assert/strict';
import test from 'node:test';
import { RANGES } from '../lib/metrics.js';
import * as aws from '../lib/providers/aws.js';
import * as azure from '../lib/providers/azure.js';
import * as gcp from '../lib/providers/gcp.js';

const vms = (p) => p.default.resources.vms;

test('Azure metrics', () => {
  const metric = (value, data) => ({ name: { value }, timeseries: [{ data }] });
  const response = {
    value: [
      metric('Percentage CPU', [{ timeStamp: 'a', average: 10, maximum: 30 }, { timeStamp: 'b' }, { timeStamp: 'c', average: 20, maximum: 25 }]),
      metric('Available Memory Bytes', [{ timeStamp: 'a', average: 50, minimum: 20 }]),
      metric('Network In Total', [{ timeStamp: 'a', total: 5 }, { timeStamp: 'b', total: 7 }]),
    ],
  };
  const out = azure.readMetrics(vms(azure), response, 200);
  assert.deepEqual(out.cpu, { value: 15, peak: 30, series: [['a', 10], ['c', 20]] });
  assert.deepEqual([out.memory.value, out.memory.peak, out.netIn.value, out.diskRead], [75, 90, 12, null]);
  assert.equal(azure.readMetrics(vms(azure), response, null).memory, null);
});

test('Azure storage capacity always looks back at least a day', () => {
  const id = '/subscriptions/s';
  const offset = (resource, range) => azure.metricsArgs(resource, id, RANGES[range]).join(' ').match(/--offset (\S+) --interval (\S+)/).slice(1);
  assert.deepEqual(offset(azure.default.resources.storage, '1h'), ['1d', '1h']);
  assert.deepEqual(offset(vms(azure), '1h'), ['1h', '5m']);
  assert.deepEqual(offset(vms(azure), '7d'), ['7d', '6h']);
});

test('AWS metrics: merges paged results, sorts by time and works out used storage', () => {
  const sql = aws.default.resources.sql;
  const t = (h) => `2026-01-01T0${h}:00:00+00:00`;
  const out = aws.readMetrics(sql, [{ id: 'us-east-1/db', capacity: 100 }], [
    { Id: 'v0_0', Timestamps: [t(3), t(2)], Values: [30, 20] },
    { Id: 'v0_0', Timestamps: [t(1)], Values: [10] },
    { Id: 'p0_0', Timestamps: [t(1)], Values: [44] },
    { Id: 'v0_1', Timestamps: [t(1)], Values: [25] },
    { Id: 'p0_1', Timestamps: [t(1)], Values: [5] },
  ])['us-east-1/db'];
  assert.deepEqual(out.cpu, { value: 20, peak: 44, series: [[t(1), 10], [t(2), 20], [t(3), 30]] });
  assert.deepEqual([out.storage.value, out.storage.peak, out.connections], [75, 95, null]);
});

test('a full AWS batch fits on a Windows command line', () => {
  for (const r of Object.values(aws.default.resources)) {
    if (!r.metrics.length) continue;
    const json = JSON.stringify(aws.metricQueries(r, Array(aws.default.batch).fill('x'.repeat(64)), 300));
    assert.ok(json.length + json.split('"').length < 31_000, `${r.label}: ${json.length}`);
  }
});

test('GCP series: fractions become percentages, oldest first', () => {
  const [cpu] = gcp.default.resources.k8s.metrics;
  const point = (endTime, value) => ({ interval: { endTime }, value });
  const map = gcp.readSeries(cpu, [{ resource: { labels: { cluster_name: 'c', location: 'l' } }, points: [point('b', { doubleValue: 0.5 }), point('a', { doubleValue: 0.25 })] }]);
  assert.deepEqual(map.get('l/c'), [['a', 25], ['b', 50]]);
  const netIn = vms(gcp).metrics.find((m) => m.key === 'netIn');
  assert.deepEqual(gcp.readSeries(netIn, [{ resource: { labels: { instance_id: '1' } }, points: [point('a', { int64Value: '42' })] }]).get('1'), [['a', 42]]);
});

test('GCP requests average percentages and add up bytes', () => {
  const q = (key, peak) => new URL(gcp.seriesUrl(vms(gcp).metrics.find((m) => m.key === key), 'p', RANGES['1h'], peak)).searchParams;
  assert.deepEqual([q('cpu').get('aggregation.perSeriesAligner'), q('cpu').get('aggregation.crossSeriesReducer')], ['ALIGN_MEAN', 'REDUCE_MEAN']);
  assert.deepEqual([q('diskRead').get('aggregation.perSeriesAligner'), q('diskRead').get('aggregation.crossSeriesReducer')], ['ALIGN_SUM', 'REDUCE_SUM']);
  assert.equal(q('cpu', true).get('aggregation.perSeriesAligner'), 'ALIGN_MAX');
  assert.equal(q('memory').get('filter'), 'metric.type="agent.googleapis.com/memory/percent_used" AND metric.labels.state="used"');
});

test('sizes map to compute tiers', () => {
  const cases = [
    [azure.vmFamily, { Standard_B2s: 'Burstable', Standard_DC4s_v3: 'Confidential', Standard_NC6s_v3: 'GPU' }],
    [aws.ec2Family, { 't3.micro': 'Burstable', 'm7g.large': 'General purpose', 'mac2.metal': 'Mac', 'inf2.xlarge': 'Accelerated (GPU etc.)', 'i4i.large': 'Storage optimized', 'x2idn.metal': 'Memory optimized', 'hpc7a.12xlarge': 'High performance' }],
    [gcp.vmFamily, { 'e2-micro': 'Shared core', 'e2-standard-4': 'General purpose', 'c2d-standard-8': 'Compute optimized', 'c4-standard-8': 'General purpose', 'a2-highgpu-1g': 'GPU / accelerator', 'm3-ultramem-32': 'Memory optimized' }],
  ];
  for (const [fn, sizes] of cases) for (const [size, tier] of Object.entries(sizes)) assert.equal(fn(size), tier, size);
});

test('GCP custom machine types carry their size in the name', () => {
  assert.deepEqual(gcp.customType('n2-custom-6-20480-ext'), { guestCpus: 6, memoryMb: 20480 });
  assert.deepEqual(gcp.customType('e2-custom-small-4096'), { guestCpus: 2, memoryMb: 4096 });
  assert.equal(gcp.customType('n2-standard-4'), null);
});
