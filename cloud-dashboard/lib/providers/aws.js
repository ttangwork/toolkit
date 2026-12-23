import { CliError } from '../cli.js';
import { summarize, timeWindow, usedPercent } from '../metrics.js';
import { NAME, chunk, count, num, state, sum, text } from '../table.js';

const REGION = text('region', 'Region');
const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/;
const nameTag = (r) => r.Tags?.find((t) => t.Key === 'Name')?.Value;
// Row IDs are "<region>/<identifier>", which is all CloudWatch needs.
const base = (region, id, name = id) => ({ id: `${region}/${id}`, name, region });

const profileArgs = ({ profile }) => (profile ? ['--profile', profile] : []);

async function regionsOf(run, scope) {
  if (scope.region.trim().toLowerCase() !== 'all') return [...new Set(scope.region.split(',').map((r) => r.trim()).filter(Boolean))];
  const found = await run(['ec2', 'describe-regions', '--region', 'us-east-1', ...profileArgs(scope)]);
  return found.Regions.map((r) => r.RegionName);
}

// A region failing (AWS reports ones you have not enabled as bad credentials) is a warning, unless all do.
const perRegion = (fn) => async ({ run, warn }, scope) => {
  const regions = await regionsOf(run, scope);
  const errors = [];
  const lists = await Promise.all(
    regions.map(async (region) => {
      const aws = (...args) => run([...args, '--region', region, ...profileArgs(scope)]);
      try {
        return await fn(aws, region, (message) => warn(`${region}: ${message}`));
      } catch (err) {
        if (!(err instanceof CliError) || ['aborted', 'missing'].includes(err.code)) throw err;
        errors.push([region, err]);
        return [];
      }
    }),
  );
  if (errors.length === regions.length) throw errors[0][1];
  for (const [region, err] of errors) warn(`${region} was skipped: ${err.message}`);
  return lists.flat();
};

const EC2_FAMILIES = [
  [/^mac/, 'Mac'], [/^hpc/, 'High performance'], [/^(p|g|trn|inf|dl|vt|f)\d/, 'Accelerated (GPU etc.)'], [/^t\d/, 'Burstable'],
  [/^(m|a)\d/, 'General purpose'], [/^c\d/, 'Compute optimized'], [/^(r|x|z|u)/, 'Memory optimized'], [/^(i|d|h)/, 'Storage optimized'],
];
export const ec2Family = (type = '') => EC2_FAMILIES.find(([re]) => re.test(type))?.[1] ?? null;

const metric = (ns, dim) => (key, label, name, unit, extra = {}) => ({ key, label, ns, dim, metric: name, unit, ...extra });
const ec2 = metric('AWS/EC2', 'InstanceId');
const rds = metric('AWS/RDS', 'DBInstanceIdentifier');
const lambda = metric('AWS/Lambda', 'FunctionName');
const s3 = metric('AWS/S3', 'BucketName');
const TOTAL = { stat: 'total' };

const RESOURCES = {
  vms: {
    label: 'EC2 instances',
    columns: [
      NAME, state('power', 'State', ['running']), text('size', 'Type'), text('family', 'Compute tier'), num('vcpus', 'vCPUs'),
      num('memoryGB', 'Memory (GB)'), text('os', 'Platform'), text('instanceId', 'Instance ID'), text('zone', 'Zone'),
    ],
    metrics: [
      ec2('cpu', 'CPU', 'CPUUtilization', 'percent'),
      // EC2 cannot see inside the VM; this only exists where the CloudWatch agent publishes it.
      { ...ec2('memory', 'Memory used', 'mem_used_percent', 'percent'), ns: 'CWAgent' },
      ec2('netIn', 'Network in', 'NetworkIn', 'bytes', TOTAL),
      ec2('netOut', 'Network out', 'NetworkOut', 'bytes', TOTAL),
      ec2('diskRead', 'Disk read (EBS)', 'EBSReadBytes', 'bytes', TOTAL),
      ec2('diskWrite', 'Disk write (EBS)', 'EBSWriteBytes', 'bytes', TOTAL),
    ],
    list: perRegion(async (aws, region, warn) => {
      const found = ((await aws('ec2', 'describe-instances'))?.Reservations ?? []).flatMap((r) => r.Instances);
      const types = new Map();
      try {
        for (const names of chunk([...new Set(found.map((i) => i.InstanceType))], 100)) {
          for (const t of (await aws('ec2', 'describe-instance-types', '--instance-types', ...names)).InstanceTypes) types.set(t.InstanceType, t);
        }
      } catch (err) {
        if (err.code === 'aborted') throw err;
        warn(`could not read instance types, so vCPUs and memory are missing: ${err.message}`);
      }
      return found.map((i) => {
        const type = types.get(i.InstanceType);
        const cpu = i.CpuOptions;
        return {
          ...base(region, i.InstanceId, nameTag(i) || i.InstanceId),
          power: i.State?.Name ?? 'unknown',
          size: i.InstanceType,
          family: ec2Family(i.InstanceType),
          vcpus: cpu?.CoreCount ? cpu.CoreCount * (cpu.ThreadsPerCore ?? 1) : type?.VCpuInfo?.DefaultVCpus ?? null,
          memoryGB: type ? type.MemoryInfo.SizeInMiB / 1024 : null,
          os: i.PlatformDetails ?? i.Platform ?? null,
          instanceId: i.InstanceId,
          zone: i.Placement?.AvailabilityZone ?? region,
        };
      });
    }),
    summary: (rows) => [
      ['Instances', rows.length],
      ['Running', count(rows, (r) => r.power === 'running')],
      ['Stopped', count(rows, (r) => r.power === 'stopped')],
      ['vCPUs running', sum(rows.filter((r) => r.power === 'running'), 'vcpus')],
    ],
  },

  disks: {
    label: 'EBS volumes',
    columns: [
      NAME, state('state', 'State', ['Attached'], ['Unattached']), text('type', 'Type'), num('sizeGB', 'Size (GB)'), num('iops', 'IOPS'),
      text('attachedTo', 'Attached to'), text('zone', 'Zone'),
    ],
    metrics: [],
    list: perRegion(async (aws, region) =>
      ((await aws('ec2', 'describe-volumes'))?.Volumes ?? []).map((v) => ({
        ...base(region, v.VolumeId, nameTag(v) || v.VolumeId),
        state: { 'in-use': 'Attached', available: 'Unattached' }[v.State] ?? v.State,
        type: v.VolumeType,
        sizeGB: v.Size,
        iops: v.Iops ?? null,
        attachedTo: v.Attachments?.map((a) => a.InstanceId).join(', ') || null,
        zone: v.AvailabilityZone,
      }))),
    summary: (rows) => {
      const loose = rows.filter((r) => r.state === 'Unattached');
      return [
        ['Volumes', rows.length], ['Total size (GB)', sum(rows, 'sizeGB')],
        ['Unattached', loose.length], ['Unattached size (GB)', sum(loose, 'sizeGB')],
      ];
    },
  },

  sql: {
    label: 'RDS databases',
    columns: [
      NAME, state('state', 'Status', ['available'], ['stopped']), text('size', 'Class'), text('engine', 'Engine'),
      num('sizeGB', 'Storage (GB)'), text('multiAz', 'Multi-AZ'), REGION,
    ],
    metrics: [
      rds('cpu', 'CPU', 'CPUUtilization', 'percent'),
      // CloudWatch reports free bytes; the row's `capacity` turns that into % used.
      rds('storage', 'Storage used', 'FreeStorageSpace', 'percent', { free: true }),
      rds('connections', 'Connections', 'DatabaseConnections', 'count'),
    ],
    list: perRegion(async (aws, region) =>
      ((await aws('rds', 'describe-db-instances'))?.DBInstances ?? []).map((d) => ({
        ...base(region, d.DBInstanceIdentifier),
        state: d.DBInstanceStatus,
        size: d.DBInstanceClass,
        engine: [d.Engine, d.EngineVersion].filter(Boolean).join(' '),
        // Aurora storage grows by itself, and is reported as 1 GB.
        sizeGB: d.Engine?.startsWith('aurora') ? null : d.AllocatedStorage,
        capacity: d.Engine?.startsWith('aurora') ? null : d.AllocatedStorage * 1024 ** 3,
        multiAz: d.MultiAZ ? 'Yes' : 'No',
      }))),
    summary: (rows) => [
      ['Databases', rows.length],
      ['Storage (GB)', sum(rows, 'sizeGB')],
      ['Not Multi-AZ', count(rows, (r) => r.multiAz === 'No')],
    ],
  },

  functions: {
    label: 'Lambda functions',
    columns: [NAME, text('runtime', 'Runtime'), num('memoryMB', 'Memory (MB)'), num('timeout', 'Timeout (s)'), text('arch', 'Architecture'), REGION],
    metrics: [
      lambda('invocations', 'Invocations', 'Invocations', 'count', TOTAL),
      lambda('errors', 'Errors', 'Errors', 'count', TOTAL),
      lambda('duration', 'Duration', 'Duration', 'ms'),
    ],
    list: perRegion(async (aws, region) =>
      ((await aws('lambda', 'list-functions'))?.Functions ?? []).map((f) => ({
        ...base(region, f.FunctionName),
        runtime: f.Runtime ?? f.PackageType ?? null,
        memoryMB: f.MemorySize ?? null,
        timeout: f.Timeout ?? null,
        arch: f.Architectures?.join(', ') ?? null,
      }))),
    summary: (rows) => [['Functions', rows.length], ['Runtimes', new Set(rows.map((r) => r.runtime)).size]],
  },

  k8s: {
    label: 'EKS clusters',
    columns: [NAME, state('state', 'Status', ['ACTIVE'], ['FAILED']), text('version', 'Kubernetes'), num('groups', 'Node groups'), num('nodes', 'Nodes wanted'), text('sizes', 'Node types'), REGION],
    metrics: [],
    list: perRegion(async (aws, region) => {
      const names = (await aws('eks', 'list-clusters'))?.clusters ?? [];
      return Promise.all(names.map(async (name) => {
        const [{ cluster }, groups] = await Promise.all([
          aws('eks', 'describe-cluster', '--name', name),
          aws('eks', 'list-nodegroups', '--cluster-name', name).then((r) =>
            Promise.all((r?.nodegroups ?? []).map(async (g) =>
              (await aws('eks', 'describe-nodegroup', '--cluster-name', name, '--nodegroup-name', g)).nodegroup))),
        ]);
        return {
          ...base(region, name),
          state: cluster.status,
          version: cluster.version,
          groups: groups.length,
          nodes: groups.reduce((n, g) => n + (g.scalingConfig?.desiredSize ?? 0), 0),
          sizes: [...new Set(groups.flatMap((g) => g.instanceTypes ?? []))].join(', '),
        };
      }));
    }),
    summary: (rows) => [['Clusters', rows.length], ['Nodes wanted', sum(rows, 'nodes')]],
  },

  storage: {
    label: 'S3 buckets',
    columns: [NAME, text('created', 'Created'), REGION],
    // Published once a day, so always look back a few days.
    metrics: [
      s3('used', 'Size (Standard class)', 'BucketSizeBytes', 'bytes', { stat: 'latest', daily: true, dims: { StorageType: 'StandardStorage' } }),
      s3('objects', 'Objects', 'NumberOfObjects', 'count', { stat: 'latest', daily: true, dims: { StorageType: 'AllStorageTypes' } }),
    ],
    list: perRegion(async (aws, region) =>
      ((await aws('s3api', 'list-buckets', '--bucket-region', region))?.Buckets ?? []).map((b) => ({
        ...base(region, b.Name),
        created: b.CreationDate?.slice(0, 10) ?? null,
      }))),
    summary: (rows) => [['Buckets', rows.length]],
  },

  ips: {
    label: 'Elastic IPs',
    columns: [NAME, state('state', 'State', ['In use'], ['Unassociated']), text('address', 'Address'), text('usedBy', 'Used by'), REGION],
    metrics: [],
    list: perRegion(async (aws, region) =>
      ((await aws('ec2', 'describe-addresses'))?.Addresses ?? []).map((a) => ({
        ...base(region, a.AllocationId ?? a.PublicIp, nameTag(a) || a.PublicIp),
        state: a.AssociationId || a.InstanceId ? 'In use' : 'Unassociated',
        address: a.PublicIp,
        usedBy: a.InstanceId || a.NetworkInterfaceId || null,
      }))),
    summary: (rows) => [['Elastic IPs', rows.length], ['Unassociated', count(rows, (r) => r.state === 'Unassociated')]],
  },
};

const splitId = (id) => [id.slice(0, id.indexOf('/')), id.slice(id.indexOf('/') + 1)];

/** One query per row and metric, plus a second for the peak of each percentage. */
export function metricQueries(resource, names, step) {
  return names.flatMap((name, r) =>
    resource.metrics.flatMap((spec, m) => {
      const query = (id, Stat) => ({
        Id: id,
        MetricStat: {
          Metric: {
            Namespace: spec.ns, MetricName: spec.metric,
            Dimensions: Object.entries({ [spec.dim]: name, ...spec.dims }).map(([Name, Value]) => ({ Name, Value })),
          },
          Period: spec.daily ? 86400 : step, Stat,
        },
      });
      const main = query(`v${r}_${m}`, spec.stat === 'total' ? 'Sum' : 'Average');
      return spec.unit === 'percent' ? [main, query(`p${r}_${m}`, spec.free ? 'Minimum' : 'Maximum')] : [main];
    }));
}

export function readMetrics(resource, rows, results) {
  const byId = new Map();
  // Paged output can repeat an Id, each time with more of its readings.
  for (const r of results) byId.set(r.Id, [...(byId.get(r.Id) ?? []), ...r.Timestamps.map((t, i) => [t, r.Values[i]])]);
  return Object.fromEntries(rows.map((row, r) => [
    row.id,
    Object.fromEntries(resource.metrics.map((spec, m) => {
      const read = (kind) => (byId.get(`${kind}${r}_${m}`) ?? [])
        .map(([t, v]) => [t, spec.free ? usedPercent(v, row.capacity) : v])
        .sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
      return [spec.key, summarize(spec, read('v'), read('p').map(([, v]) => v))];
    })),
  ]));
}

const python = ['-X', 'utf8', '-m', 'awscli'];
export default {
  key: 'aws',
  label: 'AWS',
  tool: {
    name: 'AWS CLI',
    command: 'aws',
    // Version 2 is a real program; version 1 from pip is a batch file next to (or below) its Python.
    windows: [
      { marker: 'aws.exe' },
      { marker: 'aws.cmd', python: 'python.exe', args: python },
      { marker: 'aws.cmd', python: '../python.exe', args: python },
    ],
    windowsDirs: ['Amazon/AWSCLIV2'],
    jsonArgs: ['--output', 'json'],
    env: { AWS_PAGER: '', PYTHONUTF8: '1', AWS_CLI_OUTPUT_ENCODING: 'UTF-8' },
    loginError: /locate credentials|aws (sso )?login|ExpiredToken|token (has|is) expired|InvalidClientTokenId|AuthFailure|config profile .* could not be found|SSO session/i,
  },
  help: {
    missing: 'Install it with "winget install Amazon.AWSCLI" (or see https://aws.amazon.com/cli/), then restart this server from a new terminal.',
    login: 'Sign in for this profile ("aws sso login --profile <name>", or "aws configure" for access keys), then load again.',
  },
  scope: [
    { key: 'profile', label: 'Profile', placeholder: 'blank for the default', pattern: /^(?!-)[\w.@+=:/ -]*$/, error: 'That is not a valid profile name.' },
    {
      key: 'region', label: 'Regions', placeholder: 'us-east-1, eu-west-1 or all', required: true,
      pattern: { test: (v) => v.trim().toLowerCase() === 'all' || v.split(',').every((r) => REGION_RE.test(r.trim())) },
      error: 'Regions must be names like us-east-1, separated by commas, or "all".',
    },
  ],
  suggest: async ({ run }) => ({
    profile: (await run(['configure', 'list-profiles'], { text: true })).split(/\r?\n/).filter(Boolean).map((value) => ({ value })),
  }),
  // A profile name does not say which account it is, so show that.
  async note({ run }, scope) {
    return `Account ${(await run(['sts', 'get-caller-identity', '--region', scope.region.includes('-') ? scope.region.split(',')[0].trim() : 'us-east-1', ...profileArgs(scope)])).Account}`;
  },
  resources: RESOURCES,
  // Queries travel on the command line, which Windows caps at 32k characters.
  batch: 10,
  validRow: (resource, { id }) => {
    const [region, name] = splitId(id);
    return REGION_RE.test(region) && /^[\w.-]{1,255}$/.test(name);
  },
  async metrics({ run }, resource, scope, range, rows) {
    const { start, end } = timeWindow(resource.metrics.some((m) => m.daily) ? { hours: 96 } : range);
    const parts = Object.values(Object.groupBy(rows, (r) => splitId(r.id)[0])).map(async (group) => {
      const queries = metricQueries(resource, group.map((r) => splitId(r.id)[1]), range.step);
      const out = await run([
        'cloudwatch', 'get-metric-data', '--start-time', start, '--end-time', end,
        '--metric-data-queries', JSON.stringify(queries), '--region', splitId(group[0].id)[0], ...profileArgs(scope),
      ]);
      return readMetrics(resource, group, out?.MetricDataResults ?? []);
    });
    return Object.assign({}, ...(await Promise.all(parts)));
  },
};
