// Stands in for gcloud and the Monitoring API with made-up data in their real shapes.
const ZONE = 'https://www.googleapis.com/compute/v1/projects/demo/zones/europe-west1-b';
const TYPES = { 'e2-medium': [2, 4], 'n2-standard-4': [4, 16], 'c2-standard-8': [8, 32], 'm1-ultramem-40': [40, 961] };
const VMS = [
  ['101', 'web-01', 'n2-standard-4', 'RUNNING', 0.36], ['102', 'web-02', 'n2-standard-4', 'RUNNING', 0.41], ['103', 'api-01', 'c2-standard-8', 'RUNNING', 0.88],
  ['104', 'worker-01', 'n2-custom-6-20480', 'RUNNING', 0.55], ['105', 'bastion', 'e2-medium', 'TERMINATED', 0], ['106', 'hana-01', 'm1-ultramem-40', 'RUNNING', 0.63],
];
const ROWS = {
  instance_id: VMS.map(([instance_id]) => ({ instance_id })),
  database_id: [{ database_id: 'demo-project:orders' }, { database_id: 'demo-project:reports' }],
  cluster_name: [{ location: 'europe-west1', cluster_name: 'prod' }],
  service_name: [{ location: 'europe-west1', service_name: 'storefront' }, { location: 'europe-west1', service_name: 'webhooks' }],
  bucket_name: [{ bucket_name: 'demo-assets' }, { bucket_name: 'demo-backups' }],
};

export default async function demo(args) {
  const cmd = args.join(' ');
  if (cmd === 'auth print-access-token') return 'demo-token';
  if (cmd.startsWith('projects list')) return [{ projectId: 'demo-project', name: 'Demo project' }];
  if (cmd.startsWith('compute instances list')) return VMS.map(([id, name, type, status]) => ({ id, name, status, zone: ZONE, machineType: `${ZONE}/machineTypes/${type}`, scheduling: { provisioningModel: name === 'worker-01' ? 'SPOT' : 'STANDARD' } }));
  if (cmd.startsWith('compute machine-types list')) return Object.entries(TYPES).map(([name, [guestCpus, gb]]) => ({ name, guestCpus, memoryMb: gb * 1024 }));
  if (cmd.startsWith('compute disks list')) return [['201', 'web-01', '50', 'web-01'], ['202', 'old-export', '750', null]].map(([id, name, sizeGb, user]) => ({ id, name, sizeGb, zone: ZONE, type: `${ZONE}/diskTypes/pd-balanced`, users: user ? [`${ZONE}/instances/${user}`] : undefined }));
  if (cmd.startsWith('sql instances list')) return ['orders', 'reports'].map((name) => ({ name, project: 'demo-project', region: 'europe-west1', state: 'RUNNABLE', databaseVersion: 'POSTGRES_16', settings: { tier: 'db-custom-4-16384', edition: 'ENTERPRISE', dataDiskSizeGb: '100', availabilityType: name === 'orders' ? 'REGIONAL' : 'ZONAL', activationPolicy: 'ALWAYS' } }));
  if (cmd.startsWith('container clusters list')) return [{ name: 'prod', location: 'europe-west1', status: 'RUNNING', currentMasterVersion: '1.33.4-gke.1', currentNodeCount: 6, nodePools: [{ config: { machineType: 'n2-standard-4' } }] }];
  if (cmd.startsWith('run services list')) return ['storefront', 'webhooks'].map((name) => ({ metadata: { name, labels: { 'cloud.googleapis.com/location': 'europe-west1' } }, spec: { template: { spec: { containers: [{ resources: { limits: { cpu: '1000m', memory: '512Mi' } } }] } } }, status: { url: `https://${name}.example.com`, conditions: [{ type: 'Ready', status: 'True' }] } }));
  if (cmd.startsWith('storage buckets list')) return ['demo-assets', 'demo-backups'].map((name) => ({ name, location: 'EU', default_storage_class: 'STANDARD', public_access_prevention: name === 'demo-backups' ? 'enforced' : 'inherited' }));
  if (cmd.startsWith('compute addresses list')) return [['301', 'web', 'IN_USE'], ['302', 'old-vpn', 'RESERVED']].map(([id, name, status], i) => ({ id, name, status, address: `203.0.113.${30 + i}`, addressType: 'EXTERNAL', region: ZONE.replace('zones/europe-west1-b', 'regions/europe-west1') }));
  throw new Error(`Demo has no data for: gcloud ${cmd}`);
}

export async function demoFetch(url) {
  const q = new URL(url).searchParams;
  const by = q.getAll('aggregation.groupByFields').at(-1).split('.').pop();
  const filter = q.get('filter');
  const step = parseInt(q.get('aggregation.alignmentPeriod'), 10) * 1000;
  const end = Date.parse(q.get('interval.endTime'));
  const n = Math.floor((end - Date.parse(q.get('interval.startTime'))) / step);
  const peak = q.get('aggregation.perSeriesAligner') === 'ALIGN_MAX' ? 1.2 : 1;
  const scale = /percent_used/.test(filter) ? 100 : /_bytes/.test(filter) ? 5e9 : /request_count/.test(filter) ? (/5xx/.test(filter) ? 4 : 900) : 1;
  return {
    timeSeries: ROWS[by].flatMap((labels, r) => {
      const level = by === 'instance_id' ? VMS[r][4] : 0.3 + r * 0.25;
      // Only some VMs run the agent that reports memory.
      if (!level || (/percent_used/.test(filter) && r > 2)) return [];
      const value = (i) => Math.min(level * (1 + 0.2 * Math.sin(i / 2 + r)) * peak, 1) * scale;
      return [{
        resource: { labels },
        points: Array.from({ length: n }, (_, i) => ({
          interval: { endTime: new Date(end - i * step).toISOString() },
          value: scale >= 900 || scale === 4 ? { int64Value: String(Math.round(value(i))) } : { doubleValue: value(i) },
        })),
      }];
    }),
  };
}
