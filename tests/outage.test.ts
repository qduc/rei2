import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { Store } from '../src/state/db.ts';
import { command, startWork } from '../src/state/work.ts';
import { provider } from './helpers/provider.ts';

test('persistent provider outage retries within limits and parks with durable worst-case charges', async t => {
  const base = mkdtempSync(join(tmpdir(), 'rei2-outage-'));
  const stateDir = join(base, 'state');
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const fixture = await provider((_body, _index, response) => {
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'fixture outage' }));
  });
  t.after(() => fixture.close());

  const config = configSchema.parse({
    stateDir,
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: fixture.url, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512,
      pricing: { kind: 'local' } },
    limits: { maxAttempts: 2, maxModelCalls: 8, maxToolCalls: 12,
      trialTokens: 1_000_000, dailyTokens: 1_000_000, turnMs: 30_000, requestMs: 5_000 },
  });
  let store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  const receipt = command(store, 'local', { type: 'message', text: 'Handle this request.' }, 'outage-message');
  assert.ok(receipt.work);

  const firstWork = startWork(store);
  assert.ok(firstWork);
  const firstResult = await executeWork(store, firstWork, new AbortController().signal);
  assert.equal(firstResult.state, 'queued');
  assert.equal(firstWork.attempts, 1);
  assert.equal(fixture.requests.length, 1);
  const firstCharge = store.one<{ input: number; output: number; settled: number }>(
    'SELECT input,output,settled FROM charges WHERE work=?', firstWork.id);
  assert.deepEqual({ ...firstCharge }, { input: 8192, output: 512, settled: 0 });
  const queued = store.one<{ status: string; due: number; attempts: number }>(
    'SELECT status,due,attempts FROM work WHERE id=?', firstWork.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.attempts, 1);
  assert.ok(queued.due > Date.now());

  store.close();
  store = new Store(config);
  store.acquireWorker();
  store.run('UPDATE work SET due=? WHERE id=? AND status=\'queued\'', Date.now() - 1, firstWork.id);
  const secondWork = startWork(store);
  assert.ok(secondWork);
  assert.equal(secondWork.attempts, 2);
  const secondResult = await executeWork(store, secondWork, new AbortController().signal);
  assert.equal(secondResult.state, 'failed');
  assert.match(secondResult.reason ?? '', /503/);
  assert.equal(fixture.requests.length, 2);

  const charges = store.all<{ input: number; output: number; settled: number }>(
    'SELECT input,output,settled FROM charges WHERE work=? ORDER BY id', firstWork.id);
  assert.deepEqual(charges.map(charge => ({ ...charge })), [
    { input: 8192, output: 512, settled: 0 },
    { input: 8192, output: 512, settled: 0 },
  ]);
  assert.equal(store.one<{ attempts: number; status: string }>(
    'SELECT attempts,status FROM work WHERE id=?', firstWork.id).attempts, 2);
  assert.equal(store.one<{ status: string }>('SELECT status FROM work WHERE id=?', firstWork.id).status, 'failed');
  assert.equal(startWork(store), undefined);
  assert.equal(fixture.requests.length, 2);

  store.close();
  store = new Store(config);
  store.acquireWorker();
  assert.equal(startWork(store), undefined);
  assert.equal(store.all('SELECT id FROM charges WHERE work=?', firstWork.id).length, 2);
  assert.equal(fixture.requests.length, 2);
});
