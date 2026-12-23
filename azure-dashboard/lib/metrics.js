export const RANGES = {
  '1h': { label: 'Last hour', offset: '1h', interval: '5m' },
  '24h': { label: 'Last 24 hours', offset: '1d', interval: '1h' },
  '7d': { label: 'Last 7 days', offset: '7d', interval: '6h' },
};

export function metricsArgs(resource, id, rangeKey) {
  const needsDay = resource.metrics.some((m) => m.minRange === '24h');
  const range = RANGES[needsDay && rangeKey === '1h' ? '24h' : rangeKey];
  return [
    'monitor', 'metrics', 'list', '--resource', id,
    '--metrics', ...resource.metrics.map((m) => m.metric),
    '--aggregation', 'Average', 'Minimum', 'Maximum', 'Total',
    '--offset', range.offset, '--interval', range.interval,
  ];
}

const isNum = (v) => typeof v === 'number';

/** Boils an `az monitor metrics list` response down to what a table cell needs. */
export function summarizeMetrics(resource, response, capacity) {
  const byName = new Map((response?.value ?? []).map((m) => [m.name?.value?.toLowerCase(), m]));
  const out = {};
  for (const spec of resource.metrics) {
    let points = byName.get(spec.metric.toLowerCase())?.timeseries?.[0]?.data ?? [];
    if (spec.freeOf) {
      if (!(capacity > 0)) {
        out[spec.key] = null;
        continue;
      }
      const used = (free) => (isNum(free) ? Math.min(100, Math.max(0, 100 * (1 - free / capacity))) : null);
      // Least free memory is the peak in use.
      points = points.map((p) => ({ timeStamp: p.timeStamp, average: used(p.average), maximum: used(p.minimum) }));
    }
    const series = points.filter((p) => isNum(p[spec.agg])).map((p) => [p.timeStamp, p[spec.agg]]);
    if (!series.length) {
      out[spec.key] = null;
      continue;
    }
    const values = series.map(([, v]) => v);
    const total = values.reduce((a, b) => a + b, 0);
    const value = spec.stat === 'latest' ? values.at(-1) : spec.agg === 'total' ? total : total / values.length;
    const peaks = points.map((p) => p.maximum).filter(isNum);
    out[spec.key] = {
      value,
      peak: spec.unit === 'percent' && peaks.length ? Math.max(...peaks) : null,
      series,
    };
  }
  return out;
}
