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
import { command, finishWork, startWork } from '../src/state/work.ts';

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
      api: 'chat-completions', tokenField: 'max_tokens', reasoningEffort: null,
      pricing: { kind: 'metered', inputUsdPerMillion: 1, outputUsdPerMillion: 2 } },
    grants: { files: true, fetchHosts: ['research.example'], execution: 'ssh', experimentEvidence: false, canvasFiles: ['canvas.html'], publish: false },
  });
  const serialized = JSON.stringify(record);
  for (const secret of [stateDir, '/private/read/root', '/private/keys/id', '/private/keys/known_hosts',
    'private-key-path', '/v1/private-key-path']) assert.equal(serialized.includes(secret), false, secret);
});

test('audit reports per-attempt due time and start delay, including legacy events', t => {
  const { store } = setup(t);
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  command(store, 'local', { type: 'message', text: 'retry audit task' }, 'audit-retry');
  now = 2_000;
  const first = startWork(store)!;
  assert.equal(first.attempts, 1);
  now = 3_000;
  assert.equal(finishWork(store, first, 'failed', 'retry this work', null, true), 'queued');
  now = 6_100;
  const second = startWork(store)!;
  assert.equal(second.attempts, 2);
  const recorded = audit(store, first.id).attempts!;
  assert.deepEqual(recorded.map(({ attempt, due, created, startDelayMs }) => ({ attempt, due, created, startDelayMs })), [
    { attempt: 1, due: 1_000, created: 2_000, startDelayMs: 1_000 },
    { attempt: 2, due: 5_000, created: 6_100, startDelayMs: 1_100 },
  ]);

  // Simulate an older attempt_started event written before due was recorded.
  store.run("UPDATE events SET body=json_remove(body,'$.due') WHERE work=? AND attempt=1", first.id);
  const attempts = audit(store, first.id).attempts!;
  assert.deepEqual(attempts[0], { ...recorded[0], due: null, startDelayMs: null });
  assert.deepEqual(attempts[1], recorded[1]);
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

test('durable retry honors provider backoff without exceeding trial expiry',t=>{
  const {store}=setup(t);let now=1000;t.mock.method(Date,'now',()=>now);
  command(store,'local',{type:'message',text:'research'},'retry-after');const first=startWork(store)!;
  assert.equal(finishWork(store,first,'failed','flex unavailable',null,true,300000),'queued');
  assert.equal(store.one<{due:number}>('SELECT due FROM work WHERE id=?',first.id).due,301000);
  now=301000;const next=startWork(store)!;
  const far=Date.parse(store.config.trialEndsAt!)-now+1;
  assert.equal(finishWork(store,next,'failed','flex unavailable',null,true,far),'failed');
});
