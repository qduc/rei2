import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { digest, Store } from '../src/state/db.ts';
import { spend } from '../src/state/ledger.ts';
import { interact, page, recentFeedback, setActive } from '../src/state/surfaces.ts';
import { command, startWork, workRecords } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

test('joined rehearsal recovers a mission, runs a sandboxed experiment, and revises its canvas', async t => {
  const fixtureServer = await provider((body, index) => {
    switch (index) {
      case 0: return call('read_file', { path: 'rows.csv' }, 'read-csv');
      case 1: return call('schedule_wake', { seconds: 60, reason: 'Review the CSV result' }, 'wake-csv');
      case 2: return answer('Observation saved and a wake is due.');
      case 3: return call('experiment', {
        evidenceId: 1,
        python: `import csv, os
with open(os.environ["REI_INPUT"], newline="") as data:
    rows = list(csv.DictReader(data))
print("rows=%d sum=%d" % (len(rows), sum(int(r["value"]) for r in rows)))`,
      }, 'experiment-csv');
      case 4: return call('record_finding', {
        claim: 'The CSV contains one row with value 7.', caveats: 'This conclusion covers only the supplied row.', sources: [1, 2],
      }, 'finding-csv');
      case 5: return call('request_surface', { evidenceId: 1 }, 'surface-csv');
      case 6: return answer('Experiment and finding saved.');
      case 7: return call('publish_surface', {
        title: 'CSV summary', events: ['pick'],
        html: '<!doctype html><button onclick="window.rei2.emit(\'pick\', 1)">Pick row</button>',
      }, 'publish-first');
      case 8: {
        const prompt = body.messages.at(-1)?.content ?? '';
        assert.match(prompt, /"name":"pick"/);
        assert.match(prompt, /"value":1/);
        return call('publish_surface', {
          title: 'CSV revision', events: ['pick'],
          html: '<!doctype html><h1>One checked row</h1><button onclick="window.rei2.emit(\'pick\', 1)">Pick row</button>',
        }, 'publish-revision');
      }
      default: throw new Error('Unexpected model request');
    }
  });
  t.after(() => fixtureServer.close());
  const base = mkdtempSync(join(tmpdir(), 'rei2-rehearsal-'));
  const stateDir = join(base, 'state');
  const readRoot = join(base, 'input');
  mkdirSync(readRoot, { mode: 0o700 });
  writeFileSync(join(readRoot, 'rows.csv'), 'name,value\nexample,7\n');
  const config = configSchema.parse({
    stateDir, readRoot, trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: fixtureServer.url, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512, pricing: { kind: 'local' } },
    limits: { minWakeSeconds: 1, turnMs: 30_000, requestMs: 5_000 },
    http: { origin: 'http://127.0.0.1:3021', frameOrigin: 'http://localhost:3021', canvasFiles: ['rows.csv'] },
    execution: { kind: 'docker', allowEvidence: true, socket: process.env.REI_DOCKER_SOCKET ?? '/var/run/docker.sock' },
  });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  let store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Read rows.csv, verify its value, and publish a small interactive summary.' }, 'rehearsal-mission');
  const initial = startWork(store)!;
  assert.equal((await executeWork(store, initial, signal)).state, 'completed');
  const wake = store.one<{id: number; due: number}>("SELECT id,due FROM work WHERE parent=? AND kind='wake'", initial.id);
  store.run('UPDATE work SET due=? WHERE id=?', Date.now() - 1, wake.id);
  store.close();
  store = new Store(config);
  store.acquireWorker();
  // Replacing the original file must not change the captured observation.
  writeFileSync(join(readRoot, 'rows.csv'), 'name,value\nexample,92\n');
  const followWork = startWork(store)!;
  assert.equal(followWork.id, wake.id);
  assert.equal((await executeWork(store, followWork, signal)).state, 'completed');
  const experiment = store.one<{id: number; content: string; source: string}>("SELECT id,content,source FROM evidence WHERE kind='experiment'");
  assert.deepEqual(JSON.parse(experiment.content), { exitCode: 0, stdout: 'rows=1 sum=7\n', stderr: '' });
  assert.equal(JSON.parse(experiment.source).language, 'python');
  assert.deepEqual(JSON.parse(experiment.source).input, { id: 1, digest: digest('name,value\nexample,7\n') });
  assert.equal(store.one<{n: number}>('SELECT count(*) AS n FROM findings').n, 1);
  assert.deepEqual(JSON.parse(store.one<{sources: string}>('SELECT sources FROM findings').sources), [1, 2]);
  assert.ok(store.one<{n: number}>("SELECT count(*) AS n FROM work WHERE kind='surface' AND status='queued'").n === 1);
  const surfaceWork = startWork(store)!;
  assert.equal((await executeWork(store, surfaceWork, signal)).state, 'completed');
  const first = page(store, 1)!;
  assert.match(first.html, /window\.rei2\.emit\('pick', 1\)/);
  assert.deepEqual(JSON.parse(first.events), ['pick']);
  assert.deepEqual(interact(store, 1, { id: 'fcebe6da-5f86-4b51-90f5-79e6dce82770', version: first.id, name: 'pick', value: 1 }), { accepted: true });
  store.run("UPDATE work SET due=? WHERE kind='feedback' AND status='queued'", Date.now() - 1);
  const feedbackWork = startWork(store)!;
  assert.equal(feedbackWork.kind, 'feedback');
  assert.equal((await executeWork(store, feedbackWork, signal)).state, 'completed');
  const second = page(store, 1)!;
  assert.notEqual(second.id, first.id);
  assert.equal(second.title, 'CSV revision');
  assert.notEqual(second.html, first.html);
  assert.equal(recentFeedback(store, 1)[0].value, 1);
  setActive(store, 1, first.id);
  assert.equal(page(store, 1)?.id, first.id);
  setActive(store, 1, second.id);
  assert.equal(store.get("SELECT id FROM work WHERE status='queued'"), undefined);
  assert.equal(spend(store).calls, fixtureServer.requests.length);
  assert.equal(spend(store).unsettled, 0);
  store.close();
  store = new Store(config);
  store.acquireWorker();
  assert.equal(page(store, 1)?.id, second.id);
  assert.equal(store.get("SELECT id FROM work WHERE status='queued'"), undefined);
  assert.equal(spend(store).calls, fixtureServer.requests.length);
  assert.equal(spend(store).unsettled, 0);
});

test('experiment reports missing input, then succeeds with an explicitly attached snapshot', async t => {
  const fixtureServer = await provider((_body, index) => {
    switch (index) {
      case 0: return call('read_file', { path: 'rows.csv' }, 'capture-rows');
      case 1: return call('experiment', { python: `open('rows.csv').read()` }, 'missing-snapshot');
      case 2: return call('experiment', {
        evidenceId: 1, python: `import os
open(os.path.join(os.environ['REI_INPUT'], 'rows.csv')).read()`,
      }, 'snapshot-as-directory');
      case 3: return call('experiment', {
        evidenceId: 1,
        python: `import os
print(open(os.environ['REI_INPUT']).read().splitlines()[1].split(',')[1])`,
      }, 'attached-snapshot');
      case 4: return answer('The attached snapshot produced value 7.');
      default: throw new Error('Unexpected model request');
    }
  });
  t.after(() => fixtureServer.close());
  const base = mkdtempSync(join(tmpdir(), 'rei2-evidence-'));
  const stateDir = join(base, 'state');
  const readRoot = join(base, 'input');
  mkdirSync(readRoot, { mode: 0o700 });
  writeFileSync(join(readRoot, 'rows.csv'), 'name,value\nexample,7\n');
  const config = configSchema.parse({
    stateDir, readRoot, trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: fixtureServer.url, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512, pricing: { kind: 'local' } },
    limits: { minWakeSeconds: 1, turnMs: 30_000, requestMs: 5_000 },
    execution: { kind: 'docker', allowEvidence: true, socket: process.env.REI_DOCKER_SOCKET ?? '/var/run/docker.sock' },
  });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'message', text: 'Capture rows.csv, try it without attaching the snapshot, then attach it and print the value.' });
  const work = startWork(store)!;
  assert.equal((await executeWork(store, work, new AbortController().signal)).state, 'completed');
  const receipts = store.all<{result: string}>(
    "SELECT result FROM actions WHERE work=? AND name='experiment' ORDER BY id", work.id);
  assert.equal(receipts.length, 3);
  const [missing, directory, attached] = receipts.map(row => JSON.parse(row.result) as {output: string});
  assert.match(missing.output, /No evidence snapshot attached/);
  assert.match(missing.output, /evidenceId/);
  assert.match(missing.output, /REI_INPUT/);
  const failed = JSON.parse(missing.output.split('\n').at(-1)!);
  assert.equal(failed.exitCode, 1);
  assert.match(directory.output, /Attached evidence #1/);
  assert.match(directory.output, /complete path to one file/);
  assert.match(directory.output, /open\(os\.environ\["REI_INPUT"\]\)/);
  const wrongPath = JSON.parse(directory.output.split('\n').at(-1)!);
  assert.equal(wrongPath.exitCode, 1);
  assert.match(wrongPath.stderr, /NotADirectoryError/);
  assert.match(attached.output, /Attached evidence #1/);
  const report = JSON.parse(attached.output.split('\n').at(-1)!);
  assert.equal(report.exitCode, 0);
  assert.equal(report.stdout, '7\n');
  assert.deepEqual(workRecords(store, work.id).evidence, [
    { id: 1, kind: 'file' },
    { id: 2, kind: 'experiment', inputEvidenceId: null },
    { id: 3, kind: 'experiment', inputEvidenceId: 1 },
    { id: 4, kind: 'experiment', inputEvidenceId: 1 },
  ]);
  const stored = store.all<{content: string}>("SELECT content FROM evidence WHERE kind='experiment' AND work=? ORDER BY id", work.id)
    .map(row => JSON.parse(row.content));
  assert.deepEqual(stored, [failed, wrongPath, report]);
  assert.match(failed.stderr, /FileNotFoundError.*rows\.csv/);
});
