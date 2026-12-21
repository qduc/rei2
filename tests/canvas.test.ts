import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { Store } from '../src/state/db.ts';
import { disableSurface, interact, page, requestSurface, versions } from '../src/state/surfaces.ts';
import { command, startWork } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

const marker = 'PRIVATE_MISSION_MARKER_7c813';

function setup(t: { after(fn: () => void): void }, providerUrl: string, files = ['public.txt']) {
  const base = mkdtempSync(join(tmpdir(), 'rei2-canvas-'));
  const stateDir = join(base, 'state');
  const readRoot = join(base, 'input');
  mkdirSync(readRoot, { mode: 0o700 });
  writeFileSync(join(readRoot, 'public.txt'), 'PUBLIC ROWS: item=alpha, count=7');
  writeFileSync(join(readRoot, 'private.txt'), 'UNAPPROVED DATA');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const config = configSchema.parse({
    stateDir, readRoot, trialEndsAt: '2099-01-01T00:00:00.000Z',
    http: { origin: 'https://rei.example', frameOrigin: 'https://frame.example.net', canvasFiles: files },
    model: { url: providerUrl, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512,
      pricing: { kind: 'local' } },
    limits: { minWakeSeconds: 1, turnMs: 30_000, requestMs: 5_000 },
  });
  const store = new Store(config);
  store.acquireWorker();
  t.after(() => store.close());
  return store;
}

test('cleared file creates an isolated canvas; feedback coalesces and versions can roll back or withdraw', async t => {
  const requests: import('./helpers/provider.ts').ChatRequest[] = [];
  const fixtureServer = await provider((body, index) => {
    requests.push(body);
    switch (index) {
      case 0: return call('read_file', { path: 'public.txt' }, 'read-public');
      case 1: return call('request_surface', { evidenceId: 1 }, 'request-canvas');
      case 2: return answer('Queued the page design.');
      case 3: return call('publish_surface', {
        title: 'Public data', html: `<button onclick="rei2.emit('slider',7)">PUBLIC ROWS</button>`, events: ['slider', 'toggle'],
      }, 'publish-1');
      case 4: return call('publish_surface', {
        title: 'Updated public data', html: `<button onclick="rei2.emit('slider',8)">Updated PUBLIC ROWS</button>`, events: ['slider', 'toggle'],
      }, 'publish-2');
      case 5: return call('activate_version', { version: 1 }, 'rollback');
      case 6: return call('activate_version', { version: null }, 'withdraw');
      default: return answer('Withdrew the page.');
    }
  });
  t.after(() => fixtureServer.close());
  const store = setup(t, fixtureServer.url);
  command(store, 'local', { type: 'mission', text: `Research public data; keep this private: ${marker}` }, 'mission-canvas');
  const research = startWork(store);
  assert.ok(research);
  assert.equal((await executeWork(store, research, new AbortController().signal)).state, 'completed');
  const design = startWork(store);
  assert.ok(design);
  assert.equal(design.kind, 'surface');
  assert.equal((await executeWork(store, design, new AbortController().signal)).state, 'completed');
  const designRequest = requests[3]!;
  const serialized = JSON.stringify(designRequest.messages);
  assert.match(serialized, /PUBLIC ROWS/);
  assert.doesNotMatch(serialized, new RegExp(marker));
  assert.deepEqual(designRequest.tools?.map(tool => tool.function.name), ['publish_surface', 'activate_version']);
  assert.equal(page(store, 1)?.id, 1);

  const eventId = randomUUID();
  const event = { id: eventId, version: 1, name: 'slider', value: 0.75 };
  assert.deepEqual(interact(store, 1, event), { accepted: true });
  assert.deepEqual(interact(store, 1, event), { accepted: false });
  assert.deepEqual(interact(store, 1, { id: randomUUID(), version: 1, name: 'toggle', value: true }), { accepted: true });
  assert.throws(() => interact(store, 1, { id: randomUUID(), version: 1, name: 'unknown', value: 1 }), /Unknown event/);
  assert.throws(() => interact(store, 1, { id: randomUUID(), version: 1, name: 'slider', value: 'bad' }));
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='feedback' AND status='queued'").n, 1);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM feedback').n, 2);
  store.run("UPDATE work SET due=0 WHERE kind='feedback' AND status='queued'");
  const feedback = startWork(store);
  assert.ok(feedback);
  assert.equal(feedback.kind, 'feedback');
  assert.equal((await executeWork(store, feedback, new AbortController().signal)).state, 'completed');
  assert.equal(page(store, 1)?.id, 2);
  assert.deepEqual(versions(store, 1).map(v => v.id), [2, 1]);
  assert.match(requests[4]!.messages.map(message => message.content ?? '').join('\n'), /slider/);

  assert.throws(() => interact(store, 1, { id: randomUUID(), version: 1, name: 'slider', value: 0.2 }), /Unknown event or inactive version/);
  for (const expectedVersion of [1, null] as const) {
    requestSurface(store, 1);
    const canvas = startWork(store);
    assert.ok(canvas);
    assert.equal((await executeWork(store, canvas, new AbortController().signal)).state, 'completed');
    assert.equal(page(store, 1)?.id ?? null, expectedVersion);
  }
  requestSurface(store, 1);
  const pending = startWork(store)!;
  store.transaction(() => disableSurface(store, 1));
  assert.equal(page(store, 1, 1), undefined);
  assert.throws(() => requestSurface(store, 1), /unavailable/);
  const before = requests.length;
  assert.equal((await executeWork(store, pending, new AbortController().signal)).state, 'cancelled');
  assert.equal(requests.length, before);
});

test('general work cannot request a canvas for a note or uncleared file', async t => {
  const fixtureServer = await provider((_body, index) => {
    if (index === 0) return call('save_note', { title: 'Note', text: 'not cleared' }, 'save-note');
    if (index === 1) return call('request_surface', { evidenceId: 1 }, 'request-note');
    if (index === 2) return call('read_file', { path: 'private.txt' }, 'read-private');
    if (index === 3) return call('request_surface', { evidenceId: 2 }, 'request-private-file');
    return answer('Neither item was eligible for a canvas.');
  });
  t.after(() => fixtureServer.close());
  const store = setup(t, fixtureServer.url);
  command(store, 'local', { type: 'mission', text: 'Try the note and uncleared file.' }, 'mission-denied');
  const work = startWork(store);
  assert.ok(work);
  assert.equal((await executeWork(store, work, new AbortController().signal)).state, 'completed');
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM surfaces').n, 0);
  const requests = store.all<{ name: string; result: string }>("SELECT name,result FROM actions WHERE name='request_surface'");
  // A later allowlist change must not retroactively clear old private snapshots.
  store.config.http!.canvasFiles.push('private.txt');
  assert.throws(() => requestSurface(store, 2, work), /not cleared/);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(row => JSON.parse(row.result).isError));
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='surface'").n, 0);
});
