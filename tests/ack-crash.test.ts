import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { spend } from '../src/state/ledger.ts';
import { command, getWork, recover } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

test('recovery completes a turn whose terminal event was committed before acknowledgment', { timeout: 30_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-ack-crash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const model = await provider((_body, index) => index === 0
    ? call('schedule_wake', { seconds: 120, reason: 'Check back later' }, 'one-wake')
    : index === 1 ? answer('The exact recovered answer.') : assert.fail(`unexpected request ${index}`));
  t.after(() => model.close());
  const stateDir = join(dir, 'state');
  const config = configSchema.parse({
    stateDir,
    model: { url: model.url, name: 'fixture-model', contextTokens: 4096, maxOutputTokens: 128, pricing: { kind: 'local' } },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    limits: { maxAttempts: 3, maxModelCalls: 8, trialTokens: 100_000, dailyTokens: 100_000 },
  });
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  const initial = new Store(config);
  const receipt = command(initial, 'local', { type: 'message', text: 'Please schedule one wake and then answer.' }, 'ack-crash-case');
  assert.ok(receipt.work);
  const workId = receipt.work;
  initial.close();

  const child = spawn(process.execPath, ['tests/helpers/ack-crash-child.ts', configPath], {
    cwd: process.cwd(), env: { PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  });
  const killed = await exited;
  assert.equal(killed.signal, 'SIGKILL', stderr);
  assert.equal(model.requests.length, 2);

  const reopened = new Store(config);
  t.after(() => reopened.close());
  reopened.acquireWorker();
  const parent = getWork(reopened, workId)!;
  assert.equal(parent.status, 'running');
  assert.equal(parent.attempts, 1);
  assert.equal(reopened.all("SELECT id FROM events WHERE work=? AND type='turn_ended'", workId).length, 1);
  const wakes = () => reopened.all<{ id: number; status: string; attempts: number; due: number }>(
    "SELECT id,status,attempts,due FROM work WHERE parent=? AND kind='wake'", workId);
  const waiting = wakes();
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].status, 'queued');
  assert.equal(waiting[0].attempts, 0);
  assert.ok(waiting[0].due > Date.now());

  // Recovery only needs the durable terminal event, even on another restart.
  for (let i = 0; i < 2; i++) {
    recover(reopened);
    const completed = getWork(reopened, workId)!;
    assert.equal(completed.status, 'completed');
    assert.equal(completed.output, 'The exact recovered answer.');
    assert.equal(completed.attempts, 1);
    assert.deepEqual(wakes(), waiting);
    const actions = reopened.all<{ name: string }>('SELECT name FROM actions WHERE work=?', workId);
    assert.deepEqual(actions.map(a => a.name), ['schedule_wake']);
    assert.equal(spend(reopened, workId).runCalls, 2);
    assert.equal(spend(reopened).unsettled, 0);
    assert.equal(model.requests.length, 2);
  }
});
