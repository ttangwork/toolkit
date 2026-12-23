const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const svg = (tag, attrs) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

const HOT = 80; // percent
const METRIC_REQUESTS = 4;
const GOOD = new Set(['running', 'attached', 'ready', 'in use', 'disabled']);
const WARN = new Set(['stopped', 'unattached', 'unassociated', 'allowed']);
const HELP = {
  az_missing: 'Install it with "winget install Microsoft.AzureCLI" (or see https://aka.ms/installazurecli), then restart this server from a new terminal.',
  login: 'Run "az login" in a terminal, then load again.',
};

let data = null; // the loaded option: columns, metrics, rows, ...
let stats = new Map(); // resource id -> { metrics } | { error }; absent while loading
let sort = { key: 'name', dir: 1 };
let current = null; // AbortController of the load in progress

async function get(path, params = {}, signal) {
  const res = await fetch(`/api/${path}?${new URLSearchParams(params)}`, { signal });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.message), { code: body.code });
  return body;
}

function format(value, unit) {
  if (unit === 'percent') return `${value.toFixed(value < 10 ? 1 : 0)}%`;
  if (unit === 'bytes') {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    const i = value < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
    return `${(value / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
  }
  return String(value);
}

function sparkline(series, spec) {
  const [W, H] = [84, 28];
  const values = series.map(([, v]) => v);
  // Percentages share a 0-100 scale so rows can be compared with each other.
  const max = spec.unit === 'percent' ? 100 : Math.max(...values) || 1;
  const x = (i) => (series.length === 1 ? W / 2 : (i / (series.length - 1)) * W);
  const y = (v) => H - 1 - (Math.min(v, max) / max) * (H - 3);
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'spark', 'aria-hidden': 'true' });
  const cross = svg('path', { class: 'cross', d: '' });
  root.append(
    svg('rect', { width: W, height: H, fill: 'transparent' }),
    svg('path', { class: 'base', d: `M0 ${H - 0.5}H${W}` }),
    cross,
    svg('path', { d: series.map(([, v], i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join('') }),
  );
  root.addEventListener('pointermove', (e) => {
    const box = root.getBoundingClientRect();
    const at = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
    const i = Math.round(at * (series.length - 1));
    cross.setAttribute('d', `M${x(i)} 0V${H}`);
    const tip = $('tip');
    tip.replaceChildren(
      el('strong', { textContent: format(series[i][1], spec.unit) }),
      el('span', { textContent: `${spec.label}, ${new Date(series[i][0]).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` }),
    );
    tip.hidden = false;
    tip.style.left = `${Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)}px`;
    tip.style.top = `${Math.max(8, box.top - tip.offsetHeight - 6)}px`;
  });
  root.addEventListener('pointerleave', () => {
    cross.setAttribute('d', '');
    $('tip').hidden = true;
  });
  return root;
}

function metricCell(spec, stat) {
  const td = el('td', { className: 'num' });
  if (!stat) return el('td', { className: 'num muted', textContent: 'Loading…' });
  if (stat.error) return el('td', { className: 'num muted', textContent: 'Failed', title: stat.error });
  const m = stat.metrics[spec.key];
  if (!m) return el('td', { className: 'num muted', textContent: 'No data' });
  const hot = spec.unit === 'percent' && m.value >= HOT;
  const text = el('div', {}, el('span', { className: hot ? 'hot' : '', textContent: format(m.value, spec.unit) }));
  if (m.peak != null) text.append(el('small', { textContent: `peak ${format(m.peak, spec.unit)}` }));
  td.append(el('div', { className: 'metric' }, text, sparkline(m.series, spec)));
  return td;
}

function cell(column, row) {
  const value = row[column.key];
  if (value == null || value === '') return el('td', { className: `muted${column.type === 'number' ? ' num' : ''}`, textContent: '–' });
  if (column.type === 'state') {
    const s = String(value).toLowerCase();
    const tone = GOOD.has(s) ? 'good' : WARN.has(s) ? 'warning' : '';
    return el('td', {}, el('span', { className: `dot ${tone}` }), String(value));
  }
  if (column.type === 'number') return el('td', { className: 'num', textContent: value.toLocaleString() });
  return el('td', { textContent: value });
}

const sortValue = (row, key) => (key.startsWith('m:') ? stats.get(row.id)?.metrics?.[key.slice(2)]?.value : row[key]) ?? null;

function visibleRows() {
  const q = $('filter').value.trim().toLowerCase();
  const rows = data.rows.filter((r) => !q || data.columns.some((c) => String(r[c.key] ?? '').toLowerCase().includes(q)));
  return rows.sort((a, b) => {
    const [x, y] = [sortValue(a, sort.key), sortValue(b, sort.key)];
    if (x === null || y === null) return (x === null) - (y === null); // blanks last either way
    return sort.dir * (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true }));
  });
}

function metricHeading(m) {
  if (m.stat === 'latest') return `${m.label} (latest)`;
  return `${m.label} (${m.unit === 'percent' ? 'avg' : 'total'})`;
}

function renderHead() {
  const heads = [
    ...data.columns.map((c) => ({ key: c.key, label: c.label, num: c.type === 'number' })),
    ...data.metrics.map((m) => ({ key: `m:${m.key}`, label: metricHeading(m), num: true })),
  ];
  const tr = el('tr');
  for (const h of heads) {
    const active = sort.key === h.key;
    const button = el('button', { type: 'button', textContent: h.label + (active ? (sort.dir > 0 ? ' ↑' : ' ↓') : '') });
    button.dataset.key = h.key;
    button.addEventListener('click', () => {
      sort = { key: h.key, dir: active ? -sort.dir : h.num ? -1 : 1 };
      renderHead();
      renderBody();
      document.querySelector(`th button[data-key="${h.key}"]`).focus();
    });
    const th = el('th', { className: h.num ? 'num' : '', scope: 'col' }, button);
    if (active) th.setAttribute('aria-sort', sort.dir > 0 ? 'ascending' : 'descending');
    tr.append(th);
  }
  document.querySelector('thead').replaceChildren(tr);
}

function renderBody() {
  $('tip').hidden = true;
  const rows = visibleRows();
  document.querySelector('tbody').replaceChildren(
    ...rows.map((row) =>
      el('tr', {}, ...data.columns.map((c) => cell(c, row)), ...data.metrics.map((m) => metricCell(m, stats.get(row.id)))),
    ),
  );
  $('count').textContent = data.rows.length ? `${rows.length} of ${data.rows.length}` : 'Nothing of this kind in the subscription';
}

function renderSummary() {
  const tiles = data.summary.map((s) => [s.label, s.value.toLocaleString()]);
  const hot = data.metrics.filter((m) => m.unit === 'percent');
  if (hot.length) {
    const n = data.rows.filter((r) => hot.some((m) => stats.get(r.id)?.metrics?.[m.key]?.value >= HOT)).length;
    tiles.push([`Averaging ${HOT}%+ on any metric`, stats.size < data.rows.length ? '…' : String(n)]);
  }
  $('summary').replaceChildren(...tiles.map(([k, v]) => el('div', {}, el('dt', { textContent: k }), el('dd', { textContent: v }))));
}

function showError(err) {
  $('error').textContent = [err.message, HELP[err.code]].filter(Boolean).join('\n\n');
  $('error').hidden = false;
}

async function loadMetrics(option, range, signal) {
  const loaded = data;
  const queue = [...visibleRows()];
  let done = 0;
  let failed = 0;
  let commandShown = false;
  const worker = async () => {
    for (let row; (row = queue.shift()); ) {
      const params = { resource: row.id, range };
      const spec = loaded.metrics.find((m) => m.freeOf);
      if (spec && row[spec.freeOf]) params.capacity = row[spec.freeOf];
      try {
        const res = await get(`metrics/${option}`, params, signal);
        if (signal.aborted) return;
        stats.set(row.id, res);
        if (!commandShown) {
          commandShown = true;
          $('commands').textContent += `\n\n# once per row:\n${res.command}`;
        }
      } catch (err) {
        if (signal.aborted) return;
        failed++;
        stats.set(row.id, { error: err.message });
      }
      done++;
      $('status').textContent = `Loading metrics: ${done} of ${loaded.rows.length}`;
      renderSummary();
      renderBody();
    }
  };
  await Promise.all(Array.from({ length: METRIC_REQUESTS }, worker));
  return failed;
}

async function load() {
  current?.abort();
  const { signal } = (current = new AbortController());
  const [subscription, option, range] = [$('sub').value.trim(), $('option').value, $('range').value];
  localStorage.setItem('subscription', subscription);
  history.replaceState(null, '', `#${new URLSearchParams({ sub: subscription, show: option, range })}`);
  $('error').hidden = $('warnings').hidden = $('results').hidden = true;
  $('status').textContent = `Asking Azure for ${$('option').selectedOptions[0].text}…`;
  try {
    data = await get(`resources/${option}`, { subscription }, signal);
    stats = new Map();
    sort = { key: 'name', dir: 1 };
    $('filter').value = '';
    $('warnings').textContent = data.warnings.join('\n');
    $('warnings').hidden = !data.warnings.length;
    $('commands').textContent = data.commands.join('\n');
    renderSummary();
    renderHead();
    renderBody();
    $('results').hidden = false;
    const failed = data.metrics.length ? await loadMetrics(option, range, signal) : 0;
    if (signal.aborted) return;
    $('status').textContent =
      `Updated ${new Date().toLocaleTimeString()}` + (failed ? `. Metrics failed for ${failed}; hover over "Failed" to see why.` : '');
  } catch (err) {
    if (signal.aborted) return;
    $('status').textContent = '';
    showError(err);
  }
}

async function init() {
  const { demo, options, ranges } = await get('options');
  $('demo').hidden = !demo;
  const fill = (select, items) => select.replaceChildren(...items.map((i) => new Option(i.label, i.key)));
  fill($('option'), options);
  fill($('range'), ranges);

  const hash = new URLSearchParams(location.hash.slice(1));
  $('sub').value = hash.get('sub') ?? localStorage.getItem('subscription') ?? '';
  if (options.some((o) => o.key === hash.get('show'))) $('option').value = hash.get('show');
  if (ranges.some((r) => r.key === hash.get('range'))) $('range').value = hash.get('range');

  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    load();
  });
  const reload = () => $('sub').value.trim() && load();
  $('option').addEventListener('change', reload);
  $('range').addEventListener('change', reload);
  $('filter').addEventListener('input', renderBody);

  if (hash.get('sub')) load();
  // Suggestions only: the page works without them, and load() reports any az problem.
  get('subscriptions').then(
    (subs) => $('subs').replaceChildren(...subs.map((s) => new Option(s.name, s.id))),
    (err) => (err.code === 'az_missing' || err.code === 'login') && $('error').hidden && showError(err),
  );
}

init().catch(showError);
