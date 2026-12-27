import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { digest, Store } from '../src/state/db.ts';
import { saveEvidence } from '../src/state/evidence.ts';
import { command, finishWork, startWork } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

function fixture(t: { after(fn: () => void): void }, providerUrl: string,
  options: { limits?: Record<string, number>; http?: { origin: string; frameOrigin: string; canvasFiles: string[] }; trialEndsAt?: string } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'rei2-research-'));
  const stateDir = join(base, 'state');
  const readRoot = join(base, 'input');
  mkdirSync(readRoot, { mode: 0o700 });
  writeFileSync(join(readRoot, 'rows.csv'), 'name,value\nexample,7\n');
  const config = configSchema.parse({
    stateDir, readRoot, trialEndsAt: options.trialEndsAt ?? '2099-01-01T00:00:00.000Z',
    ...(options.http ? { http: options.http } : {}),
    model: { url: providerUrl, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512,
      pricing: { kind: 'local' } },
    limits: { minWakeSeconds: 1, turnMs: 30_000, requestMs: 5_000, ...options.limits },
  });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return config;
}

test('tool advertising follows the autonomous wake limit', async t => {
  const fixtureServer = await provider((_body, index) => {
    if (index === 0) return call('read_file', { path: 'rows.csv' }, 'advertise-read');
    if (index === 1) return call('schedule_wake', { seconds: 120, reason: 'Continue the review' }, 'advertise-wake');
    return answer('The visit is complete.');
  });
  t.after(() => fixtureServer.close());
  const config = fixture(t, fixtureServer.url, {
    limits: { maxConsecutiveWakes: 1 },
    http: { origin: 'https://rei.example', frameOrigin: 'https://frame.example.net', canvasFiles: ['rows.csv'] },
  });
  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Review rows.csv and preserve a useful observation.' }, 'advertising-limit');
  const signal = new AbortController().signal;
  const first = startWork(store);
  assert.ok(first);
  assert.equal((await executeWork(store, first, signal)).state, 'completed');
  const firstRequest = fixtureServer.requests[0]!;
  const firstNames = firstRequest.tools?.map(tool => tool.function.name) ?? [];
  assert.ok(firstNames.includes('schedule_wake'));
  assert.ok(firstNames.includes('request_surface'));
  assert.match(firstRequest.messages.filter(m => m.role === 'user').at(-1)!.content!, /schedule_wake/);

  store.run("UPDATE work SET due=0 WHERE kind='wake'");
  const child = startWork(store);
  assert.ok(child);
  assert.equal(child.depth, 1);
  assert.equal((await executeWork(store, child, signal)).state, 'completed');
  const childRequest = fixtureServer.requests.at(-1)!;
  const childNames = childRequest.tools?.map(tool => tool.function.name) ?? [];
  assert.ok(!childNames.includes('schedule_wake'));
  assert.ok(!childNames.includes('request_surface'));
  assert.ok(childNames.includes('read_file'));
  assert.ok(childNames.includes('record_finding'));
  assert.doesNotMatch(childRequest.messages.filter(m => m.role === 'user').filter(m => m.content?.startsWith('Current visit state')).at(-1)!.content!, /schedule_wake/);
});

test('a trial ending before the minimum wake delay does not offer scheduling', async t => {
  const fixtureServer = await provider(() => answer('I will finish with the available evidence.'));
  t.after(() => fixtureServer.close());
  const config = fixture(t, fixtureServer.url, {
    trialEndsAt: new Date(Date.now() + 120_000).toISOString(),
    limits: { minWakeSeconds: 3600 },
    http: { origin: 'https://rei.example', frameOrigin: 'https://frame.example.net', canvasFiles: ['rows.csv'] },
  });
  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Review rows.csv and preserve a useful observation.' }, 'advertising-trial');
  const work = startWork(store);
  assert.ok(work);
  assert.equal((await executeWork(store, work, new AbortController().signal)).state, 'completed');
  const request = fixtureServer.requests[0]!;
  const names = request.tools?.map(tool => tool.function.name) ?? [];
  assert.ok(!names.includes('schedule_wake'));
  assert.ok(names.includes('read_file'));
  assert.ok(names.includes('record_finding'));
  assert.ok(names.includes('request_surface'));
  assert.doesNotMatch(request.messages.filter(m => m.role === 'user').at(-1)!.content!, /schedule_wake/);
});

test('research work records evidence, finding, wake, and history across reopen', async t => {
  let wakeAskedAt = 0;
  const fixtureServer = await provider((_body, index) => {
    switch (index) {
      case 0: return call('read_file', { path: 'rows.csv' }, 'read-1');
      case 1: return call('save_note', { title: 'Study', text: 'example' }, 'note-1');
      case 2: return call('record_finding', {
        claim: 'The sample row has value 7', caveats: 'Only one row was checked', sources: [1],
      }, 'finding-1');
      case 3:
        wakeAskedAt = Date.now();
        return call('schedule_wake', { seconds: 120, reason: 'a next question' }, 'wake-1');
      default: return answer('Recorded the observation and next question.');
    }
  });
  t.after(() => fixtureServer.close());
  const config = fixture(t, fixtureServer.url);
  const store = new Store(config);
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Inspect rows.csv and preserve a sourced observation.' }, 'mission-1');
  const work = startWork(store);
  assert.ok(work);
  const result = await executeWork(store, work, new AbortController().signal);
  assert.equal(result.state, 'completed');
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM evidence').n, 2);
  assert.deepEqual(store.all<{ kind: string; title: string }>('SELECT kind,title FROM evidence ORDER BY id').map(row => ({ ...row })), [
    { kind: 'file', title: 'rows.csv' }, { kind: 'note', title: 'Study' },
  ]);
  assert.equal(store.one<{ claim: string }>('SELECT claim FROM findings').claim, 'The sample row has value 7');
  const wake = store.one<{ due: number; prompt: string; status: string }>(
    "SELECT due,prompt,status FROM work WHERE parent=? AND kind='wake'", work.id);
  assert.equal(wake.prompt, 'a next question');
  assert.equal(wake.status, 'queued');
  assert.ok(wake.due >= wakeAskedAt + 120_000);
  assert.equal(startWork(store), undefined);
  store.close();

  const reopened = new Store(config);
  reopened.acquireWorker();
  t.after(() => reopened.close());
  assert.equal(reopened.one<{ n: number }>('SELECT count(*) AS n FROM evidence').n, 2);
  assert.equal(reopened.one<{ n: number }>('SELECT count(*) AS n FROM findings').n, 1);
  assert.ok(reopened.one<{ n: number }>("SELECT count(*) AS n FROM events WHERE work=? AND type='item'", work.id).n > 0);
  assert.equal(startWork(reopened), undefined);
});

test('a later visit distinguishes an earlier report from saved records', async t => {
  const server = await provider((_body, index) => {
    if (index === 0) return call('read_file', { path: 'rows.csv' }, 'read-earlier');
    if (index === 1) return call('schedule_wake', { seconds: 120, reason: 'Check the result later' }, 'wake-earlier');
    if (index === 2) return answer('I saved finding #99.');
    return answer('I checked the earlier work.');
  });
  t.after(() => server.close());
  const store = new Store(fixture(t, server.url));
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Read rows.csv and report your finding.' }, 'mission-history');
  const signal = new AbortController().signal;
  const firstWork = startWork(store);
  assert.ok(firstWork);
  assert.equal((await executeWork(store, firstWork, signal)).state, 'completed');
  store.run("UPDATE work SET due=0 WHERE kind='wake'");
  const wakeWork = startWork(store);
  assert.ok(wakeWork);
  assert.equal((await executeWork(store, wakeWork, signal)).state, 'completed');

  const laterRequest = server.requests.at(-1)!;
  const laterContext = laterRequest.messages.map(message => message.content ?? '').join('\n');
  assert.match(laterContext, /I saved finding #99\./);
  assert.match(laterContext, /Evidence IDs: 1 \(file\)/);
  assert.match(laterContext, /Finding IDs: none/);
  assert.match(laterContext, /Follow-up IDs: 2/);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM findings').n, 0);
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE status='completed'").n, 2);
});

test('the next visit sees which experiments received a snapshot even after the runner is disabled', async t => {
  const server = await provider(() => answer('Reviewed the receipts.'));
  t.after(() => server.close());
  const store = new Store(fixture(t, server.url));
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'message', text: 'Compare the results.' });
  const previous = startWork(store)!;
  const id = saveEvidence(store, previous.id, { kind: 'file', title: 'row', content: '7', source: {} });
  const input = { id, digest: digest('7') };
  const report = { kind: 'experiment' as const, title: 'Result', content: '{"exitCode":0,"stdout":"7","stderr":""}' };
  saveEvidence(store, previous.id, { ...report, source: { script: 'echo 7' } });
  saveEvidence(store, previous.id, { ...report, source: { input, script: 'cat "$REI_INPUT"' } });
  finishWork(store, previous, 'completed', null, 'Both scripts read the file.');
  command(store, 'local', { type: 'message', text: 'Check what was attached.' });
  assert.equal((await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000))).state, 'completed');
  const request = server.requests[0]!;
  const history = request.messages.map(m => m.content ?? '').join('\n');
  assert.match(history, /2 \(experiment, no snapshot attached\)/);
  assert.match(history, /3 \(experiment, attached #1\)/);
  assert.ok(!request.tools?.some(tool => tool.function.name === 'experiment'));
});

test('identical calls are cached within work and a note alone cannot support a finding', async t => {
  const fixtureServer = await provider((_body, index) => {
    if (index === 0 || index === 1) return call('save_note', { title: 'Repeated', text: 'same content' }, `note-${index}`);
    if (index === 2) return call('record_finding', {
      claim: 'A claim based only on a note', caveats: 'No primary source', sources: [1],
    }, 'finding-note-only');
    return answer('The note was retained; the unsupported finding was rejected.');
  });
  t.after(() => fixtureServer.close());
  const config = fixture(t, fixtureServer.url);
  const store = new Store(config);
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Preserve a note and test finding support.' }, 'mission-cache');
  const work = startWork(store);
  assert.ok(work);
  assert.equal((await executeWork(store, work, new AbortController().signal)).state, 'completed');
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM evidence').n, 1);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM findings').n, 0);
  assert.equal(store.one<{ n: number }>("SELECT count(*) AS n FROM actions WHERE work=? AND name='save_note'", work.id).n, 1);
  const refused = store.one<{ result: string }>("SELECT result FROM actions WHERE work=? AND name='record_finding'", work.id);
  assert.match(refused.result, /requires primary evidence/i);
  store.close();
});

test('the same wake cannot perpetuate itself without a new observation', async t => {
  const reason = 'Wait and repeat';
  const server = await provider((_body, index) => index === 0 || index === 2
    ? call('schedule_wake', { seconds: 12, reason }, 'wake-' + index) : answer('Resting.'));
  t.after(() => server.close());
  const store = new Store(fixture(t, server.url));
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'message', text: 'Start' });
  const signal = new AbortController().signal;
  const first = await executeWork(store, startWork(store)!, signal);
  assert.equal(first.state, 'completed');
  store.run("UPDATE work SET due=0 WHERE kind='wake'");
  const second = await executeWork(store, startWork(store)!, signal);
  assert.equal(second.state, 'completed');
  assert.deepEqual(second.calls, [{ name: 'schedule_wake', ok: false }]);
  assert.equal(store.get("SELECT id FROM work WHERE status='queued'"), undefined);
});

test('an identical failed action parks the loop without another model request', async t => {
  const server = await provider((_body, index) => call('read_file', { path: 'missing.txt' }, 'failed-' + index));
  t.after(() => server.close());
  const store = new Store(fixture(t, server.url));
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'message', text: 'Read a missing file.' });
  const result = await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000));
  assert.equal(result.state, 'blocked');
  assert.match(result.reason ?? '', /Repeated failed action: read_file/);
  assert.equal(server.requests.length, 2);
  assert.equal(store.one<{n: number}>('SELECT count(*) AS n FROM actions').n, 1);
  assert.equal(store.get('SELECT id FROM actions WHERE result IS NULL'), undefined);
  assert.equal(store.get("SELECT id FROM work WHERE status='queued'"), undefined);
});


test('completed context is scoped to its mission; unfinished provider calls do not enter the next visit', async t => {
  const server = await provider((_body, index) => index === 0
    ? answer('Old mission report only, unique sentinel alpha')
    : answer('New mission report'));
  t.after(() => server.close());
  const store = new Store(fixture(t, server.url));
  t.after(() => store.close()); store.acquireWorker();
  command(store, 'local', {type:'mission', text:'Old mission'});
  assert.equal((await executeWork(store,startWork(store)!,AbortSignal.timeout(5000))).state,'completed');
  command(store,'local',{type:'message',text:'Interrupted visit'});
  const incomplete=startWork(store)!;
  store.run(`INSERT INTO events(work,attempt,type,body,created) VALUES(?,?,'item',?,?)`,incomplete.id,incomplete.attempts,
    JSON.stringify({type:'item',item:{type:'tool_call',id:'unfinished',callId:'unclosed',toolName:'read_file',input:{path:'uncommitted'}}}),Date.now());
  finishWork(store,incomplete,'failed','interrupted',null);
  command(store,'local',{type:'message',text:'Resume old mission'});
  assert.equal((await executeWork(store,startWork(store)!,AbortSignal.timeout(5000))).state,'completed');
  assert.match(JSON.stringify(server.requests[1]),/unique sentinel alpha/);
  assert.doesNotMatch(JSON.stringify(server.requests[1]),/uncommitted|unclosed/);
  command(store,'local',{type:'mission',text:'Different mission'});
  assert.equal((await executeWork(store,startWork(store)!,AbortSignal.timeout(5000))).state,'completed');
  assert.doesNotMatch(JSON.stringify(server.requests[2]),/unique sentinel alpha|Resume old mission/);
});
