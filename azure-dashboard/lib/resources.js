// Registry of what the dashboard can show. To add an option, add an entry here;
// the UI builds itself from `columns`, `summary` and `metrics`.
import { restList } from './az.js';

const last = (id) => id?.split('/').pop() ?? null;
const groupOf = (id) => id?.match(/\/resourceGroups\/([^/]+)/i)?.[1] ?? null;
const base = (r) => ({ id: r.id, name: r.name, group: groupOf(r.id), location: r.location });
const sum = (rows, key) => rows.reduce((n, r) => n + (r[key] ?? 0), 0);
const count = (rows, test) => rows.filter(test).length;

const NAME = { key: 'name', label: 'Name' };
const GROUP = { key: 'group', label: 'Resource group' };
const LOCATION = { key: 'location', label: 'Region' };
const num = (key, label) => ({ key, label, type: 'number' });
const state = (key, label) => ({ key, label, type: 'state' });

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

const percent = (key, label, metric) => ({ key, label, metric, agg: 'average', unit: 'percent' });
const bytes = (key, label, metric) => ({ key, label, metric, agg: 'total', unit: 'bytes' });

export const RESOURCES = {
  vms: {
    label: 'VMs',
    armType: 'Microsoft.Compute/virtualMachines',
    columns: [
      NAME, state('power', 'Power'), { key: 'size', label: 'Size' }, { key: 'family', label: 'Compute tier' },
      num('vcpus', 'vCPUs'), num('memoryGB', 'Memory (GB)'), { key: 'os', label: 'OS' }, GROUP, LOCATION,
    ],
    metrics: [
      percent('cpu', 'CPU', 'Percentage CPU'),
      // Azure reports free bytes; `capacity` (the VM's RAM) turns that into % used.
      { ...percent('memory', 'Memory used', 'Available Memory Bytes'), freeOf: 'memoryBytes' },
      bytes('netIn', 'Network in', 'Network In Total'),
      bytes('netOut', 'Network out', 'Network Out Total'),
      bytes('diskRead', 'Disk read', 'Disk Read Bytes'),
      bytes('diskWrite', 'Disk write', 'Disk Write Bytes'),
    ],
    async list(run, sub, warn) {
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
          memoryBytes: spec ? spec.memoryInMB * 1024 ** 2 : null,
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
      NAME, state('state', 'State'), { key: 'sku', label: 'SKU' }, { key: 'tier', label: 'Tier' },
      num('sizeGB', 'Size (GB)'), { key: 'attachedTo', label: 'Attached to' }, GROUP, LOCATION,
    ],
    metrics: [],
    // `az disk list` insists on a resource group, so ask ARM for the whole subscription.
    list: async (run, sub) =>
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
      NAME, state('state', 'Status'), { key: 'sku', label: 'SKU' }, { key: 'tier', label: 'Tier' },
      num('instances', 'Instances'), num('apps', 'Apps'), GROUP, LOCATION,
    ],
    metrics: [percent('cpu', 'CPU', 'CpuPercentage'), percent('memory', 'Memory used', 'MemoryPercentage')],
    list: async (run, sub) =>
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
      NAME, { key: 'server', label: 'Server' }, { key: 'sku', label: 'SKU' }, { key: 'tier', label: 'Tier' },
      num('capacity', 'Capacity (DTU/vCore)'), GROUP, LOCATION,
    ],
    metrics: [
      percent('cpu', 'CPU', 'cpu_percent'),
      percent('dataIo', 'Data IO', 'physical_data_read_percent'),
      percent('logIo', 'Log IO', 'log_write_percent'),
    ],
    list: async (run, sub) =>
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
      NAME, state('power', 'Power'), { key: 'version', label: 'Kubernetes' }, { key: 'tier', label: 'Tier' },
      num('nodes', 'Nodes'), { key: 'sizes', label: 'Node sizes' }, GROUP, LOCATION,
    ],
    metrics: [
      percent('cpu', 'Node CPU', 'node_cpu_usage_percentage'),
      percent('memory', 'Node memory', 'node_memory_working_set_percentage'),
    ],
    list: async (run, sub) =>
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
      NAME, { key: 'sku', label: 'SKU' }, { key: 'kind', label: 'Kind' }, { key: 'accessTier', label: 'Access tier' },
      state('publicBlobs', 'Public blob access'), GROUP, LOCATION,
    ],
    // Capacity is only published hourly, with a lag, so always look back a day or more.
    metrics: [{ key: 'used', label: 'Used capacity', metric: 'UsedCapacity', agg: 'average', unit: 'bytes', stat: 'latest', minRange: '24h' }],
    list: async (run, sub) =>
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
      NAME, state('state', 'State'), { key: 'address', label: 'Address' }, { key: 'sku', label: 'SKU' },
      { key: 'allocation', label: 'Allocation' }, GROUP, LOCATION,
    ],
    metrics: [],
    list: async (run, sub) =>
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
