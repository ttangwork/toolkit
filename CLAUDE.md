# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

A personal toolkit repo. Each tool lives in its own top-level folder with its own README. Currently there is one: `cloud-dashboard/`.

## cloud-dashboard

A local web page that runs the Azure (`az`), AWS (`aws`) or Google Cloud (`gcloud`) CLI on the user's behalf and shows resources plus metrics in a sortable table. Plain Node 21+ ES modules with **no dependencies**: no `npm install`, no build step, no bundler, no lint config. Keep it that way. Use only Node built-ins on the server and vanilla DOM in `public/`.

Run these from `cloud-dashboard/`:

```
npm start                 # http://localhost:4280 (real CLIs, needs logins)
npm run demo              # same UI with fake data, no cloud account
npm test                  # node --test (all files in test/)
node --test test/cli.test.js                        # one file
node --test --test-name-pattern="Azure metrics"     # one test by name
```

Env vars: `PORT` (default 4280) and `CLI_CONCURRENCY` (default 4; `AZ_CONCURRENCY` is still accepted as a legacy alias).

### Architecture

- **`server.js`**: an `http` server bound to 127.0.0.1. It serves the three static files in `public/` and a small JSON API:
  - `GET /api/providers`: describes every cloud (its scope fields, resource options and time ranges) so the UI can build itself.
  - `GET /api/suggest/<cloud>`: dropdown values, e.g. subscriptions.
  - `GET /api/resources/<cloud>/<option>?<scope>`: rows, columns, summary, warnings, plus the CLI commands that ran.
  - `POST /api/metrics/<cloud>/<option>`: metrics for a batch of rows (batch size = `provider.batch`).

  `createServer({ run, fetchJson, demo })` takes its I/O by injection. That is how demo mode and the tests swap in fake CLIs. Each request gets a context (`createContext`) whose `run`/`fetchJson` log every command, which the UI shows to the user. The Host-header and `Sec-Fetch-Site` checks and the strict input validation (`scope[].pattern`, `validRow`) are deliberate security measures: the server acts with the user's cloud credentials. Don't loosen them.
- **`lib/cli.js`**: runs CLIs with `execFile`, **never through a shell**. `findTool` resolves the binary. On Windows it skips `.cmd`/`.bat` wrappers and calls the bundled Python directly, using each provider's `tool.windows` layouts. It also has a concurrency limiter and maps errors to `CliError` codes (`login`, `missing`, `timeout`, `aborted`, ...), which the server turns into HTTP statuses. `fetchJson` (a GET, or a POST when given a body) is used for APIs the CLI can't call efficiently: GCP Monitoring and Azure batch metrics, each with a token from its CLI. Tokens must never reach the page.
- **`lib/providers/<cloud>.js`**: one module per cloud. Its default export is `{ key, label, tool, help, scope, suggest, resources, batch, validRow, metrics, note? }`. Each entry in `resources` is `{ label, columns, metrics, list(ctx, scope), summary(rows) }`. Columns come from the helpers in `lib/table.js` (`text`/`num`/`state`). Each provider also exports pure helpers such as `readMetrics` and `metricsArgs`, which are unit-tested directly. To add something to show, add a `resources` entry. Registration is in `lib/providers/index.js`.
- **`lib/metrics.js`**: the shared time `RANGES` and `summarize()`, which reduces a series to `{ value, peak, series }` per cell. Metric `stat` is `avg` (default), `total` or `latest`. Memory metrics reported as *free* bytes become % used through the row's `capacity`.
- **`lib/demo/<cloud>.js`**: fake CLI output, dispatched on the command's args and shaped like real CLI JSON. **If you add or change a CLI call in a provider, update the matching demo module too.** Otherwise demo mode and the tests in `test/dashboard.test.js` (which run the server over `demoIo`) fail with "Demo has no data for: ...".
- **`public/app.js`**: a vanilla-JS single page. It keeps every choice in the URL so views can be bookmarked, and fetches metrics in batches, with a few in flight at once (`METRIC_REQUESTS`).

### Cloud-specific constraints worth knowing

- Azure metrics skip `az monitor` and call the batch metrics API (`<region>.metrics.monitor.azure.com/.../metrics:getBatch`), up to 50 resources per call (`batch: 50`). It takes a token from `az account get-access-token`, cached per subscription in memory. One call covers a single subscription, region and type, so rows carry their `location`, and the provider groups by it. The endpoint is public-cloud only. AWS batches 10 per call and GCP 5000.
- AWS charges for `GetMetricData`, so don't add metric queries casually.
- Everything is read-only. The Reader, ReadOnlyAccess or Viewer role is enough.
