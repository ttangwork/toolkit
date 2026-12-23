// Shared vocabulary for describing tables.
export const text = (key, label) => ({ key, label });
export const num = (key, label) => ({ key, label, type: 'number' });
/** `good` and `warn` are the values that get a green or amber dot. */
export const state = (key, label, good = [], warn = []) => ({ key, label, type: 'state', good, warn });
export const NAME = text('name', 'Name');

export const last = (path) => path?.split('/').pop() || null;
export const sum = (rows, key) => rows.reduce((n, r) => n + (Number(r[key]) || 0), 0);
export const count = (rows, test) => rows.filter(test).length;
export const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
