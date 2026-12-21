import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { PolicyError } from '../src/errors.ts';
import { spend, reserveAttempt } from '../src/state/ledger.ts';
import { Store } from '../src/state/db.ts';
import { recover, startWork } from '../src/state/work.ts';

test('pre-dispatch crash keeps the reserved charge and retries the same work', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-predispatch-'));
  const stateDir = join(dir, 'state');
  const config = configSchema.parse({
    stateDir,
    model: { url: 'https://provider.example/v1', name: 'metered-test', contextTokens: 1024,
      maxOutputTokens: 256, pricing: { kind: 'metered', inputUsdPerMillion: 0.001, outputUsdPerMillion: 0.002 } },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    limits: { maxAttempts: 2, maxModelCalls: 1, trialTokens: 20_000, dailyTokens: 10_000,
      trialMicros: 10_000, dayMicros: 10_000, runMicros: 10_000 },
  });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childModule = `
    import { configSchema } from ${JSON.stringify(new URL('../src/config.ts', import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL('../src/state/db.ts', import.meta.url).href)};
    import { command, startWork } from ${JSON.stringify(new URL('../src/state/work.ts', import.meta.url).href)};
    import { reserveAttempt } from ${JSON.stringify(new URL('../src/state/ledger.ts', import.meta.url).href)};
    const config = configSchema.parse(JSON.parse(process.argv[1]));
    const store = new Store(config);
    store.acquireWorker();
    command(store, 'local', { type: 'message', text: 'do the work' }, 'predispatch-crash');
    const work = startWork(store);
    if (!work) throw new Error('work did not start');
    reserveAttempt(store, work.id);
    // Keep the event loop alive until the parent kills this process.
    process.on('message', () => {});
    process.send(work.id);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', childModule, JSON.stringify(config)], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const [workId] = await Promise.race([
    once(child, 'message'),
    exited.then(() => { throw new Error('Child exited before committing its reservation'); }),
  ]);
  assert.equal(typeof workId, 'number');
  child.kill('SIGKILL');
  assert.equal((await exited)[1], 'SIGKILL');

  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  recover(store);
  const work = store.one<{ id: number; status: string; attempts: number; due: number }>(
    'SELECT id,status,attempts,due FROM work WHERE id=?', workId);
  assert.equal(work.status, 'queued');
  assert.equal(work.attempts, 1);
  assert.ok(work.due > Date.now());
  assert.equal(spend(store, workId).unsettled, 1);
  assert.equal(spend(store, workId).runMicros, 2);
  assert.equal(spend(store, workId).runTokens, config.model.contextTokens + config.model.maxOutputTokens);
  assert.equal(spend(store, workId).runCalls, 1);

  // Make the scheduled retry due in this isolated database; its identity and
  // the already committed call count remain unchanged.
  store.run('UPDATE work SET due=0 WHERE id=?', workId);
  const retry = startWork(store);
  assert.equal(retry?.id, workId);
  assert.equal(retry?.attempts, 2);
  assert.throws(() => reserveAttempt(store, workId), (error: unknown) =>
    error instanceof PolicyError && /Model call limit reached/.test(error.message));
  assert.equal(spend(store, workId).runCalls, 1);
  assert.equal(spend(store, workId).unsettled, 1);
  assert.equal(store.all('SELECT id FROM work').length, 1);
});
