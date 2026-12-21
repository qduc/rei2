import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { InputError, PolicyError } from '../src/errors.ts';
import { spend, reserveAttempt } from '../src/state/ledger.ts';
import { Store } from '../src/state/db.ts';
import { audit, reconcile } from '../src/state/audit.ts';
import { command, startWork } from '../src/state/work.ts';

function setup(t: { after(fn: () => void): void }) {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-audit-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = configSchema.parse({
    stateDir,
    model: { url: 'https://provider.example/v1/private-key-path', name: 'metered-test',
      contextTokens: 2048, maxOutputTokens: 512,
      pricing: { kind: 'metered', inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    readRoot: '/private/read/root', fetchHosts: ['research.example'],
    execution: { kind: 'ssh', host: 'worker.example', user: 'rei', identity: '/private/keys/id', knownHosts: '/private/keys/known_hosts' },
    http: { origin: 'https://service.example', frameOrigin: 'https://frame.example', canvasFiles: ['canvas.html'] },
    limits: { maxModelCalls: 8, dailyTokens: 10_000, trialTokens: 20_000,
      runMicros: 10_000, dayMicros: 10_000, trialMicros: 20_000 },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
  const store = new Store(config);
  store.acquireWorker();
  t.after(() => store.close());
  return { config, store, stateDir };
}

test('startWork records attempt policy and grants without local paths or endpoint paths', t => {
  const { store, stateDir } = setup(t);
  command(store, 'local', { type: 'message', text: 'research task' }, 'audit-attempt');
  const work = startWork(store)!;
  const record = audit(store, work.id);
  const attempts = record.attempts!;
  const attempt = attempts[0]!;
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempt.policy, {
    revision: (attempt.policy as { revision: string }).revision,
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    limits: store.config.limits,
    model: { name: 'metered-test', contextTokens: 2048, maxOutputTokens: 512, maxRequestBytes: 128_000,
      pricing: { kind: 'metered', inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    grants: { files: true, fetchHosts: ['research.example'], execution: 'ssh', experimentEvidence: false, canvasFiles: ['canvas.html'], publish: false },
  });
  const serialized = JSON.stringify(record);
  for (const secret of [stateDir, '/private/read/root', '/private/keys/id', '/private/keys/known_hosts',
    'private-key-path', '/v1/private-key-path']) assert.equal(serialized.includes(secret), false, secret);
});

test('reconcile lost usage receipt only with stopped mode and exclusive lease, exactly once', t => {
  const { config, store } = setup(t);
  command(store, 'local', { type: 'message', text: 'metered task' }, 'audit-charge');
  const work = startWork(store)!;
  const charge = reserveAttempt(store, work.id, Date.UTC(2026, 0, 2));
  void charge; // Simulate a provider response whose usage receipt was lost.
  const id = store.one<{ id: number }>('SELECT id FROM charges WHERE work=?', work.id).id;
  const receipt = { inputTokens: 777, outputTokens: 111, micros: 1000, reference: 'provider.receipt:42' };
  const initial = store.one<{ input: number; output: number; micros: number; settled: number }>('SELECT input,output,micros,settled FROM charges WHERE id=?', id);

  const withoutLease = new Store(config);
  try {
    assert.throws(() => reconcile(withoutLease, id, receipt), PolicyError);
  } finally { withoutLease.close(); }
  assert.throws(() => reconcile(store, id, receipt), PolicyError); // Work remains active.
  store.run("UPDATE work SET status='failed',finished=? WHERE id=?", Date.now(), work.id);
  assert.throws(() => reconcile(store, id, receipt), PolicyError); // Operator still ready.
  store.run("UPDATE operator SET mode='stopped',changed=? WHERE singleton=1", Date.now());
  assert.throws(() => reconcile(store, id, { ...receipt, reference: 'bad/path?secret' }), /invalid/i);
  assert.deepEqual(reconcile(store, id, receipt), { charge: id, settled: true, mode: 'stopped' });
  assert.throws(() => reconcile(store, id, receipt), InputError);

  store.close();
  const reopened = new Store(config);
  try {
    const result = audit(reopened, work.id);
    const charges = result.charges!;
    const auditedCharge = charges[0]! as {
      created: number; reviewed: number; reservedInput: number; reservedOutput: number; reservedMicros: number;
    } & Record<string, unknown>;
    assert.deepEqual({ ...auditedCharge }, {
      id, work: work.id, created: auditedCharge.created, model: 'metered-test',
      input: 777, output: 111, micros: 1000, settled: 1,
      reference: 'provider.receipt:42', reviewed: auditedCharge.reviewed,
      reservedInput: initial.input, reservedOutput: initial.output, reservedMicros: initial.micros,
    });
    assert.equal(auditedCharge.reservedInput, initial.input);
    assert.equal(auditedCharge.reservedOutput, initial.output);
    assert.equal(auditedCharge.reservedMicros, initial.micros);
    assert.deepEqual({ ...spend(reopened, work.id, Date.UTC(2026, 0, 2)) }, {
      calls: 1, unsettled: 0, tokens: 888, micros: 1000,
      dayTokens: 888, dayMicros: 1000, runCalls: 1, runMicros: 1000, runTokens: 888,
    });
    assert.equal(reopened.one<{ mode: string }>('SELECT mode FROM operator').mode, 'stopped');
  } finally { reopened.close(); }
});
