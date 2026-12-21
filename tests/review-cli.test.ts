import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { saveEvidence } from '../src/state/evidence.ts';
import { publish, requestSurface } from '../src/state/surfaces.ts';
import { command, finishWork, startWork } from '../src/state/work.ts';

test('review CLI validates a page and queues feedback while paused', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-review-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, 'state');
  const configPath = join(dir, 'config.json');
  const config = configSchema.parse({
    stateDir, trialEndsAt: '2099-01-01T00:00:00.000Z',
    http: { origin: 'https://rei.example', frameOrigin: 'https://frame.example.net', canvasFiles: [] },
    model: { url: 'http://127.0.0.1:1', name: 'unused', contextTokens: 4096, maxOutputTokens: 128, pricing: { kind: 'local' } },
  });
  await writeFile(configPath, JSON.stringify(config));
  const store = new Store(config);
  store.acquireWorker();
  t.after(() => store.close());
  command(store, 'local', { type: 'mission', text: 'Seed a page.' }, 'seed-review-page');
  const seed = startWork(store)!;
  const evidenceId = saveEvidence(store, seed.id, { kind: 'note', title: 'Synthetic', content: 'synthetic page input', source: {} });
  finishWork(store, seed, 'completed', null, null);
  requestSurface(store, evidenceId);
  const design = startWork(store)!;
  const version = publish(store, design, { title: 'Review target', html: '<p>Ready for review</p>', events: [] });
  finishWork(store, design, 'completed', null, null);
  command(store, 'local', { type: 'pause' }, 'pause-review-test');
  const surface = evidenceId;
  const run = (id: number, active: number, input: string) => {
    const result = spawnSync(process.execPath, ['src/cli.ts', 'review', String(id), String(active)], {
      env: { PATH: process.env.PATH, REI_CONFIG: configPath }, input, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  };
  const bad = 'Report must stay private.';
  const note = JSON.stringify({ observation: bad });
  for (const [id, active, raw] of [
    [surface, version + 1, note], [9999, version, note], [surface, version, note.slice(0, -1)],
    [surface, version, JSON.stringify({ observation: bad, extra: true })],
    [surface, version, '{"observation":"   "}'],
    [surface, version, JSON.stringify({ observation: 'x'.repeat(513) })],
    [surface, version, note + ' '.repeat(4096)],
  ] as const) {
    const result = run(id, active, raw);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).state, 'failed');
    assert.ok(!(result.stdout + result.stderr).includes(bad));
  }
  assert.ok(!store.get("SELECT id FROM work WHERE kind='feedback'"));
  const result = run(surface, version, JSON.stringify({ observation: 'The graph hides the last value.' }));
  assert.equal(result.status, 0, result.stderr);
  const { work } = JSON.parse(result.stdout);
  const feedback = store.all<{ id: number; prompt: string; status: string }>(
    "SELECT id,prompt,status FROM work WHERE kind='feedback'");
  assert.deepEqual(feedback.map(r => ({ ...r })), [{ id: work, prompt: String(surface), status: 'queued' }]);
  assert.equal(store.one<{ mode: string }>('SELECT mode FROM operator').mode, 'paused');
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM charges').n, 0);
});
