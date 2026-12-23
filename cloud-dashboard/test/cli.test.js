import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyError, createLimiter, findTool } from '../lib/cli.js';
import { PROVIDERS } from '../lib/providers/index.js';
import { restList } from '../lib/providers/azure.js';

const { azure, aws, gcp } = PROVIDERS;

test('finds the program behind each CLI on Windows, for every install layout', () => {
  const find = (p, dir, files) => findTool(p.tool, { PATH: dir }, 'win32', (f) => files.includes(f));
  const az = ['-X', 'utf8', '-IBm', 'azure.cli'];
  assert.deepEqual(find(azure, 'C:\\CLI2\\wbin', ['C:\\CLI2\\wbin\\az.cmd', 'C:\\CLI2\\python.exe']), { file: 'C:\\CLI2\\python.exe', prefix: az });
  assert.deepEqual(find(azure, 'C:\\v', ['C:\\v\\az.bat', 'C:\\v\\python.exe']), { file: 'C:\\v\\python.exe', prefix: az });
  assert.deepEqual(find(aws, 'C:\\a', ['C:\\a\\aws.exe']), { file: 'C:\\a\\aws.exe', prefix: [] });
  assert.deepEqual(find(aws, 'C:\\P\\Scripts', ['C:\\P\\Scripts\\aws.cmd', 'C:\\P\\python.exe']), { file: 'C:\\P\\python.exe', prefix: ['-X', 'utf8', '-m', 'awscli'] });
  assert.deepEqual(find(gcp, 'C:\\g\\bin', ['C:\\g\\bin\\gcloud.cmd', 'C:\\g\\platform\\bundledpython\\python.exe']), {
    file: 'C:\\g\\platform\\bundledpython\\python.exe', prefix: ['-X', 'utf8', '-S', 'C:\\g\\lib\\gcloud.py'],
  });
  assert.equal(find(aws, 'C:\\x', []), null);
});

test('finds a CLI on PATH elsewhere', () => {
  assert.deepEqual(findTool(gcp.tool, { PATH: '/a:/b' }, 'linux', (p) => p === '/b/gcloud'), { file: '/b/gcloud', prefix: [] });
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

test('recognises a missing login for each CLI', () => {
  const code = (p, stderr) => classifyError(p.tool, new Error('x'), stderr).code;
  const az = classifyError(azure.tool, new Error('x'), "WARNING: noise\nERROR: Please run 'az login' to setup account.");
  assert.deepEqual([az.code, az.message], ['login', "Please run 'az login' to setup account."]);
  assert.equal(code(azure, 'ERROR: (AuthorizationFailed) no'), 'failed');
  assert.equal(code(aws, 'Unable to locate credentials. You can configure credentials by running "aws configure".'), 'login');
  assert.equal(code(aws, 'The config profile (x) could not be found'), 'login');
  assert.equal(code(aws, 'An error occurred (UnauthorizedOperation) when calling DescribeInstances'), 'failed');
  assert.equal(code(gcp, 'ERROR: (gcloud.compute) You do not currently have an active account selected.'), 'login');
});

test('restList follows nextLink', async () => {
  const pages = { a: { value: [1], nextLink: 'b' }, b: { value: [2] } };
  assert.deepEqual(await restList(async (args) => pages[args.at(-1)], 'a'), [1, 2]);
});
