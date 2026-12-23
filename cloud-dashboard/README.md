# Cloud dashboard

A local web page that runs the Azure, AWS or Google Cloud CLI for you: pick a cloud,
say where to look, pick what to show, and get a sortable table with key metrics.

Needs Node 21+ and the CLI of each cloud you use. There is nothing to `npm install`.

```
npm start        # http://localhost:4280
npm run demo     # same page with made-up data, no cloud account needed
npm test
```

| | Azure | AWS | Google Cloud |
|---|---|---|---|
| Sign in with | `az login` | `aws sso login` or `aws configure` | `gcloud auth login` |
| Where to look | subscription ID | profile, and regions (or `all`) | project ID |
| Access needed | Reader | ReadOnlyAccess | Viewer |

| Show | Metrics |
|---|---|
| VMs / EC2 instances | CPU, memory, network, disk |
| Azure SQL / RDS / Cloud SQL | CPU, plus IO, storage, memory or connections |
| AKS / EKS / GKE | node CPU and memory (not EKS) |
| Storage accounts / S3 / buckets | size, plus object count on S3 |
| App Service plans, Lambda, Cloud Run | load, or calls and errors |
| Disks, IPs | none (flags unattached ones) |

The URL holds every choice, so any view can be bookmarked.

## Notes

- It is read-only and uses your own CLI logins.
- It listens on 127.0.0.1 only and has no login of its own. Don't expose it to a network.
- **Memory on EC2 and Compute Engine** needs an agent in the VM; without one it says "No data".
  EC2 needs the CloudWatch agent on Linux, aggregating by `InstanceId`. Google needs the Ops Agent.
- **AWS charges for reading metrics** (`GetMetricData`, about $0.01 per 1,000 metrics). An EC2
  load asks for 8 per instance, so 100 instances cost a little under a cent.
- **S3 size** covers the Standard storage class only, and is a day or so old. Listing buckets by
  region needs a recent AWS CLI.
- **Google metrics** come from the Monitoring API, using a token from `gcloud`, because `gcloud`
  has no command for them. That API must be enabled in the project.
- **Azure metrics** come from the batch metrics API (up to 50 resources per call, one call per
  region), using a token from `az account get-access-token`. Only the public Azure cloud is
  supported, not Azure Government or Azure China.
- `CLI_CONCURRENCY` sets how many CLI processes run at once (default 4); `PORT` changes the port.
- To add something to show, add an entry to `resources` in `lib/providers/<cloud>.js`.
