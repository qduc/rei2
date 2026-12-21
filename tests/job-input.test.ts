import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema, executionSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { command, startWork } from '../src/state/work.ts';
import { jobSchema, runJob } from '../src/tools/jobs.ts';
import { researchTools } from '../src/tools/research.ts';
import { executeWork } from '../src/worker.ts';
import { answer, call, provider } from './helpers/provider.ts';

function fixture(t: { after(fn: () => void): void }, providerUrl: string, execution?: unknown) {
  const base = mkdtempSync(join(tmpdir(), 'rei2-job-input-'));
  const config = configSchema.parse({
    stateDir: join(base, 'state'), trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: providerUrl, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512,
      pricing: { kind: 'local' } },
    limits: { minWakeSeconds: 1, turnMs: 30_000, requestMs: 5_000 },
    ...(execution ? { execution } : {}),
  });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return config;
}

test('execution evidence option defaults off for docker and ssh', () => {
  const docker = executionSchema.parse({ kind: 'docker', socket: '/run/docker.sock' });
  const ssh = executionSchema.parse({ kind: 'ssh', host: 'runner.example', user: 'rei2',
    identity: '/keys/id_ed25519', knownHosts: '/keys/known_hosts' });
  assert.equal(docker.kind, 'docker');
  assert.equal(docker.allowEvidence, undefined);
  assert.equal(ssh.kind, 'ssh');
  assert.equal(ssh.allowEvidence, undefined);
  assert.equal(executionSchema.parse({ kind: 'docker', socket: '/run/docker.sock', allowEvidence: true }).allowEvidence, true);
  assert.equal(executionSchema.parse({ kind: 'ssh', host: 'runner.example', user: 'rei2',
    identity: '/keys/id_ed25519', knownHosts: '/keys/known_hosts', allowEvidence: false }).allowEvidence, false);
});

test('experiment accepts evidence IDs only when enabled', t => {
  const url = 'http://127.0.0.1:1/v1/chat/completions';
  const disabledConfig = fixture(t, url, { kind: 'docker', socket: '/no-such-rei2.sock' });
  const disabledStore = new Store(disabledConfig);
  t.after(() => disabledStore.close());
  disabledStore.acquireWorker();
  command(disabledStore, 'local', { type: 'message', text: 'test' });
  const disabledWork = startWork(disabledStore);
  assert.ok(disabledWork);
  const disabledTool = researchTools({ store: disabledStore, work: disabledWork, fault: () => {} }).find(item => item.spec.name === 'experiment');
  assert.ok(disabledTool);
  assert.throws(() => disabledTool.parse({ script: 'cat "$REI_INPUT"', evidenceId: 1 }));
  assert.deepEqual(disabledTool.parse({ script: 'printf ok' }), { script: 'printf ok' });
  assert.throws(() => disabledTool.parse({ python: 'print("ok")', evidenceId: 1 }));

  const enabledConfig = fixture(t, url, { kind: 'docker', socket: '/no-such-rei2.sock', allowEvidence: true });
  const enabledStore = new Store(enabledConfig);
  t.after(() => enabledStore.close());
  enabledStore.acquireWorker();
  command(enabledStore, 'local', { type: 'message', text: 'test' });
  const enabledWork = startWork(enabledStore);
  assert.ok(enabledWork);
  const enabledTool = researchTools({ store: enabledStore, work: enabledWork, fault: () => {} }).find(item => item.spec.name === 'experiment');
  assert.ok(enabledTool);
  assert.deepEqual(enabledTool.parse({ script: 'printf ok' }), { script: 'printf ok' });
  assert.deepEqual(enabledTool.parse({ script: 'cat "$REI_INPUT"', evidenceId: 1 }), { script: 'cat "$REI_INPUT"', evidenceId: 1 });
  const python = 'print("first line")\ntext = \'a\\\\b\'\nprint(text)';
  assert.deepEqual(enabledTool.parse({ python }), { python });
  assert.deepEqual(enabledTool.parse({ python, evidenceId: 1 }), { python, evidenceId: 1 });
  const maxSource = 'x'.repeat(16_384);
  assert.deepEqual(enabledTool.parse({ script: maxSource }), { script: maxSource });
  assert.deepEqual(enabledTool.parse({ python: maxSource }), { python: maxSource });
  for (const value of [
    {}, { evidenceId: 1 }, { script: 'true', python: 'print(1)' },
    { script: '' }, { python: '' }, { script: 'x'.repeat(16_385) }, { python: 'x'.repeat(16_385) },
    { script: '\0' }, { python: '\0' }, { script: '\ud800' }, { python: '\udfff' },
  ]) assert.throws(() => enabledTool.parse(value));
  for (const evidenceId of [0, -1, 1.5, '1', null]) {
    assert.throws(() => enabledTool.parse({ script: 'true', evidenceId }));
  }
});

test('runJob refuses disabled or oversized evidence before spawning', async () => {
  const disabled = executionSchema.parse({ kind: 'docker', socket: '/no-such-rei2.sock' });
  await assert.rejects(runJob(disabled, 'cat "$REI_INPUT"', new AbortController().signal, 'secret'), /disabled/i);
  const enabled = executionSchema.parse({ kind: 'docker', socket: '/no-such-rei2.sock', allowEvidence: true });
  await assert.rejects(runJob(enabled, 'cat "$REI_INPUT"', new AbortController().signal, 'é'.repeat(128_001)), /256000|input/i);
});

test('job envelope accepts the UTF-8 byte limit and rejects malformed envelopes', () => {
  assert.deepEqual(jobSchema.parse({ script: 'true' }), { script: 'true' });
  assert.deepEqual(jobSchema.parse({ script: 'true', language: 'shell' }), { script: 'true', language: 'shell' });
  assert.deepEqual(jobSchema.parse({ script: 'print("hi")', language: 'python' }), { script: 'print("hi")', language: 'python' });
  assert.equal(Buffer.byteLength(jobSchema.parse({ script: 'true', input: 'é'.repeat(128_000) }).input ?? ''), 256_000);
  for (const value of [
    { script: 'true', input: 'é'.repeat(128_001) },
    { script: 'true\0false' },
    { script: 'echo \ud800' },
    { script: 'true', input: '\udfff' },
    { script: 'true', unexpected: true },
    { script: 'true', language: 'ruby' },
    { script: 'true', language: 'bash' },
  ]) assert.equal(jobSchema.safeParse(value).success, false);
});

test('missing evidence fails the experiment action without recording evidence or an uncertain action', async t => {
  const server = await provider((_body, index) => index === 0
    ? call('experiment', { python: 'print("missing evidence")', evidenceId: 999_999 }, 'missing-input')
    : answer('The evidence item was missing, so I completed without running an experiment.'));
  t.after(() => server.close());
  const config = fixture(t, server.url, { kind: 'docker', socket: '/no-such-rei2.sock', allowEvidence: true });
  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'message', text: 'Try one experiment on nonexistent evidence, then finish.' });
  const work = startWork(store);
  assert.ok(work);
  const result = await executeWork(store, work, new AbortController().signal);
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.calls, [{ name: 'experiment', ok: false }]);
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM evidence WHERE kind='experiment'").n, 0);
  const action = store.one<{ result: string | null }>("SELECT result FROM actions WHERE work=? AND name='experiment'", work.id);
  assert.ok(action?.result);
  assert.match(action.result, /Evidence absent or damaged/);
  assert.equal(store.get('SELECT id FROM actions WHERE work=? AND result IS NULL', work.id), undefined);
});
