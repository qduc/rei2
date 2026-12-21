import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { status } from '../src/state/work.ts';

const now = Date.UTC(2026, 5, 1);
function open(t: { after(fn: () => void): void }, opts: {
  mode?: string; trial?: string; metered?: boolean; limits?: Record<string, number>
} = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-health-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = new Store(configSchema.parse({ stateDir, trialEndsAt: opts.trial ?? '2026-07-01T00:00:00.000Z',
    model: { url: opts.metered ? 'https://provider.example/v1' : 'http://127.0.0.1:12345/v1',
      name: 'test', contextTokens: 1024, maxOutputTokens: 256,
      pricing: opts.metered ? { kind: 'metered', inputUsdPerMillion: 1, outputUsdPerMillion: 1 } : { kind: 'local' } },
    limits: { turnMs: 60_000, requestMs: 90_000, dailyTokens: 10_000, trialTokens: 20_000,
      runMicros: 100_000, dayMicros: 100_000, trialMicros: 200_000, ...opts.limits } }));
  if (opts.mode) store.run('UPDATE operator SET mode=?', opts.mode);
  t.after(() => store.close());
  return store;
}
function work(store: Store, kind: string, state: string, due = now, started: number | null = null) {
  return Number(store.run('INSERT INTO work(kind,prompt,due,created,status,started) VALUES(?,?,?,?,?,?)',
    kind, kind === 'wake' ? 'timer tick' : 'test', due, now, state, started).lastInsertRowid);
}
function charge(store: Store, id: number, created: number, input = 0, output = 0, micros = 0) {
  store.run("INSERT INTO charges(work,created,model,input,output,micros,settled) VALUES(?,?,?,?,?,?,0)", id, created, 'test', input, output, micros);
}

test('healthy idle status exposes empty work and storage usage', t => {
  const store = open(t), result = status(store, now);
  assert.equal(result.trialActive, true);
  assert.equal(result.pending, 0);
  assert.equal(result.active, null);
  assert.deepEqual(result.alerts, []);
  assert.ok(result.storage.usedBytes > 0 && result.storage.limitBytes > result.storage.usedBytes);
  assert.equal(store.storage().usedBytes, result.storage.usedBytes);
});

test('active trial reports overdue queued wake and its reason; pause suppresses queue overdue', t => {
  const store = open(t); work(store, 'wake', 'queued', now - 60_001);
  const result = status(store, now);
  assert.equal(result.next?.wakeReason, 'timer tick');
  assert.ok(result.alerts.includes('queue_overdue'));
  const paused = open(t, { mode: 'paused' }); work(paused, 'wake', 'queued', now - 90_000);
  assert.ok(!status(paused, now).alerts.includes('queue_overdue'));
  paused.run("UPDATE operator SET mode='ready',changed=?", now);
  assert.ok(!status(paused, now + 1000).alerts.includes('queue_overdue'));
  assert.ok(status(paused, now + 60_001).alerts.includes('queue_overdue'));
});

for (const kind of ['surface', 'message']) {
  test(`a queued ${kind} gets a minute to start after a long turn finishes`, t => {
    const store = open(t);
    const running = work(store, 'message', 'running', now - 120_000, now - 120_000);
    const queued = work(store, kind, 'queued', now - 90_000);
    if (kind === 'surface') store.run('UPDATE work SET parent=? WHERE id=?', running, queued);
    assert.ok(!status(store, now).alerts.includes('queue_overdue'));
    store.run("UPDATE work SET status='completed',finished=? WHERE id=?", now, running);
    assert.ok(!status(store, now).alerts.includes('queue_overdue'));
    assert.ok(!status(store, now + 60_000).alerts.includes('queue_overdue'));
    assert.ok(status(store, now + 60_001).alerts.includes('queue_overdue'));
  });
}

test('a child waiting on a scheduled retry neither triggers nor masks an overdue alert', t => {
  const store = open(t);
  const retry = work(store, 'message', 'queued', now + 120_000);
  const child = work(store, 'surface', 'queued', now - 90_000);
  store.run('UPDATE work SET parent=? WHERE id=?', retry, child);
  assert.ok(!status(store, now).alerts.includes('queue_overdue'));
  assert.ok(!status(store, now + 60_000).alerts.includes('queue_overdue'));

  work(store, 'message', 'queued', now - 60_001);
  assert.ok(status(store, now).alerts.includes('queue_overdue'));
});

test('stale running turn is surfaced', t => {
  const store = open(t); work(store, 'message', 'running', now, now - 90_001);
  assert.ok(status(store, now).alerts.includes('turn_overdue'));
});

test('unsettled usage is tolerated while recent, then alerted when overdue', t => {
  const store = open(t), id = work(store, 'message', 'running', now, now);
  charge(store, id, now);
  assert.ok(!status(store, now).alerts.includes('unsettled_usage'));
  store.run('UPDATE charges SET created=?', now - 120_001);
  assert.ok(status(store, now).alerts.includes('unsettled_usage'));
});

test('token threshold alerts; zero priced local use never produces spend alert', t => {
  const store = open(t), id = work(store, 'message', 'completed');
  charge(store, id, now, 18_000, 0);
  assert.ok(status(store, now).alerts.includes('tokens_low'));
  assert.ok(!status(store, now).alerts.includes('spend_low'));
  const metered = open(t, { metered: true, limits: { runMicros: 0, dayMicros: 0, trialMicros: 0 } });
  const mid = work(metered, 'message', 'completed'); charge(metered, mid, now, 1, 1, 1);
  assert.ok(status(metered, now).alerts.includes('spend_low'));
});

test('expired trial with pending work reports trial expiration', t => {
  const store = open(t, { trial: '2026-05-31T00:00:00.000Z' });
  work(store, 'message', 'queued');
  const result = status(store, now);
  assert.equal(result.trialActive, false);
  assert.ok(result.alerts.includes('trial_expired'));
});
