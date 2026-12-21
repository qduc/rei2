import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { audit } from '../src/state/audit.ts';
import { Store } from '../src/state/db.ts';
import { disableSurface, interact, page, publish, requestReview, requestSurface, selectVersion, setActive, versions } from '../src/state/surfaces.ts';
import { saveEvidence } from '../src/state/evidence.ts';
import { editDocument } from '../src/tools/canvas.ts';
import { command, finishWork, getWork, startWork } from '../src/state/work.ts';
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

test('a denied experiment can be followed by a cleared file request', async t => {
  const server = await provider((_body, index) => {
    if (index === 0) return call('request_surface', { evidenceId: 1 }, 'request-experiment');
    if (index === 1) return call('read_file', { path: 'public.txt' }, 'read-public');
    if (index === 2) return call('request_surface', { evidenceId: 2 }, 'request-public-file');
    if (index === 3) return answer('Queued the cleared file.');
    return call('publish_surface', { title: 'Public rows', html: '<p>PUBLIC ROWS</p>', events: [] }, 'publish');
  });
  t.after(() => server.close());
  const store = setup(t, server.url);
  command(store, 'local', { type: 'mission', text: 'Design a page for the experiment.' }, 'mission-experiment');
  const work = startWork(store)!;
  const experiment = saveEvidence(store, work.id, {
    kind: 'experiment', title: 'Synthetic experiment', content: `Private experiment result: ${marker}`, source: { script: 'synthetic' },
  });
  assert.equal(experiment, 1);
  assert.equal((await executeWork(store, work, new AbortController().signal)).state, 'completed');
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='surface' AND status='queued'").n, 1);
  assert.equal(store.get<{ prompt: string }>("SELECT prompt FROM work WHERE kind='surface' AND status='queued'")?.prompt, '2');
  const actions = store.all<{ result: string }>("SELECT result FROM actions WHERE name='request_surface' ORDER BY id");
  assert.equal(actions.length, 2);
  assert.match(JSON.parse(actions[0]!.result).output, /read_file/);
  assert.equal(JSON.parse(actions[1]!.result).isError, false);

  const design = startWork(store)!;
  assert.equal((await executeWork(store, design, new AbortController().signal)).state, 'completed');
  const serialized = JSON.stringify(server.requests[4]!.messages);
  assert.match(serialized, /PUBLIC ROWS/);
  assert.doesNotMatch(serialized, new RegExp(marker));
  assert.equal(page(store, 2)?.id, 1);
});

test('canvas files do not offer request_surface when file reading is disabled', async t => {
  const server = await provider(() => answer('No canvas tool is available.'));
  t.after(() => server.close());
  const store = setup(t, server.url);
  delete store.config.readRoot;
  command(store, 'local', { type: 'mission', text: 'Offer an available page tool.' }, 'mission-no-read-root');
  const work = startWork(store)!;
  assert.equal((await executeWork(store, work, new AbortController().signal)).state, 'completed');
  assert.ok(!server.requests[0]!.tools?.some(tool => tool.function.name === 'request_surface'));
});

test('queued model canvas rechecks clearance after restart; local selection uses its retained snapshot', async t => {
  const server = await provider((_body, index) => {
    if (index === 0) return call('read_file', { path: 'public.txt' }, 'read-public');
    if (index === 1) return call('request_surface', { evidenceId: 1 }, 'request-canvas');
    if (index === 2) return answer('Queued the page design.');
    return call('publish_surface', { title: 'Public data', html: '<p>PUBLIC ROWS</p>', events: [] }, 'publish');
  });
  t.after(() => server.close());
  const store = setup(t, server.url);
  command(store, 'local', { type: 'mission', text: 'Read public data and design a page.' }, 'mission-restart-canvas');
  const researchWork = startWork(store)!;
  assert.equal((await executeWork(store, researchWork, new AbortController().signal)).state, 'completed');
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='surface' AND status='queued'").n, 1);
  const config = configSchema.parse({ ...store.config, http: { ...store.config.http!, canvasFiles: [] } });
  store.close();

  const reopened = new Store(config);
  t.after(() => reopened.close());
  reopened.acquireWorker();
  const queued = startWork(reopened)!;
  const requestCount = server.requests.length;
  const chargeCount = reopened.one<{ n: number }>('SELECT count(*) AS n FROM charges').n;
  const blocked = await executeWork(reopened, queued, new AbortController().signal);
  assert.equal(blocked.state, 'blocked');
  assert.match(getWork(reopened, queued.id)?.reason ?? '', /not cleared/);
  assert.equal(server.requests.length, requestCount);
  assert.equal(reopened.one<{ n: number }>('SELECT count(*) AS n FROM charges').n, chargeCount);
  assert.equal(versions(reopened, 1).length, 0);

  requestSurface(reopened, 1);
  const local = startWork(reopened)!;
  assert.equal((await executeWork(reopened, local, new AbortController().signal)).state, 'completed');
  assert.equal(server.requests.length, requestCount + 1);
  assert.equal(versions(reopened, 1).length, 1);
});

test('targeted edits require unique literal matches, preserve dollar signs and cap the result', () => {
  assert.throws(() => editDocument('XX', [{ before: 'X', after: 'Y' }]), /match exactly once/);
  assert.throws(() => editDocument('X', [{ before: 'missing', after: 'Y' }]), /match exactly once/);
  assert.throws(() => editDocument('first line\n}\nlast', [{ before: 'first line\nlast', after: 'Y' }]),
    /No match.*shorter.*First difference.*}/);
  assert.throws(() => editDocument('XX', [{ before: 'X', after: 'Y' }]), /Multiple matches/);
  assert.throws(() => editDocument('<script>f(x);g(x);</script>', [{ before: '    f(x);', after: 'h();' }]),
    /Check whitespace. Exact source: "f\(x\);"/);
  assert.equal(editDocument('a$b', [{ before: '$', after: '$&' }]), 'a$&b');
  assert.throws(() => editDocument('x', [{ before: 'x', after: 'é'.repeat(33_000) }]), /too large/);
});

test('an indented long edit gets exact whitespace counts without echoing or applying the change', () => {
  const code = 'let values = [' + '1,'.repeat(200) + '9];';
  const edit = { before: '        ' + code + '\r\n', after: 'let values = [];' };
  assert.throws(() => editDocument(code, [edit]), error => {
    const message = String(error);
    assert.match(message, /No edits were saved.*8 leading and 2 trailing/);
    assert.ok(!message.includes(code));
    return true;
  });
  assert.throws(() => editDocument(code + code, [edit]), error => !String(error).includes('Check whitespace'));
  assert.equal(editDocument(code, [{ ...edit, before: code }]), edit.after);
});

test('a near miss for a JavaScript style edit stays bounded and offers the actual property', () => {
  const actual = 'el.style.left = `${barX(i)}px`;';
  const html = `<script>${actual}\n${' '.repeat(350)}DISTANT_TEXT</script>`;
  const edits = [{ before: 'left: ${barX(i)}px;', after: 'left: 20px;' }];
  assert.throws(() => editDocument(html, edits), error => {
    const message = String(error);
    assert.match(message, /No match/);
    assert.match(message, /publish_surface/);
    assert.match(message, /\.style\.left/);
    assert.ok(!message.includes('DISTANT_TEXT'));
    return true;
  });
  assert.throws(() => editDocument(actual + actual, edits), error =>
    /No match/.test(String(error)) && !String(error).includes('.style.left'));
});

test('operator version selection cancels only that surface work and keeps history', t => {
  const store = setup(t, 'http://127.0.0.1:1');
  const owner = startWork(store, 'seed')!;
  const first = saveEvidence(store, owner.id, { title: 'first', content: 'first', kind: 'file', source: {} });
  const second = saveEvidence(store, owner.id, { title: 'second', content: 'second', kind: 'file', source: {} });
  finishWork(store, owner, 'completed', null, null);

  function createVersion(source: number, title: string) {
    store.transaction(() => requestSurface(store, source));
    const job = startWork(store)!;
    const version = store.transaction(() => publish(store, job, {
      title, html: `<button onclick="rei2.emit('pick',1)">${title}</button>`, events: ['pick'],
    }));
    finishWork(store, job, 'completed', null, null);
    return version;
  }
  const version1 = createVersion(first, 'One');
  const version2 = createVersion(first, 'Two');
  createVersion(second, 'Other');
  const queueFeedback = (version: number) => {
    interact(store, first, { id: randomUUID(), version, name: 'pick', value: 1 });
    return store.one<{id: number}>("SELECT id FROM work WHERE kind='feedback' AND status='queued'").id;
  };
  const queuedFeedback = queueFeedback(version2);
  store.transaction(() => requestSurface(store, first));
  const running = startWork(store)!;
  const otherSurface = store.transaction(() => requestSurface(store, second));
  const unrelated = command(store, 'local', { type: 'message', text: 'Separate task' }).work!;

  store.transaction(() => selectVersion(store, first, version1));
  assert.equal(page(store, first)?.id, version1);
  assert.equal(page(store, first, version2)?.id, version2);
  assert.deepEqual(versions(store, first).map(v => v.id), [version2, version1]);
  assert.equal(getWork(store, running.id)?.interruption, 'stop');
  assert.equal(finishWork(store, running, 'completed', null, 'stale'), 'cancelled');
  assert.equal(getWork(store, queuedFeedback)?.status, 'cancelled');

  const pending = store.transaction(() => requestSurface(store, first));
  assert.throws(() => store.transaction(() => selectVersion(store, first, 999_999)), /Unknown surface version/);
  assert.equal(page(store, first)?.id, version1);
  assert.equal(getWork(store, pending)?.status, 'queued');

  const withdrawnFeedback = queueFeedback(version1);
  store.transaction(() => selectVersion(store, first, null));
  assert.equal(page(store, first), undefined);
  assert.equal(page(store, first, version1)?.id, version1);
  assert.equal(page(store, first, version2)?.id, version2);
  for (const id of [pending, withdrawnFeedback]) assert.equal(getWork(store, id)?.status, 'cancelled');
  for (const id of [otherSurface, unrelated]) assert.equal(getWork(store, id)?.status, 'queued');
});

test('revision is atomic, rejects unchanged pages and preserves a concurrent local withdrawal', async t => {
  const original = { title: 'Original', html: '<button onclick="rei2.emit(\'select\',1)">Click</button>', events: ['select'] };
  let store: Store;
  const server = await provider((_body, i) => {
    if (i === 0) return call('publish_surface', original, 'identical');
    if (i === 1) return call('revise_surface', { edits: [
      { before: 'Click', after: 'Partial' }, { before: 'Missing', after: 'Wrong' },
    ] }, 'bad-edit');
    if (i === 2) return call('revise_surface', { edits: [{ before: 'Click', after: 'Select' }] }, 'good-edit');
    if (i === 3) {
      setActive(store, 1, null);
      return call('revise_surface', { edits: [{ before: 'Select', after: 'Too late' }] }, 'stale');
    }
    return answer('The operator changed the page.');
  });
  t.after(() => server.close());
  store = setup(t, server.url);
  const owner = startWork(store, 'fixture')!;
  const source = saveEvidence(store, owner.id, { title: 'sample', content: 'data', kind: 'file', source: {} });
  finishWork(store, owner, 'completed', null, 'sample');
  requestSurface(store, source);
  const initial = startWork(store)!;
  publish(store, initial, original);
  assert.throws(() => publish(store, initial, {
    ...original, html: '<script>const height = 20; // align bars draw(); window.rei2.emit("select",1)</script>',
  }), /valid inline JavaScript/);
  assert.equal(page(store, source)?.html, original.html);
  finishWork(store, initial, 'completed', null, null);
  requestSurface(store, source);
  const changed = await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000));
  assert.deepEqual(changed.calls.map(c => c.ok), [false, false, true]);
  assert.equal(versions(store, 1).length, 2);
  assert.equal(page(store, 1)?.html, original.html.replace('Click', 'Select'));
  assert.equal(page(store, 1, 1)?.html, original.html);
  requestSurface(store, source);
  const stale = await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000));
  assert.equal(stale.calls[0].ok, false);
  assert.equal(versions(store, 1).length, 2);
  assert.equal(page(store, 1), undefined);
});

test('diagnostics coalesce, survive event bursts and remain deduplicated per version', async t => {
  const server = await provider(() => answer('No further change.'));
  t.after(() => server.close());
  const store = setup(t, server.url);
  const owner = startWork(store, 'sample')!;
  const source = saveEvidence(store, owner.id, { title: 'sample', content: 'count=7', kind: 'file', source: {} });
  finishWork(store, owner, 'completed', null, null);
  requestSurface(store, source);
  const initial = startWork(store)!;
  const version = publish(store, initial, {
    title: 'Report', html: '<button onclick="rei2.emit(\'value\', Math.random())">7</button>', events: ['value'],
  });
  finishWork(store, initial, 'completed', null, null);
  const submit = (name: string, value: number) => interact(store, source, { name, value, version, id: randomUUID() });
  const diagnostics = [
    { name: '_ReferenceError', value: 12 },
    { name: '_HorizontalOverflow', value: 8 },
    { name: '_InvalidEvent', value: 0 },
    { name: '_CollapsedHeight', value: 5 },
  ];
  for (const { name, value } of diagnostics) {
    assert.equal(submit(name, value).accepted, true);
    assert.equal(submit(name, value).accepted, false);
  }
  for (let i = 0; i < 25; i++) submit('value', i);
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='feedback' AND status='queued'").n, 1);
  store.run("UPDATE work SET due=0 WHERE kind='feedback'");
  const signal = AbortSignal.timeout(10_000);
  assert.equal((await executeWork(store, startWork(store)!, signal)).state, 'completed');
  const prompt = JSON.parse(server.requests[0].messages.at(-1)!.content!);
  assert.deepEqual(prompt.diagnostics, diagnostics);
  assert.deepEqual(prompt.declaredEvents, ['value']);
  assert.equal(prompt.interactions.length, 20);
  assert.match(prompt.checks.join(' '), /library|libraries|built-in/i);
  assert.match(prompt.checks.join(' '), /width|padding/i);
  assert.match(prompt.checks.join(' '), /selectedIndex/i);
  assert.match(prompt.checks.join(' '), /min-height/);
  assert.match(prompt.checks.join(' '), /Math\.random/);
  assert.equal(submit('_SyntaxError', 3).accepted, true);
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='feedback' AND status='queued'").n, 0);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM feedback WHERE version=? AND name=?', version, '_SyntaxError').n, 1);
  submit('value', 26);
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE kind='feedback' AND status='queued'").n, 1);
  store.run("UPDATE work SET due=0 WHERE kind='feedback'");
  assert.equal((await executeWork(store, startWork(store)!, signal)).state, 'completed');
  const repeated = JSON.parse(server.requests[1].messages.at(-1)!.content!);
  assert.deepEqual(repeated.diagnostics, [...diagnostics, { name: '_SyntaxError', value: 3 }]);
  requestSurface(store, source);
  const next = startWork(store)!;
  const cleanVersion = publish(store, next, {
    title: 'Clean', html: '<button onclick="rei2.emit(\'value\', 1)">7</button>', events: ['value'],
  });
  finishWork(store, next, 'completed', null, null);
  interact(store, source, { name: 'value', value: 1, version: cleanVersion, id: randomUUID() });
  store.run("UPDATE work SET due=0 WHERE kind='feedback'");
  assert.equal((await executeWork(store, startWork(store)!, signal)).state, 'completed');
  const reviewed = JSON.parse(server.requests[2].messages.at(-1)!.content!);
  assert.deepEqual(reviewed.diagnostics, []);
  assert.deepEqual(reviewed.checks, []);
});

test('feedback checks combine multiple event filters and positioned layout, then reset for a clean version', async t => {
  const server = await provider(() => answer('No further change.'));
  t.after(() => server.close());
  const store = setup(t, server.url);
  const owner = startWork(store, 'sample')!;
  const source = saveEvidence(store, owner.id, { title: 'sample', content: 'count=7', kind: 'file', source: {} });
  finishWork(store, owner, 'completed', null, null);
  const publishVersion = (html: string, events: string[]) => {
    requestSurface(store, source);
    const work = startWork(store)!;
    const version = publish(store, work, { title: 'Filters', html, events });
    finishWork(store, work, 'completed', null, null);
    return version;
  };
  const controls = `<button onclick="rei2.emit('region',2)">Region</button>
    <button onclick="rei2.emit('measure',7)">Measure</button>`;
  const version = publishVersion('<div style="position:absolute">Results</div>' + controls, ['region', 'measure']);
  assert.equal(interact(store, source, { id: randomUUID(), version, name: 'region', value: 2 }).accepted, true);
  assert.equal(interact(store, source, { id: randomUUID(), version, name: 'measure', value: 7 }).accepted, true);
  store.run("UPDATE work SET due=0 WHERE kind='feedback'");
  assert.equal((await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000))).state, 'completed');
  const prompt = JSON.parse(server.requests[0]!.messages.at(-1)!.content!);
  assert.deepEqual(prompt.declaredEvents, ['region', 'measure']);
  assert.deepEqual(prompt.interactions.map((event: {name: string}) => event.name), ['region', 'measure']);
  assert.match(prompt.checks.join(' '), /filter/i);
  assert.match(prompt.checks.join(' '), /position/i);
  assert.match(prompt.task, /unchanged|improve/i);

  const cleanVersion = publishVersion('<p>Plain result</p>' + controls, ['region', 'measure']);
  assert.equal(interact(store, source, { id: randomUUID(), version: cleanVersion, name: 'region', value: 1 }).accepted, true);
  store.run("UPDATE work SET due=0 WHERE kind='feedback'");
  assert.equal((await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000))).state, 'completed');
  const cleanPrompt = JSON.parse(server.requests[1]!.messages.at(-1)!.content!);
  assert.deepEqual(cleanPrompt.checks, []);
});

test('draft receipts distinguish preview from publication and identify the activatable version', async t => {
  let store: Store;
  const model = await provider((body, n) => {
    if (!n) return call('publish_surface', {
      title: 'Candidate', html: '<p>Preview</p>', events: [], draft: true,
    }, 'preview');
    if (n === 1) {
      assert.equal(page(store, 1), undefined);
      assert.equal(page(store, 1, 1)?.html, '<p>Preview</p>');
      const receipt = body.messages.find(m => m.role === 'tool')?.content;
      assert.match(receipt ?? '', /Draft #1.*unchanged.*activate_version.*version 1/);
      return call('activate_version', { version: 1 }, 'activate');
    }
    throw new Error('unexpected model request');
  });
  t.after(() => model.close());
  store = setup(t, model.url);
  const owner = startWork(store, 'sample')!;
  const id = saveEvidence(store, owner.id, { title: 'Demo', kind: 'file', source: {}, content: '7' });
  finishWork(store, owner, 'completed', null, null);
  store.transaction(() => requestSurface(store, id));
  const result = await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000));
  assert.equal(result.state, 'completed');
  assert.equal(page(store, id)?.id, 1);
  assert.equal(model.requests.length, 2);
});

test('local review coalesces with feedback and stays on its requested version', async t => {
  const server = await provider(() => answer('No further change.'));
  t.after(() => server.close());
  const store = setup(t, server.url);
  const owner = startWork(store, 'sample')!;
  const source = saveEvidence(store, owner.id, { title: 'Demo', kind: 'file', source: {}, content: 'PUBLIC ROWS: 7' });
  finishWork(store, owner, 'completed', null, null);
  requestSurface(store, source);
  const design = startWork(store)!;
  const version = publish(store, design, {
    title: 'Public data', html: '<button onclick="rei2.emit(\'value\',7)">7</button>', events: ['value'],
  });
  finishWork(store, design, 'completed', null, null);

  command(store, 'local', { type: 'mission', text: `Keep this private: ${marker}` }, 'review-private-mission');
  const event = { id: randomUUID(), version, name: 'value', value: 7 };
  assert.equal(interact(store, source, event).accepted, true);
  const queued = store.one<{ id: number }>("SELECT id FROM work WHERE kind='feedback' AND status='queued'")!.id;
  const review = requestReview(store, source, version, 'Please check the displayed total.');
  assert.equal(review, queued);
  assert.equal(requestReview(store, source, version, 'Please check the displayed total.'), review);
  assert.throws(() => requestReview(store, source, version, 'A conflicting note.'), /different observation/);

  store.run("UPDATE work SET due=0 WHERE id=?", review);
  assert.equal((await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000))).state, 'completed');
  const receipt = audit(store, review);
  assert.ok(receipt.operatorReview);
  assert.doesNotMatch(JSON.stringify(receipt), /Please check the displayed total/);
  const reviewPrompt = JSON.parse(server.requests[0]!.messages.at(-1)!.content!);
  assert.equal(reviewPrompt.operatorObservation, 'Please check the displayed total.');
  assert.equal(reviewPrompt.activeVersion, version);
  assert.doesNotMatch(JSON.stringify(server.requests[0]!.messages), new RegExp(marker));
  assert.deepEqual(server.requests[0]!.tools?.map(tool => tool.function.name).sort(),
    ['activate_version', 'publish_surface', 'revise_surface']);

  assert.equal(interact(store, source, { id: randomUUID(), version, name: 'value', value: 8 }).accepted, true);
  store.run("UPDATE work SET due=0 WHERE kind='feedback' AND status='queued'");
  assert.equal((await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000))).state, 'completed');
  const ordinaryPrompt = JSON.parse(server.requests[1]!.messages.at(-1)!.content!);
  assert.equal(ordinaryPrompt.operatorObservation, undefined);
  assert.doesNotMatch(JSON.stringify(ordinaryPrompt), /Please check the displayed total/);
  assert.deepEqual(server.requests[1]!.tools?.map(tool => tool.function.name).sort(),
    server.requests[0]!.tools?.map(tool => tool.function.name).sort());
});

test('local review rejects inactive versions and rollback or disable cancels queued reviews', async t => {
  const server = await provider(() => answer('No further change.'));
  t.after(() => server.close());
  const store = setup(t, server.url);
  const owner = startWork(store, 'sample')!;
  const source = saveEvidence(store, owner.id, { title: 'Demo', kind: 'file', source: {}, content: '7' });
  finishWork(store, owner, 'completed', null, null);
  const createVersion = (title: string) => {
    requestSurface(store, source);
    const work = startWork(store)!;
    const version = publish(store, work, { title, html: '<p>7</p>', events: [] });
    finishWork(store, work, 'completed', null, null);
    return version;
  };
  const first = createVersion('First');
  const second = createVersion('Second');
  assert.throws(() => requestReview(store, source, first, 'Stale review.'), /active version/);
  assert.equal(page(store, source)?.id, second);

  const stale = requestReview(store, source, second, 'Reported on the second version.');
  const claimed = startWork(store)!;
  assert.equal(claimed.id, stale);
  assert.throws(() => requestReview(store, source, second, 'Conflict.'), /pending page edit/);
  setActive(store, source, first);
  assert.equal((await executeWork(store, claimed, AbortSignal.timeout(10_000))).state, 'blocked');
  assert.equal(server.requests.length, 0);
  setActive(store, source, second);

  const rollbackReview = requestReview(store, source, second, 'Roll back this review.');
  store.transaction(() => selectVersion(store, source, first));
  assert.equal(getWork(store, rollbackReview)?.status, 'cancelled');
  assert.equal(page(store, source)?.id, first);

  const withdrawReview = requestReview(store, source, first, 'Withdraw this review.');
  store.transaction(() => selectVersion(store, source, null));
  assert.equal(getWork(store, withdrawReview)?.status, 'cancelled');
  assert.equal(page(store, source), undefined);
  assert.throws(() => requestReview(store, source, second, 'Withdrawn version.'), /active version/);

  setActive(store, source, second);
  const disableReview = requestReview(store, source, second, 'Disable this review.');
  store.transaction(() => disableSurface(store, source));
  assert.equal(getWork(store, disableReview)?.status, 'cancelled');
  assert.equal(page(store, source), undefined);
  assert.throws(() => requestReview(store, source, second, 'Disabled page.'), /unavailable/);
});
