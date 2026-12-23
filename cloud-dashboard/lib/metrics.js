// `step` is the seconds between readings.
export const RANGES = {
  '1h': { label: 'Last hour', hours: 1, step: 300 },
  '24h': { label: 'Last 24 hours', hours: 24, step: 3600 },
  '7d': { label: 'Last 7 days', hours: 168, step: 21600 },
};

export function timeWindow({ hours }, now = Date.now()) {
  const iso = (ms) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
  return { start: iso(now - hours * 3_600_000), end: iso(now) };
}

export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Percent in use, given how much is free. */
export const usedPercent = (free, capacity) =>
  isNum(free) && capacity > 0 ? Math.min(100, Math.max(0, 100 * (1 - free / capacity))) : null;

/**
 * Boils a series down to what a table cell needs.
 * @param spec metric definition: `stat` is 'avg' (default), 'total' or 'latest'
 * @param points [time, value][] in time order; null values are dropped
 * @param peaks the highest reading in each step, if known
 */
export function summarize(spec, points, peaks = []) {
  const series = points.filter(([, v]) => isNum(v));
  if (!series.length) return null;
  const total = series.reduce((n, [, v]) => n + v, 0);
  const value = spec.stat === 'latest' ? series.at(-1)[1] : spec.stat === 'total' ? total : total / series.length;
  const known = peaks.filter(isNum);
  return { value, peak: known.length ? Math.max(...known) : null, series };
}
