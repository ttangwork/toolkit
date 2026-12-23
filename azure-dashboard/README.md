# Azure dashboard

A local web page that runs the Azure CLI for you: give it a subscription ID, pick
what to show, and get a sortable table with key metrics.

Needs Node 20+ and the [Azure CLI](https://aka.ms/installazurecli). There is nothing to `npm install`.

```
az login
npm start        # http://localhost:4280
npm run demo     # same page with made-up data, no Azure needed
npm test
```

| Option | Metrics |
|---|---|
| VMs | CPU, memory, network, disk throughput |
| App Service plans | CPU, memory |
| SQL databases | CPU, data IO, log IO |
| AKS clusters | node CPU, node memory |
| Storage accounts | used capacity |
| Disks, Public IPs | none (flags unattached ones) |

The URL holds the subscription and option, so any view can be bookmarked.

## Notes

- It is read-only, uses your own `az` login, and needs `Reader` on the subscription.
- It listens on 127.0.0.1 only and has no login of its own. Don't expose it to a network.
- Metrics take one `az` call per row, 4 at a time. `AZ_CONCURRENCY` changes that; `PORT` changes the port.
- To add an option, add an entry to `lib/resources.js`. The page builds itself from it.
