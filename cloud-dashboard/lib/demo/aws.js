// Stands in for the AWS CLI with made-up data, shaped like real aws output.
const arg = (args, flag) => args[args.indexOf(flag) + 1];
const TYPES = { 't3.medium': [2, 4], 'm6i.xlarge': [4, 16], 'c6i.2xlarge': [8, 16], 'r6i.2xlarge': [8, 64], 'g5.xlarge': [4, 16] };
const EC2 = [
  ['i-0a1', 'web-01', 'm6i.xlarge', 'running'], ['i-0a2', 'web-02', 'm6i.xlarge', 'running'], ['i-0a3', 'api-01', 'c6i.2xlarge', 'running'],
  ['i-0a4', 'cache-01', 'r6i.2xlarge', 'running'], ['i-0a5', 'bastion', 't3.medium', 'stopped'], ['i-0a6', 'ml-01', 'g5.xlarge', 'running'],
];
const LEVEL = { 'i-0a1': 35, 'i-0a2': 38, 'i-0a3': 84, 'i-0a4': 52, 'i-0a5': 0, 'i-0a6': 71 };
const tags = (Value) => [{ Key: 'Name', Value }];

function metricData(args) {
  const end = Date.parse(arg(args, '--end-time'));
  const start = Date.parse(arg(args, '--start-time'));
  return {
    MetricDataResults: JSON.parse(arg(args, '--metric-data-queries')).map(({ Id, MetricStat: { Metric, Period, Stat } }) => {
      const name = Metric.Dimensions[0].Value;
      const level = LEVEL[name] ?? 20 + (name.length * 7) % 50;
      // Only some instances run the agent that reports memory.
      const none = !level || (Metric.Namespace === 'CWAgent' && name > 'i-0a3');
      const n = none ? 0 : Math.floor((end - start) / 1000 / Period);
      const scale = { Maximum: 1.2, Minimum: 0.9 }[Stat] ?? 1;
      const unit = /Bytes|Network/.test(Metric.MetricName) ? Period * 2e4 : Metric.MetricName === 'FreeStorageSpace' ? 1e9 : 1;
      return {
        Id,
        // CloudWatch answers newest first.
        Timestamps: Array.from({ length: n }, (_, i) => new Date(end - (i + 1) * Period * 1000).toISOString()),
        Values: Array.from({ length: n }, (_, i) => Math.min(level * (1 + 0.2 * Math.sin(i / 2 + name.length)) * scale, 100) * unit),
      };
    }),
  };
}

export default async function demo(args) {
  if (args[0] === 'configure') return 'default\ndemo-prod';
  const region = arg(args, '--region');
  const home = region === 'us-east-1';
  switch (`${args[0]} ${args[1]}`) {
    case 'sts get-caller-identity': return { Account: '000000000000' };
    case 'ec2 describe-regions': return { Regions: [{ RegionName: 'us-east-1' }, { RegionName: 'eu-west-1' }] };
    case 'ec2 describe-instances':
      return {
        Reservations: EC2.filter((_, i) => home || i < 2).map(([id, name, InstanceType, Name]) => ({
          Instances: [{
            InstanceId: home ? id : `${id}e`, InstanceType, State: { Name }, Placement: { AvailabilityZone: `${region}a` },
            Tags: tags(home ? name : `${name}-eu`), PlatformDetails: 'Linux/UNIX',
          }],
        })),
      };
    case 'ec2 describe-instance-types':
      return { InstanceTypes: Object.entries(TYPES).map(([InstanceType, [DefaultVCpus, gb]]) => ({ InstanceType, VCpuInfo: { DefaultVCpus }, MemoryInfo: { SizeInMiB: gb * 1024 } })) };
    case 'ec2 describe-volumes':
      return { Volumes: [['vol-01', 'web-01-root', 50, 'i-0a1'], ['vol-02', 'old-data', 500, null]].map(([VolumeId, n, Size, InstanceId]) => ({
        VolumeId, Size, VolumeType: 'gp3', Iops: 3000, State: InstanceId ? 'in-use' : 'available', AvailabilityZone: `${region}a`,
        Attachments: InstanceId ? [{ InstanceId }] : [], Tags: tags(n),
      })) };
    case 'ec2 describe-addresses':
      return { Addresses: [{ PublicIp: '203.0.113.20', AllocationId: 'eipalloc-01', AssociationId: 'x', InstanceId: 'i-0a1' }, { PublicIp: '203.0.113.21', AllocationId: 'eipalloc-02' }] };
    case 'rds describe-db-instances':
      return { DBInstances: [['orders', 'postgres', '16.4', true, 200], ['reports', 'mysql', '8.0', false, 100]].map(([DBInstanceIdentifier, Engine, EngineVersion, MultiAZ, AllocatedStorage]) => ({
        DBInstanceIdentifier, Engine, EngineVersion, MultiAZ, AllocatedStorage, DBInstanceClass: 'db.r6g.large', DBInstanceStatus: 'available',
      })) };
    case 'lambda list-functions':
      return { Functions: [['resize-images', 'python3.13', 1024], ['send-email', 'nodejs22.x', 256]].map(([FunctionName, Runtime, MemorySize]) => ({ FunctionName, Runtime, MemorySize, Timeout: 30, Architectures: ['arm64'] })) };
    case 'eks list-clusters': return { clusters: ['prod'] };
    case 'eks describe-cluster': return { cluster: { name: 'prod', status: 'ACTIVE', version: '1.33' } };
    case 'eks list-nodegroups': return { nodegroups: ['general'] };
    case 'eks describe-nodegroup': return { nodegroup: { scalingConfig: { desiredSize: 3 }, instanceTypes: ['m6i.xlarge'] } };
    case 's3api list-buckets': return { Buckets: ['demo-assets', 'demo-logs'].map((n) => ({ Name: `${n}-${region}`, CreationDate: '2025-02-03T10:00:00+00:00' })) };
    case 'cloudwatch get-metric-data': return metricData(args);
    default: throw new Error(`Demo has no data for: aws ${args.join(' ')}`);
  }
}
