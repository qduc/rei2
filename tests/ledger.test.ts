import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { PolicyError, StorageError } from '../src/errors.ts';
import { cost, reserveAttempt, spend } from '../src/state/ledger.ts';
import { Store } from '../src/state/db.ts';

const DAY = 86_400_000;
const day = Date.UTC(2026, 0, 2);

function open(t: { after(fn: () => void): void }, limits: Record<string, number> = {}, trialEndsAt?: string) {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-ledger-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = configSchema.parse({
    stateDir,
    model: { url: 'https://provider.example/v1', name: 'metered-test', contextTokens: 1024,
      maxOutputTokens: 256, pricing: { kind: 'metered', inputUsdPerMillion: 0.001, outputUsdPerMillion: 0.002 } },
    limits: { maxModelCalls: 8, dailyTokens: 10_000, trialTokens: 20_000,
      runMicros: 10_000, dayMicros: 10_000, trialMicros: 20_000, ...limits },
    ...(trialEndsAt ? { trialEndsAt } : {}),
  });
  const store = new Store(config);
  store.run("INSERT INTO work(kind,prompt,due,created,status) VALUES('once','test',0,0,'running')");
  store.acquireWorker();
  t.after(() => store.close());
  return { config, store, work: 1 };
}

test('rounds cost up, reserves the full configured window, then settles the remainder once', t => {
  const { config, store, work } = open(t);
  assert.equal(cost(config.model, 1024, 256), 2);
  const settle = reserveAttempt(store, work, day);
  assert.deepEqual({ ...spend(store, work, day) }, {
    calls: 1, unsettled: 1, tokens: 1280, micros: 2,
    dayTokens: 1280, dayMicros: 2, runCalls: 1, runMicros: 2, runTokens: 1280,
  });
  settle({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
  assert.deepEqual({ ...spend(store, work, day) }, {
    calls: 1, unsettled: 0, tokens: 15, micros: 1,
    dayTokens: 15, dayMicros: 1, runCalls: 1, runMicros: 1, runTokens: 15,
  });
  assert.throws(() => settle({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }), StorageError);
});

test('unsettled receipts persist and count across reopen; UTC day resets while trial totals remain', t => {
  const { config, store, work } = open(t, { dailyTokens: 1500, trialTokens: 2600 });
  reserveAttempt(store, work, day);
  store.close();
  const reopened = new Store(config);
  reopened.acquireWorker();
  t.after(() => reopened.close());
  assert.equal(spend(reopened, work, day + DAY - 1).unsettled, 1);
  assert.equal(spend(reopened, work, day + DAY - 1).dayTokens, 1280);
  const nextDay = day + DAY;
  assert.equal(spend(reopened, work, nextDay).dayTokens, 0);
  reserveAttempt(reopened, work, nextDay);
  assert.equal(spend(reopened, work, nextDay).dayTokens, 1280);
  // The day allowance rolled over, but both unsettled receipts use trial tokens.
  assert.throws(() => reserveAttempt(reopened, work, nextDay), PolicyError);
  assert.equal(spend(reopened, work, nextDay).calls, 2);
});

test('inactive work, call/token caps, and each spend window reject without a debit', async t => {
  for (const mode of ['paused', 'inactive'] as const) {
    await t.test(mode, tt => {
      const { store, work } = open(tt);
      if (mode === 'paused') store.run("UPDATE operator SET mode='paused' WHERE singleton=1");
      else store.run("UPDATE work SET status='completed' WHERE id=?", work);
      assert.throws(() => reserveAttempt(store, work, day), PolicyError);
      assert.equal(spend(store, work, day).calls, 0);
    });
  }
  for (const [label, limits] of [
    ['calls', { maxModelCalls: 1 }], ['daily tokens', { dailyTokens: 1000 }],
    ['trial tokens', { trialTokens: 1000 }], ['run spend', { runMicros: 1 }],
    ['day spend', { dayMicros: 1 }], ['trial spend', { trialMicros: 1 }],
  ] as const) {
    await t.test(label, tt => {
      const { store, work } = open(tt, limits);
      if (label === 'calls') {
        store.run('INSERT INTO charges(work,created,model,input,output,micros,settled) VALUES(?,?,?,?,?,?,1)',
          work, day, 'metered-test', 1, 1, 1);
      }
      assert.throws(() => reserveAttempt(store, work, day), PolicyError);
      assert.equal(spend(store, work, day).calls, label === 'calls' ? 1 : 0);
    });
  }
});

test('settles provider overrun at actual usage and stops service', t => {
  const { store, work } = open(t);
  const settle = reserveAttempt(store, work, day);
  assert.throws(() => settle({ inputTokens: 2048, outputTokens: 300, cachedInputTokens: 0 }), PolicyError);
  assert.deepEqual({ ...store.one<{ mode: string; reason: string }>('SELECT mode,reason FROM operator') },
    { mode: 'stopped', reason: 'Provider exceeded contract' });
  assert.equal(spend(store, work, day).tokens, 2348);
  assert.equal(spend(store, work, day).unsettled, 0);
});

test('only one worker can hold the state lease at a time', t => {
  const { config, store } = open(t);
  const second = new Store(config);
  t.after(() => second.close());
  assert.throws(() => second.acquireWorker(), PolicyError);
  store.close();
  assert.doesNotThrow(() => second.acquireWorker());
});
