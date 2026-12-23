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

let config = null; // clouds, their fields and options, and time ranges
let data = null; // the loaded option: columns, metrics, rows, ...
let stats = new Map(); // resource id -> { metrics } | { error }; absent while loading
let sort = { key: 'name', dir: 1 };
let current = null; // AbortController of the load in progress

async function request(path, options) {
  const res = await fetch(`/api/${path}`, options);
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.message), { code: body.code });
  return body;
}
const post = (path, body, signal) =>
  request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });

const cloud = () => config.providers.find((p) => p.key === $('cloud').value);
const readScope = () => Object.fromEntries(cloud().scope.map((f) => [f.key, $(`scope-${f.key}`).value.trim()]));

function format(value, unit) {
  if (unit === 'percent') return `${value.toFixed(value < 10 ? 1 : 0)}%`;
  if (unit === 'bytes') {
    const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    const i = value < 1 ? 0 : Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
    return `${(value / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
  }
  if (unit === 'ms') return value < 1000 ? `${value.toFixed(0)} ms` : `${(value / 1000).toFixed(1)} s`;
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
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
    const tone = column.good.includes(value) ? 'good' : column.warn.includes(value) ? 'warning' : '';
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
  return `${m.label} (${m.stat})`;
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
  $('count').textContent = data.rows.length ? `${rows.length} of ${data.rows.length}` : 'Nothing of this kind here';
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
  $('error').textContent = [err.message, config && cloud().help[err.code]].filter(Boolean).join('\n\n');
  $('error').hidden = false;
}

async function loadMetrics(path, scope, range, batch, signal) {
  const loaded = data;
  const queue = visibleRows();
  let done = 0;
  let failed = 0;
  let commandsShown = false;
  const worker = async () => {
    while (queue.length) {
      const rows = queue.splice(0, batch);
      try {
        const res = await post(`metrics/${path}`, { scope, range, rows: rows.map(({ id, capacity, location }) => ({ id, capacity, location })) }, signal);
        if (signal.aborted) return;
        for (const { id } of rows) stats.set(id, { metrics: res.metrics[id] ?? {} });
        if (!commandsShown) {
          commandsShown = true;
          const often = loaded.rows.length > batch ? `, repeated for every ${batch === 1 ? 'row' : `${batch} rows`}` : '';
          $('commands').textContent += `\n\n# metrics${often}:\n${res.commands.join('\n')}`;
        }
      } catch (err) {
        if (signal.aborted) return;
        failed += rows.length;
        for (const { id } of rows) stats.set(id, { error: err.message });
      }
      done += rows.length;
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
  const provider = cloud();
  const [scope, option, range] = [readScope(), $('option').value, $('range').value];
  localStorage.setItem(`scope:${provider.key}`, JSON.stringify(scope));
  history.replaceState(null, '', `#${new URLSearchParams({ cloud: provider.key, ...scope, show: option, range })}`);
  $('error').hidden = $('warnings').hidden = $('results').hidden = true;
  $('status').textContent = `Asking ${provider.label} for ${$('option').selectedOptions[0].text}…`;
  const path = `${provider.key}/${option}`;
  try {
    const found = await request(`resources/${path}?${new URLSearchParams(scope)}`, { signal });
    if (signal.aborted) return;
    data = found;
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
    const failed = data.metrics.length ? await loadMetrics(path, scope, range, provider.batch, signal) : 0;
    if (signal.aborted) return;
    $('status').textContent =
      [data.note, `Updated ${new Date().toLocaleTimeString()}`].filter(Boolean).join(' · ') +
      (failed ? `. Metrics failed for ${failed}; hover over "Failed" to see why.` : '');
  } catch (err) {
    if (signal.aborted) return;
    $('status').textContent = '';
    showError(err);
  }
}

const fill = (select, items) => select.replaceChildren(...items.map((i) => new Option(i.label, i.key)));

/** Shows the chosen cloud's own fields and options. `given` overrides the remembered values. */
function showCloud(given = {}) {
  current?.abort();
  $('error').hidden = $('warnings').hidden = $('results').hidden = true;
  $('status').textContent = '';
  const provider = cloud();
  const saved = JSON.parse(localStorage.getItem(`scope:${provider.key}`) ?? '{}');
  $('scope').replaceChildren(...provider.scope.map((f) => {
    const input = el('input', {
      id: `scope-${f.key}`, value: given[f.key] ?? saved[f.key] ?? '', placeholder: f.placeholder, required: f.required, autocomplete: 'off', spellcheck: false,
    });
    input.setAttribute('list', `list-${f.key}`);
    return el('label', { className: 'field' }, f.label, input, el('datalist', { id: `list-${f.key}` }));
  }));
  fill($('option'), provider.options);

  // Suggestions only: the page works without them, and load() reports any problem.
  request(`suggest/${provider.key}`).then(
    (lists) => {
      if (cloud() !== provider) return;
      for (const [key, items] of Object.entries(lists)) $(`list-${key}`).replaceChildren(...items.map((i) => new Option(i.label ?? i.value, i.value)));
    },
    (err) => cloud() === provider && ['missing', 'login'].includes(err.code) && $('error').hidden && showError(err),
  );
}

const ready = () => cloud().scope.every((f) => !f.required || $(`scope-${f.key}`).value.trim());

async function init() {
  config = await request('providers');
  $('demo').hidden = !config.demo;
  fill($('cloud'), config.providers);
  fill($('range'), config.ranges);

  const hash = Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
  const choose = (select, value) => [...select.options].some((o) => o.value === value) && (select.value = value);
  const linked = 'show' in hash;
  // Links from before there was a choice of cloud have no `cloud`, and mean Azure.
  choose($('cloud'), hash.cloud ?? (linked ? 'azure' : localStorage.getItem('cloud')));
  showCloud(hash);
  choose($('option'), hash.show);
  choose($('range'), hash.range);

  $('form').addEventListener('submit', (e) => {
    e.preventDefault();
    load();
  });
  $('cloud').addEventListener('change', () => {
    localStorage.setItem('cloud', $('cloud').value);
    showCloud();
  });
  const reload = () => ready() && load();
  $('option').addEventListener('change', reload);
  $('range').addEventListener('change', reload);
  $('filter').addEventListener('input', () => data && renderBody());
  if (linked) reload();
}

init().catch(showError);
