import { CliError } from '../cli.js';
import { RANGES, summarize, timeWindow, usedPercent } from '../metrics.js';
import { NAME, count, last, num, state, sum, text } from '../table.js';

const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const groupOf = (id) => id?.match(/\/resourceGroups\/([^/]+)/i)?.[1] ?? null;
const base = (r) => ({ id: r.id, name: r.name, group: groupOf(r.id), location: r.location });
const GROUP = text('group', 'Resource group');
const LOCATION = text('location', 'Region');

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

const VM_FAMILIES = {
  A: 'Entry level', B: 'Burstable', D: 'General purpose', E: 'Memory optimized',
  F: 'Compute optimized', G: 'Memory optimized', H: 'High performance', L: 'Storage optimized',
  M: 'Memory optimized', N: 'GPU',
};

export function vmFamily(size = '') {
  const letters = size.match(/^(?:Standard|Basic)_([A-Z]+)/i)?.[1]?.toUpperCase();
  if (!letters) return null;
  if (letters === 'DC' || letters === 'EC') return 'Confidential';
  return VM_FAMILIES[letters[0]] ?? null;
}

const percent = (key, label, metric) => ({ key, label, metric, unit: 'percent' });
const bytes = (key, label, metric) => ({ key, label, metric, unit: 'bytes', stat: 'total' });

const RESOURCES = {
  vms: {
    label: 'VMs',
    armType: 'Microsoft.Compute/virtualMachines',
    columns: [
      NAME, state('power', 'Power', ['running'], ['stopped']), text('size', 'Size'), text('family', 'Compute tier'),
      num('vcpus', 'vCPUs'), num('memoryGB', 'Memory (GB)'), text('os', 'OS'), GROUP, LOCATION,
    ],
    metrics: [
      percent('cpu', 'CPU', 'Percentage CPU'),
      // Azure reports free bytes; the row's `capacity` (its RAM) turns that into % used.
      { ...percent('memory', 'Memory used', 'Available Memory Bytes'), free: true },
      bytes('netIn', 'Network in', 'Network In Total'),
      bytes('netOut', 'Network out', 'Network Out Total'),
      bytes('diskRead', 'Disk read', 'Disk Read Bytes'),
      bytes('diskWrite', 'Disk write', 'Disk Write Bytes'),
    ],
    async list({ run, warn }, { sub }) {
      const vms = (await run(['vm', 'list', '-d', '--subscription', sub])) ?? [];
      const locations = [...new Set(vms.map((v) => v.location))];
      const sizes = new Map();
      await Promise.all(
        locations.map(async (loc) => {
          try {
            const url = `/subscriptions/${sub}/providers/Microsoft.Compute/locations/${loc}/vmSizes?api-version=2024-07-01`;
            for (const s of await restList(run, url)) sizes.set(`${loc}/${s.name}`.toLowerCase(), s);
          } catch (err) {
            if (err.code === 'aborted') throw err;
            warn(`Could not read VM sizes for ${loc}, so vCPUs and memory are missing there: ${err.message}`);
          }
        }),
      );
      return vms.map((v) => {
        const size = v.hardwareProfile?.vmSize;
        const spec = sizes.get(`${v.location}/${size}`.toLowerCase());
        return {
          ...base(v),
          power: v.powerState?.replace(/^VM /, '') || 'unknown',
          size,
          family: vmFamily(size),
          vcpus: spec?.numberOfCores ?? null,
          memoryGB: spec ? spec.memoryInMB / 1024 : null,
          capacity: spec ? spec.memoryInMB * 1024 ** 2 : null,
          os: v.storageProfile?.osDisk?.osType ?? null,
        };
      });
    },
    summary: (rows) => [
      ['VMs', rows.length],
      ['Running', count(rows, (r) => r.power === 'running')],
      // "stopped" (not deallocated) VMs still hold their compute and are billed.
      ['Stopped but still billed', count(rows, (r) => r.power === 'stopped')],
      ['vCPUs running', sum(rows.filter((r) => r.power === 'running'), 'vcpus')],
    ],
  },

  disks: {
    label: 'Disks',
    armType: 'Microsoft.Compute/disks',
    columns: [
      NAME, state('state', 'State', ['Attached'], ['Unattached']), text('sku', 'SKU'), text('tier', 'Tier'),
      num('sizeGB', 'Size (GB)'), text('attachedTo', 'Attached to'), GROUP, LOCATION,
    ],
    metrics: [],
    // `az disk list` insists on a resource group, so ask ARM for the whole subscription.
    list: async ({ run }, { sub }) =>
      (await restList(run, `/subscriptions/${sub}/providers/Microsoft.Compute/disks?api-version=2024-03-02`)).map((d) => ({
        ...base(d),
        state: d.properties?.diskState ?? 'unknown',
        sku: d.sku?.name,
        tier: d.properties?.tier ?? null,
        sizeGB: d.properties?.diskSizeGB ?? null,
        attachedTo: last(d.managedBy),
      })),
    summary: (rows) => {
      const loose = rows.filter((r) => r.state === 'Unattached');
      return [
        ['Disks', rows.length],
        ['Total size (GB)', sum(rows, 'sizeGB')],
        ['Unattached', loose.length],
        ['Unattached size (GB)', sum(loose, 'sizeGB')],
      ];
    },
  },

  plans: {
    label: 'App Service plans',
    armType: 'Microsoft.Web/serverfarms',
    columns: [
      NAME, state('state', 'Status', ['Ready']), text('sku', 'SKU'), text('tier', 'Tier'),
      num('instances', 'Instances'), num('apps', 'Apps'), GROUP, LOCATION,
    ],
    metrics: [percent('cpu', 'CPU', 'CpuPercentage'), percent('memory', 'Memory used', 'MemoryPercentage')],
    list: async ({ run }, { sub }) =>
      ((await run(['appservice', 'plan', 'list', '--subscription', sub])) ?? []).map((p) => ({
        ...base(p),
        state: p.status ?? p.properties?.status ?? 'unknown',
        sku: p.sku?.name,
        tier: p.sku?.tier,
        instances: p.sku?.capacity ?? null,
        apps: p.numberOfSites ?? p.properties?.numberOfSites ?? null,
      })),
    summary: (rows) => [
      ['Plans', rows.length],
      ['Instances', sum(rows, 'instances')],
      ['Apps', sum(rows, 'apps')],
      ['Plans with no apps', count(rows, (r) => r.apps === 0)],
    ],
  },

  sql: {
    label: 'SQL databases',
    armType: 'Microsoft.Sql/servers/databases',
    columns: [
      NAME, text('server', 'Server'), text('sku', 'SKU'), text('tier', 'Tier'),
      num('capacity', 'Capacity (DTU/vCore)'), GROUP, LOCATION,
    ],
    metrics: [
      percent('cpu', 'CPU', 'cpu_percent'),
      percent('dataIo', 'Data IO', 'physical_data_read_percent'),
      percent('logIo', 'Log IO', 'log_write_percent'),
    ],
    list: async ({ run }, { sub }) =>
      ((await run(['resource', 'list', '--resource-type', 'Microsoft.Sql/servers/databases', '--subscription', sub])) ?? [])
        .filter((d) => last(d.id) !== 'master')
        .map((d) => ({
          ...base(d),
          name: last(d.id),
          server: d.id.split('/').at(-3),
          sku: d.sku?.name,
          tier: d.sku?.tier,
          capacity: d.sku?.capacity ?? null,
        })),
    summary: (rows) => [
      ['Databases', rows.length],
      ['Servers', new Set(rows.map((r) => r.server)).size],
    ],
  },

  aks: {
    label: 'AKS clusters',
    armType: 'Microsoft.ContainerService/managedClusters',
    columns: [
      NAME, state('power', 'Power', ['Running'], ['Stopped']), text('version', 'Kubernetes'), text('tier', 'Tier'),
      num('nodes', 'Nodes'), text('sizes', 'Node sizes'), GROUP, LOCATION,
    ],
    metrics: [
      percent('cpu', 'Node CPU', 'node_cpu_usage_percentage'),
      percent('memory', 'Node memory', 'node_memory_working_set_percentage'),
    ],
    list: async ({ run }, { sub }) =>
      ((await run(['aks', 'list', '--subscription', sub])) ?? []).map((c) => ({
        ...base(c),
        power: c.powerState?.code ?? 'unknown',
        version: c.currentKubernetesVersion ?? c.kubernetesVersion,
        tier: c.sku?.tier,
        nodes: sum(c.agentPoolProfiles ?? [], 'count'),
        sizes: [...new Set((c.agentPoolProfiles ?? []).map((p) => p.vmSize))].join(', '),
      })),
    summary: (rows) => [['Clusters', rows.length], ['Nodes', sum(rows, 'nodes')]],
  },

  storage: {
    label: 'Storage accounts',
    armType: 'Microsoft.Storage/storageAccounts',
    columns: [
      NAME, text('sku', 'SKU'), text('kind', 'Kind'), text('accessTier', 'Access tier'),
      state('publicBlobs', 'Public blob access', ['Disabled'], ['Allowed']), GROUP, LOCATION,
    ],
    // Capacity is only published hourly, with a lag, so always look back a day or more.
    metrics: [{ key: 'used', label: 'Used capacity', metric: 'UsedCapacity', unit: 'bytes', stat: 'latest', minRange: '24h' }],
    list: async ({ run }, { sub }) =>
      ((await run(['storage', 'account', 'list', '--subscription', sub])) ?? []).map((a) => ({
        ...base(a),
        sku: a.sku?.name,
        kind: a.kind,
        accessTier: a.accessTier ?? null,
        // Azure treats an unset value as allowed.
        publicBlobs: a.allowBlobPublicAccess === false ? 'Disabled' : 'Allowed',
      })),
    summary: (rows) => [
      ['Storage accounts', rows.length],
      ['Allow public blobs', count(rows, (r) => r.publicBlobs === 'Allowed')],
    ],
  },

  ips: {
    label: 'Public IPs',
    armType: 'Microsoft.Network/publicIPAddresses',
    columns: [
      NAME, state('state', 'State', ['In use'], ['Unassociated']), text('address', 'Address'), text('sku', 'SKU'),
      text('allocation', 'Allocation'), GROUP, LOCATION,
    ],
    metrics: [],
    list: async ({ run }, { sub }) =>
      ((await run(['network', 'public-ip', 'list', '--subscription', sub])) ?? []).map((ip) => ({
        ...base(ip),
        // A NAT gateway uses an IP without an ipConfiguration.
        state: ip.ipConfiguration || ip.natGateway ? 'In use' : 'Unassociated',
        address: ip.ipAddress ?? null,
        sku: ip.sku?.name,
        allocation: ip.publicIPAllocationMethod ?? ip.publicIpAllocationMethod,
      })),
    summary: (rows) => [
      ['Public IPs', rows.length],
      ['Unassociated', count(rows, (r) => r.state === 'Unassociated')],
    ],
  },
};

/** A resource ID must be exactly of the type being asked about. */
export function isResourceId(id, armType) {
  const [provider, ...types] = armType.split('/');
  const tail = types.map((t) => `/${t}/[^/?#]+`).join('');
  return new RegExp(`^/subscriptions/${GUID}/resourceGroups/[^/?#]+/providers/${provider.replaceAll('.', '\\.')}${tail}$`, 'i').test(id);
}

const STEPS = { 300: 'PT5M', 3600: 'PT1H', 21600: 'PT6H' };
const METRICS_HOST = 'metrics.monitor.azure.com';
const REGION = /^[a-z0-9]{2,40}$/;

/** ARM gives some types (App Service plans) a display name like "Australia East" as location. */
export const regionOf = (location) => String(location ?? '').toLowerCase().replace(/\s+/g, '');

/**
 * The batch metrics API takes up to 50 resources per call, as long as they share a
 * subscription, region and type. The caller sends `{ resourceids }` as the body.
 */
export function batchUrl(resource, sub, region, range, now = Date.now()) {
  const r = range.hours < 24 && resource.metrics.some((m) => m.minRange === '24h') ? RANGES['24h'] : range;
  const { start, end } = timeWindow(r, now);
  const query = {
    starttime: start, endtime: end, interval: STEPS[r.step],
    metricnamespace: resource.armType,
    metricnames: resource.metrics.map((m) => m.metric).join(','),
    aggregation: 'average,minimum,maximum,total',
    'api-version': '2023-10-01',
  };
  // encodeURIComponent, not URLSearchParams: metric names have spaces, which must not become "+".
  const qs = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `https://${region}.${METRICS_HOST}/subscriptions/${sub}/metrics:getBatch?${qs}`;
}

// Subscription -> { token, until }. Only finished tokens are kept: a pending one is tied
// to the request that asked for it and dies with it if that request is cancelled.
const tokens = new Map();

async function metricsToken(run, sub) {
  const hit = tokens.get(sub);
  if (hit?.until > Date.now()) return hit.token;
  // --subscription picks the tenant that subscription lives in.
  const out = await run(['account', 'get-access-token', '--resource', `https://${METRICS_HOST}`, '--subscription', sub]);
  if (typeof out?.accessToken !== 'string') throw new CliError('bad_output', 'Azure CLI returned no access token.');
  // expires_on (epoch seconds) is in recent CLIs; otherwise assume a short life.
  const expires = Number(out.expires_on) * 1000 || Date.now() + 10 * 60_000;
  tokens.set(sub, { token: out.accessToken, until: expires - 5 * 60_000 });
  return out.accessToken;
}

export function readMetrics(resource, response, capacity) {
  const byName = new Map((response?.value ?? []).map((m) => [m.name?.value?.toLowerCase(), m]));
  return Object.fromEntries(resource.metrics.map((spec) => {
    const data = byName.get(spec.metric.toLowerCase())?.timeseries?.[0]?.data ?? [];
    const pick = (key) => data.map((p) => (spec.free ? usedPercent(p[key], capacity) : p[key]));
    const values = pick(spec.stat === 'total' ? 'total' : 'average');
    // Least free is the peak in use.
    const peaks = spec.unit === 'percent' ? pick(spec.free ? 'minimum' : 'maximum') : [];
    return [spec.key, summarize(spec, data.map((p, i) => [p.timeStamp, values[i]]), peaks)];
  }));
}

export default {
  key: 'azure',
  label: 'Azure',
  tool: {
    name: 'Azure CLI',
    command: 'az',
    // MSI layout: <root>/wbin/az.cmd + <root>/python.exe. pip layout: Scripts/{az.bat,python.exe}.
    windows: [
      { marker: 'az.cmd', python: '../python.exe', args: ['-X', 'utf8', '-IBm', 'azure.cli'] },
      { marker: 'az.bat', python: 'python.exe', args: ['-X', 'utf8', '-IBm', 'azure.cli'] },
    ],
    windowsDirs: ['Microsoft SDKs/Azure/CLI2/wbin'],
    jsonArgs: ['--only-show-errors', '--output', 'json'],
    loginError: /az login|AADSTS\d+/i,
  },
  help: {
    missing: 'Install it with "winget install Microsoft.AzureCLI" (or see https://aka.ms/installazurecli), then restart this server from a new terminal.',
    login: 'Run "az login" in a terminal, then load again.',
  },
  scope: [{
    key: 'sub', label: 'Subscription ID', placeholder: '00000000-0000-0000-0000-000000000000', required: true,
    pattern: new RegExp(`^${GUID}$`, 'i'), error: 'Subscription ID must be a GUID, like 00000000-0000-0000-0000-000000000000.',
  }],
  suggest: async ({ run }) => ({ sub: ((await run(['account', 'list'])) ?? []).map((s) => ({ value: s.id, label: s.name })) }),
  resources: RESOURCES,
  // The most the batch metrics API takes in one call.
  batch: 50,
  validRow: (resource, { id, location }) => isResourceId(id, resource.armType) && REGION.test(regionOf(location)),
  async metrics({ run, fetchJson }, resource, scope, range, rows) {
    // The resource's own subscription, which is also what picks the token's tenant.
    const groups = Map.groupBy(rows, (r) => `${r.id.split('/')[2].toLowerCase()} ${regionOf(r.location)}`);
    const out = {};
    // Shared within this request only, so regions don't each fetch a token at the same time.
    const pending = new Map();
    await Promise.all([...groups].map(async ([key, group]) => {
      const [sub, region] = key.split(' ');
      if (!pending.has(sub)) pending.set(sub, metricsToken(run, sub));
      const token = await pending.get(sub);
      let body;
      try {
        body = await fetchJson(batchUrl(resource, sub, region, range), token, { resourceids: group.map((r) => r.id) });
      } catch (err) {
        if (err.code === 'login') tokens.delete(sub);
        throw err;
      }
      const byId = new Map((body?.values ?? []).map((v) => [v.resourceid?.toLowerCase(), v]));
      for (const { id, capacity } of group) out[id] = readMetrics(resource, byId.get(id.toLowerCase()), capacity);
    }));
    return out;
  },
};
