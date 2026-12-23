import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyError, createLimiter, findAz, restList } from '../lib/az.js';

test('finds the Python behind az on Windows, for both install layouts', () => {
  const find = (dir, files) => findAz({ PATH: dir }, 'win32', (p) => files.includes(p));
  const prefix = ['-X', 'utf8', '-IBm', 'azure.cli'];
  assert.deepEqual(find('C:\\CLI2\\wbin', ['C:\\CLI2\\wbin\\az.cmd', 'C:\\CLI2\\python.exe']), { file: 'C:\\CLI2\\python.exe', prefix });
  assert.deepEqual(find('C:\\v\\Scripts', ['C:\\v\\Scripts\\az.bat', 'C:\\v\\Scripts\\python.exe']), { file: 'C:\\v\\Scripts\\python.exe', prefix });
  assert.equal(find('C:\\x', []), null);
});

test('finds az on PATH elsewhere', () => {
  assert.deepEqual(findAz({ PATH: '/a:/b' }, 'linux', (p) => p === '/b/az'), { file: '/b/az', prefix: [] });
});

test('limiter caps concurrency, survives failures and skips cancelled jobs', async () => {
  const limit = createLimiter(2);
  let active = 0;
  let peak = 0;
  const job = (fail) => async () => {
    peak = Math.max(peak, ++active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    if (fail) throw new Error('boom');
    return 'ok';
  };
  const results = await Promise.allSettled([limit(job()), limit(job(true)), limit(job()), limit(job()), limit(job(), AbortSignal.abort())]);
  assert.equal(peak, 2);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'rejected']);
});

test('recognises a missing login', () => {
  const err = classifyError(new Error('x'), "WARNING: noise\nERROR: Please run 'az login' to setup account.");
  assert.equal(err.code, 'login');
  assert.equal(err.message, "Please run 'az login' to setup account.");
  assert.equal(classifyError(new Error('x'), 'ERROR: (AuthorizationFailed) no').code, 'az_failed');
});

test('restList follows nextLink', async () => {
  const pages = { a: { value: [1], nextLink: 'b' }, b: { value: [2] } };
  assert.deepEqual(await restList(async (args) => pages[args.at(-1)], 'a'), [1, 2]);
});
