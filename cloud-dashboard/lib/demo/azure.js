// Stands in for the Azure CLI with made-up data, shaped like real az output.
const REGIONS = ['australiaeast', 'westeurope'];
const SIZES = {
  Standard_B2s: [2, 4], Standard_D4s_v5: [4, 16], Standard_E8s_v5: [8, 64], Standard_F8s_v2: [8, 16], Standard_NC6s_v3: [6, 112],
};
const VMS = [
  ['web-01', 'Standard_D4s_v5', 'VM running', 38], ['web-02', 'Standard_D4s_v5', 'VM running', 41],
  ['api-01', 'Standard_F8s_v2', 'VM running', 86], ['sql-01', 'Standard_E8s_v5', 'VM running', 57],
  ['build-01', 'Standard_B2s', 'VM stopped', 0], ['jump-01', 'Standard_B2s', 'VM running', 3],
  ['ml-train-01', 'Standard_NC6s_v3', 'VM deallocated', 0], ['batch-01', 'Standard_F8s_v2', 'VM running', 9],
];
const id = (sub, type, name) => `/subscriptions/${sub}/resourceGroups/rg-demo/providers/${type}/${name}`;
const arg = (args, flag) => args[args.indexOf(flag) + 1];

function metrics(resource, names, points, step) {
  const vm = VMS.find(([n]) => resource.endsWith(`/${n}`));
  const level = vm ? vm[3] : 20 + (resource.length * 7) % 60;
  const now = Date.now();
  return {
    value: names.map((name, m) => ({
      name: { value: name },
      timeseries: [{
        data: Array.from({ length: points }, (_, i) => {
          const timeStamp = new Date(now - (points - i) * step * 60_000).toISOString();
          if (!level) return { timeStamp };
          const wave = level * (1 + 0.25 * Math.sin(i / 2 + m + resource.length));
          if (name === 'Available Memory Bytes') {
            const free = SIZES[vm[1]][1] * 1024 ** 3 * (1 - wave / 130);
            return { timeStamp, average: free, minimum: free * 0.9 };
          }
          if (/Bytes|Total/.test(name)) return { timeStamp, total: wave * step * 4e5 };
          if (name === 'UsedCapacity') return { timeStamp, average: level * 1e10 + i * 1e8 };
          return { timeStamp, average: Math.min(wave, 99), maximum: Math.min(wave * 1.2, 100) };
        }),
      }],
    })),
  };
}

export default async function demo(args) {
  const cmd = args.join(' ');
  if (cmd.startsWith('account list')) {
    return [{ id: '00000000-0000-0000-0000-000000000000', name: 'Demo subscription', state: 'Enabled' }];
  }
  if (cmd.startsWith('account get-access-token')) return { accessToken: 'demo-token', expires_on: Math.floor(Date.now() / 1000) + 3600 };
  if (cmd.includes('/vmSizes')) {
    return { value: Object.entries(SIZES).map(([name, [numberOfCores, gb]]) => ({ name, numberOfCores, memoryInMB: gb * 1024 })) };
  }
  if (cmd.includes('Microsoft.Compute/disks')) {
    const sub = arg(args, '--url').split('/')[2];
    return {
      value: [['web-01-os', 128, 'web-01'], ['sql-01-data', 1024, 'sql-01'], ['old-backup', 512, null]].map(([name, gb, vm]) => ({
        id: id(sub, 'Microsoft.Compute/disks', name), name, location: REGIONS[0], sku: { name: 'Premium_LRS' },
        managedBy: vm && id(sub, 'Microsoft.Compute/virtualMachines', vm),
        properties: { diskSizeGB: gb, diskState: vm ? 'Attached' : 'Unattached', tier: 'P10' },
      })),
    };
  }
  const sub = arg(args, '--subscription');
  if (cmd.startsWith('vm list')) {
    return VMS.map(([name, vmSize, powerState], i) => ({
      id: id(sub, 'Microsoft.Compute/virtualMachines', name), name, location: REGIONS[i % 2], powerState,
      hardwareProfile: { vmSize }, storageProfile: { osDisk: { osType: name.startsWith('sql') ? 'Windows' : 'Linux' } },
    }));
  }
  if (cmd.startsWith('appservice')) {
    return [['plan-prod', 'P1v3', 'PremiumV3', 3, 6], ['plan-unused', 'S1', 'Standard', 1, 0]].map(([name, sku, tier, capacity, numberOfSites]) => ({
      id: id(sub, 'Microsoft.Web/serverfarms', name), name, location: REGIONS[0], status: 'Ready', sku: { name: sku, tier, capacity }, numberOfSites,
    }));
  }
  if (cmd.startsWith('resource list')) {
    return ['orders', 'customers', 'master'].map((db) => ({
      id: id(sub, 'Microsoft.Sql/servers', `sql-demo/databases/${db}`), name: `sql-demo/${db}`, location: REGIONS[0],
      sku: { name: 'GP_Gen5', tier: 'GeneralPurpose', capacity: 4 },
    }));
  }
  if (cmd.startsWith('aks')) {
    return [{
      id: id(sub, 'Microsoft.ContainerService/managedClusters', 'aks-prod'), name: 'aks-prod', location: REGIONS[0],
      powerState: { code: 'Running' }, currentKubernetesVersion: '1.33.2', sku: { tier: 'Standard' },
      agentPoolProfiles: [{ count: 3, vmSize: 'Standard_D4s_v5' }, { count: 2, vmSize: 'Standard_E8s_v5' }],
    }];
  }
  if (cmd.startsWith('storage')) {
    return [['stdemologs', false], ['stdemopublic', true]].map(([name, allowBlobPublicAccess]) => ({
      id: id(sub, 'Microsoft.Storage/storageAccounts', name), name, location: REGIONS[0], kind: 'StorageV2',
      sku: { name: 'Standard_LRS' }, accessTier: 'Hot', allowBlobPublicAccess,
    }));
  }
  if (cmd.startsWith('network')) {
    return [['pip-web', '203.0.113.10', { id: 'x' }], ['pip-old', '203.0.113.11', null]].map(([name, ipAddress, ipConfiguration]) => ({
      id: id(sub, 'Microsoft.Network/publicIPAddresses', name), name, location: REGIONS[0], ipAddress, ipConfiguration,
      sku: { name: 'Standard' }, publicIPAllocationMethod: 'Static',
    }));
  }
  throw new Error(`Demo has no data for: az ${cmd}`);
}

const MINUTES = { PT5M: 5, PT1H: 60, PT6H: 360 };

/** Stands in for the batch metrics API. */
export async function demoFetch(url, { body }) {
  const q = new URL(url).searchParams;
  const step = MINUTES[q.get('interval')];
  const points = Math.round((Date.parse(q.get('endtime')) - Date.parse(q.get('starttime'))) / (step * 60_000));
  const names = q.get('metricnames').split(',');
  return { values: body.resourceids.map((resourceid) => ({ resourceid, ...metrics(resourceid, names, points, step) })) };
}
