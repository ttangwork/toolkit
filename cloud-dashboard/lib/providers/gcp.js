import { summarize, timeWindow } from '../metrics.js';
import { NAME, count, last, num, state, sum, text } from '../table.js';

const LOCATION = text('location', 'Location');
const locationOf = (r) => last(r.zone ?? r.region) ?? 'global';

const VM_FAMILIES = [
  [/^(e2-(micro|small|medium)|f1|g1)/, 'Shared core'], [/^(e2|n\d|t2|c3|c4|n4)/, 'General purpose'],
  [/^(c2|h\d)/, 'Compute optimized'], [/^(m\d|x4)/, 'Memory optimized'], [/^(a\d|g\d|ct\d)/, 'GPU / accelerator'], [/^z3/, 'Storage optimized'],
];
export function vmFamily(type = '') {
  // c2 and c2d are compute optimized; c3 and c4 are general purpose.
  return VM_FAMILIES.find(([re]) => re.test(type))?.[1] ?? null;
}

/** Custom types carry their size in the name, e.g. n2-custom-4-8192[-ext]. */
export function customType(type = '') {
  const m = type.match(/custom-(?:(micro|small|medium)-)?(\d+)(?:-(\d+))?/);
  if (!m) return null;
  return m[1] ? { guestCpus: 2, memoryMb: Number(m[2]) } : { guestCpus: Number(m[2]), memoryMb: Number(m[3]) };
}

// `by` lists the labels that identify a row; joined with "/" they equal its ID.
const metric = (by, prefix) => (key, label, name, unit, extra = {}) => ({ key, label, by, metric: `${prefix}/${name}`, unit, ...extra });
const vm = metric(['instance_id'], 'compute.googleapis.com/instance');
const sql = metric(['database_id'], 'cloudsql.googleapis.com/database');
const node = metric(['location', 'cluster_name'], 'kubernetes.io/node');
const run_ = metric(['location', 'service_name'], 'run.googleapis.com');
const FRACTION = { scale: 100 }; // reported as 0-1
const TOTAL = { stat: 'total' };

const list = (...args) => async ({ run }, { project }) => (await run([...args, '--project', project])) ?? [];

const RESOURCES = {
  vms: {
    label: 'VMs',
    columns: [
      NAME, state('power', 'Status', ['RUNNING']), text('size', 'Machine type'), text('family', 'Compute tier'), num('vcpus', 'vCPUs'),
      num('memoryGB', 'Memory (GB)'), text('spot', 'Provisioning'), text('location', 'Zone'),
    ],
    metrics: [
      vm('cpu', 'CPU', 'cpu/utilization', 'percent', FRACTION),
      // Compute Engine cannot see inside the VM; this only exists where the Ops Agent runs.
      { ...metric(['instance_id'], 'agent.googleapis.com')('memory', 'Memory used', 'memory/percent_used', 'percent'), filter: 'metric.labels.state="used"' },
      vm('netIn', 'Network in', 'network/received_bytes_count', 'bytes', TOTAL),
      vm('netOut', 'Network out', 'network/sent_bytes_count', 'bytes', TOTAL),
      vm('diskRead', 'Disk read', 'disk/read_bytes_count', 'bytes', TOTAL),
      vm('diskWrite', 'Disk write', 'disk/write_bytes_count', 'bytes', TOTAL),
    ],
    async list(ctx, scope) {
      const vms = await list('compute', 'instances', 'list')(ctx, scope);
      const standard = vms.filter((v) => !customType(last(v.machineType)));
      const types = new Map();
      if (standard.length) {
        const names = [...new Set(standard.map((v) => last(v.machineType)))];
        const zones = [...new Set(standard.map((v) => last(v.zone)))];
        try {
          const found = await list('compute', 'machine-types', 'list', `--zones=${zones.join(',')}`, `--filter=name=(${names.join(' ')})`)(ctx, scope);
          for (const t of found) types.set(t.name, t);
        } catch (err) {
          if (err.code === 'aborted') throw err;
          ctx.warn(`Could not read machine types, so vCPUs and memory are missing: ${err.message}`);
        }
      }
      return vms.map((v) => {
        const size = last(v.machineType);
        const spec = customType(size) ?? types.get(size);
        return {
          id: String(v.id), name: v.name, location: locationOf(v),
          power: v.status, size, family: vmFamily(size),
          vcpus: spec?.guestCpus ?? null,
          memoryGB: spec ? spec.memoryMb / 1024 : null,
          spot: v.scheduling?.provisioningModel === 'SPOT' || v.scheduling?.preemptible ? 'Spot' : 'Standard',
        };
      });
    },
    summary: (rows) => [
      ['VMs', rows.length],
      ['Running', count(rows, (r) => r.power === 'RUNNING')],
      ['Stopped', count(rows, (r) => r.power === 'TERMINATED')],
      ['vCPUs running', sum(rows.filter((r) => r.power === 'RUNNING'), 'vcpus')],
    ],
  },

  disks: {
    label: 'Disks',
    columns: [NAME, state('state', 'State', ['Attached'], ['Unattached']), text('type', 'Type'), num('sizeGB', 'Size (GB)'), text('attachedTo', 'Attached to'), LOCATION],
    metrics: [],
    list: async (ctx, scope) =>
      (await list('compute', 'disks', 'list')(ctx, scope)).map((d) => ({
        id: String(d.id), name: d.name, location: locationOf(d),
        state: d.users?.length ? 'Attached' : 'Unattached',
        type: last(d.type), sizeGB: Number(d.sizeGb),
        attachedTo: d.users?.map(last).join(', ') || null,
      })),
    summary: (rows) => {
      const loose = rows.filter((r) => r.state === 'Unattached');
      return [
        ['Disks', rows.length], ['Total size (GB)', sum(rows, 'sizeGB')],
        ['Unattached', loose.length], ['Unattached size (GB)', sum(loose, 'sizeGB')],
      ];
    },
  },

  sql: {
    label: 'Cloud SQL',
    columns: [
      NAME, state('state', 'State', ['RUNNABLE'], ['SUSPENDED', 'FAILED']), text('size', 'Tier'), text('edition', 'Edition'),
      text('engine', 'Engine'), num('sizeGB', 'Storage (GB)'), text('ha', 'Availability'), LOCATION,
    ],
    metrics: [
      sql('cpu', 'CPU', 'cpu/utilization', 'percent', FRACTION),
      sql('memory', 'Memory used', 'memory/utilization', 'percent', FRACTION),
      sql('disk', 'Storage used', 'disk/utilization', 'percent', FRACTION),
    ],
    list: async (ctx, scope) =>
      (await list('sql', 'instances', 'list')(ctx, scope)).map((d) => ({
        id: `${d.project ?? scope.project}:${d.name}`, name: d.name, location: d.region,
        // An instance someone stopped still says RUNNABLE.
        state: d.settings?.activationPolicy === 'NEVER' ? 'STOPPED' : d.state,
        size: d.settings?.tier, edition: d.settings?.edition ?? null, engine: d.databaseVersion,
        sizeGB: Number(d.settings?.dataDiskSizeGb) || null,
        ha: d.settings?.availabilityType ?? null,
      })),
    summary: (rows) => [
      ['Instances', rows.length], ['Storage (GB)', sum(rows, 'sizeGB')], ['Single zone', count(rows, (r) => r.ha === 'ZONAL')],
    ],
  },

  run: {
    label: 'Cloud Run services',
    columns: [NAME, state('state', 'Ready', ['Yes'], ['No']), text('cpu', 'CPU limit'), text('memoryLimit', 'Memory limit'), text('url', 'URL'), LOCATION],
    metrics: [
      run_('requests', 'Requests', 'request_count', 'count', TOTAL),
      run_('errors', 'Server errors (5xx)', 'request_count', 'count', { ...TOTAL, filter: 'metric.labels.response_code_class="5xx"' }),
    ],
    list: async (ctx, scope) =>
      (await list('run', 'services', 'list')(ctx, scope)).map((s) => {
        const location = s.metadata.labels?.['cloud.googleapis.com/location'] ?? null;
        const ready = s.status?.conditions?.find((c) => c.type === 'Ready')?.status;
        const limits = s.spec?.template?.spec?.containers?.[0]?.resources?.limits;
        return {
          id: `${location}/${s.metadata.name}`, name: s.metadata.name, location,
          state: { True: 'Yes', False: 'No' }[ready] ?? 'Unknown',
          cpu: limits?.cpu ?? null, memoryLimit: limits?.memory ?? null, url: s.status?.url ?? null,
        };
      }),
    summary: (rows) => [['Services', rows.length], ['Not ready', count(rows, (r) => r.state === 'No')]],
  },

  k8s: {
    label: 'GKE clusters',
    columns: [NAME, state('state', 'Status', ['RUNNING'], ['ERROR', 'DEGRADED']), text('mode', 'Mode'), text('version', 'Kubernetes'), num('nodes', 'Nodes'), text('sizes', 'Node types'), LOCATION],
    metrics: [
      node('cpu', 'Node CPU', 'cpu/allocatable_utilization', 'percent', FRACTION),
      node('memory', 'Node memory', 'memory/allocatable_utilization', 'percent', { ...FRACTION, filter: 'metric.labels.memory_type="non-evictable"' }),
    ],
    list: async (ctx, scope) =>
      (await list('container', 'clusters', 'list')(ctx, scope)).map((c) => ({
        id: `${c.location}/${c.name}`, name: c.name, location: c.location,
        state: c.status, mode: c.autopilot?.enabled ? 'Autopilot' : 'Standard',
        version: c.currentMasterVersion, nodes: c.currentNodeCount ?? 0,
        sizes: [...new Set((c.nodePools ?? []).map((p) => p.config?.machineType).filter(Boolean))].join(', '),
      })),
    summary: (rows) => [['Clusters', rows.length], ['Nodes', sum(rows, 'nodes')]],
  },

  storage: {
    label: 'Storage buckets',
    columns: [NAME, text('storageClass', 'Default class'), state('publicAccess', 'Public access prevention', ['enforced']), LOCATION],
    metrics: [metric(['bucket_name'], 'storage.googleapis.com')('used', 'Used capacity', 'storage/v2/total_bytes', 'bytes', { stat: 'latest' })],
    list: async (ctx, scope) =>
      (await list('storage', 'buckets', 'list')(ctx, scope)).map((b) => ({
        id: b.name, name: b.name, location: b.location,
        storageClass: b.default_storage_class ?? null, publicAccess: b.public_access_prevention ?? 'inherited',
      })),
    summary: (rows) => [['Buckets', rows.length], ['Prevention not enforced', count(rows, (r) => r.publicAccess !== 'enforced')]],
  },

  ips: {
    label: 'Reserved IPs',
    columns: [NAME, state('state', 'State', ['In use'], ['Unused']), text('address', 'Address'), text('type', 'Type'), text('usedBy', 'Used by'), LOCATION],
    metrics: [],
    list: async (ctx, scope) =>
      (await list('compute', 'addresses', 'list')(ctx, scope)).map((a) => ({
        id: String(a.id), name: a.name, location: locationOf(a),
        state: { IN_USE: 'In use', RESERVED: 'Unused' }[a.status] ?? a.status,
        address: a.address, type: a.addressType ?? 'EXTERNAL', usedBy: a.users?.map(last).join(', ') || null,
      })),
    summary: (rows) => [['Reserved IPs', rows.length], ['Unused', count(rows, (r) => r.state === 'Unused')]],
  },
};

/** One request covers every row in the project. Percentages also need a second one for their peak. */
export function seriesUrl(spec, project, range, peak, now) {
  const { start, end } = timeWindow(range, now);
  const q = new URLSearchParams({
    filter: [`metric.type="${spec.metric}"`, spec.filter].filter(Boolean).join(' AND '),
    'interval.startTime': start,
    'interval.endTime': end,
    'aggregation.alignmentPeriod': `${range.step}s`,
    'aggregation.perSeriesAligner': peak ? 'ALIGN_MAX' : spec.stat === 'total' ? 'ALIGN_SUM' : 'ALIGN_MEAN',
    // Percentages average across a cluster's nodes; bytes and counts add up across disks, classes, etc.
    'aggregation.crossSeriesReducer': peak ? 'REDUCE_MAX' : spec.unit === 'percent' ? 'REDUCE_MEAN' : 'REDUCE_SUM',
    pageSize: '10000',
  });
  for (const label of spec.by) q.append('aggregation.groupByFields', `resource.labels.${label}`);
  return `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries?${q}`;
}

/** Turns timeSeries into row ID -> [time, value][], oldest first (the API is newest first). */
export function readSeries(spec, series) {
  return new Map(series.map((s) => [
    spec.by.map((label) => s.resource?.labels?.[label]).join('/'),
    s.points.map((p) => [p.interval.endTime, Number(p.value.doubleValue ?? p.value.int64Value) * (spec.scale ?? 1)]).reverse(),
  ]));
}

const PYTHON = '../platform/bundledpython/python.exe';
export default {
  key: 'gcp',
  label: 'Google Cloud',
  tool: {
    name: 'Google Cloud CLI',
    command: 'gcloud',
    windows: [{ marker: 'gcloud.cmd', python: PYTHON, args: ['-X', 'utf8', '-S', '{dir}../lib/gcloud.py'] }],
    windowsDirs: ['Google/Cloud SDK/google-cloud-sdk/bin'],
    jsonArgs: ['--format=json'],
    // Never offer to switch an API on: this tool only reads.
    env: { CLOUDSDK_CORE_DISABLE_PROMPTS: '1', CLOUDSDK_CORE_SHOULD_PROMPT_TO_ENABLE_API: 'false' },
    loginError: /gcloud auth (application-default )?login|active account|reauthenticat|refreshing your current auth/i,
  },
  help: {
    missing: 'Install it with "winget install Google.CloudSDK" (or see https://cloud.google.com/sdk/docs/install), then restart this server from a new terminal.',
    login: 'Run "gcloud auth login" in a terminal, then load again.',
  },
  scope: [{
    key: 'project', label: 'Project ID', placeholder: 'my-project-123456', required: true,
    pattern: /^([a-z][a-z0-9.-]*:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/, error: 'Project ID must be the ID (like my-project-123456), not the name or number.',
  }],
  suggest: async ({ run }) => ({ project: ((await run(['projects', 'list'])) ?? []).map((p) => ({ value: p.projectId, label: p.name })) }),
  resources: RESOURCES,
  batch: 5000,
  validRow: (resource, { id }) => /^[\w.:/-]{1,255}$/.test(id),
  async metrics({ run, fetchJson }, resource, { project }, range, rows) {
    // gcloud has no command for reading metrics, so call the API with its login.
    const token = await run(['auth', 'print-access-token'], { text: true });
    const read = async (spec, peak) => {
      const series = [];
      const url = seriesUrl(spec, project, range, peak);
      for (let page = ''; page !== undefined; ) {
        const body = await fetchJson(page ? `${url}&pageToken=${encodeURIComponent(page)}` : url, token);
        series.push(...(body.timeSeries ?? []));
        page = body.nextPageToken || undefined;
      }
      return readSeries(spec, series);
    };
    const columns = await Promise.all(resource.metrics.map(async (spec) => {
      const [main, peak] = await Promise.all([read(spec, false), spec.unit === 'percent' ? read(spec, true) : new Map()]);
      return [spec, main, peak];
    }));
    return Object.fromEntries(rows.map(({ id }) => [
      id,
      Object.fromEntries(columns.map(([spec, main, peak]) => [spec.key, summarize(spec, main.get(id) ?? [], (peak.get(id) ?? []).map(([, v]) => v))])),
    ]));
  },
};
