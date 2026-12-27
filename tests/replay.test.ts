import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { Store } from '../src/state/db.ts';
import { command, startWork } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

test('replay reuses cached evidence while a scheduled wake reads fresh source', async t => {
  const base = mkdtempSync(join(tmpdir(), 'rei2-replay-'));
  const stateDir = join(base, 'state');
  const readRoot = join(base, 'input');
  mkdirSync(readRoot, { mode: 0o700 });
  const source = join(readRoot, 'original.txt');
  writeFileSync(source, 'source-a');
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const fixtureServer = await provider((_body, index) => {
    switch (index) {
      case 0: return call('read_file', { path: 'original.txt' }, 'read-first');
      case 1: return call('schedule_wake', { seconds: 120, reason: 'Compare fresh source' }, 'wake-first');
      case 2:
        writeFileSync(source, 'source-b');
        return call('read_file', { path: 'original.txt' }, 'read-replay');
      case 3: return answer('The replay retained its original evidence.');
      case 4: return call('read_file', { path: 'original.txt' }, 'read-after-wake');
      default: return answer('The scheduled wake checked the updated source.');
    }
  });
  t.after(() => fixtureServer.close());
  const config = configSchema.parse({
    stateDir, readRoot, trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: fixtureServer.url, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512,
      pricing: { kind: 'local' } },
    limits: { maxModelCalls: 8, maxToolCalls: 12, minWakeSeconds: 1, turnMs: 30_000, requestMs: 5_000 },
  });
  let store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'mission', text: 'Read original.txt, schedule a follow-up, and compare the repeated read.' }, 'replay-mission');

  const firstWork = startWork(store);
  assert.ok(firstWork);
  const firstResult = await executeWork(store, firstWork, new AbortController().signal);
  assert.equal(firstResult.state, 'completed');
  const initialReadReply = fixtureServer.requests[1]?.messages.filter(message => message.role === 'tool').at(-1);
  assert.ok(initialReadReply);
  assert.match(initialReadReply.content ?? '', /#1/);
  const firstReadResult = store.one<{ result: string }>(
    "SELECT result FROM actions WHERE work=? AND name='read_file' ORDER BY id LIMIT 1", firstWork.id);
  assert.match(firstReadResult.result, /source-a/);
  const wakeAction = store.one<{ result: string }>(
    "SELECT result FROM actions WHERE work=? AND name='schedule_wake'", firstWork.id);
  assert.match(wakeAction.result, /Next wake at/i);
  assert.match(wakeAction.result, /current/i);
  const replayBody = fixtureServer.requests[3];
  assert.ok(replayBody);
  const replayReply = replayBody.messages.filter(message => message.role === 'tool').at(-1);
  assert.ok(replayReply);
  assert.match(replayReply.content ?? '', /Cached result/i);
  assert.match(replayReply.content ?? '', /#1/);
  assert.match(replayReply.content ?? '', /source-a/);
  assert.doesNotMatch(replayReply.content ?? '', /source-b/);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM evidence').n, 1);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM actions WHERE work=?', firstWork.id).n, 2);

  // A process restart must not lose or rewrite the completed conversation.
  store.close();
  store = new Store(config);
  store.acquireWorker();
  store.run("UPDATE work SET due=? WHERE kind='wake'", Date.now() - 1);
  const secondWork = startWork(store);
  assert.ok(secondWork);
  const secondResult = await executeWork(store, secondWork, new AbortController().signal);
  assert.equal(secondResult.state, 'completed');
  const secondBody = fixtureServer.requests[4];
  assert.ok(secondBody);
  assert.deepEqual(secondBody.messages.slice(0, replayBody.messages.length), replayBody.messages,
    'the last request is an exact prefix after restart (before new visit data)');
  assert.match(JSON.stringify(secondBody.messages), /The replay retained its original evidence/);
  const systemMessage = secondBody.messages.filter(message => message.role === 'user' && message.content?.startsWith('Current visit state')).at(-1);
  assert.ok(systemMessage);
  assert.match(systemMessage.content ?? '', /scheduled wake/i);
  const freshReply = fixtureServer.requests[5]?.messages.filter(message => message.role === 'tool').at(-1);
  assert.ok(freshReply);
  assert.match(freshReply.content ?? '', /#2/);
  assert.match(freshReply.content ?? '', /source-b/);
  assert.doesNotMatch(freshReply.content ?? '', /Cached result/i);
  const freshRead = store.one<{ result: string }>(
    "SELECT result FROM actions WHERE work=? AND name='read_file'", secondWork.id);
  assert.match(freshRead.result, /source-b/);
  assert.doesNotMatch(freshRead.result, /Cached result/i);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM evidence').n, 2);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM actions WHERE work=?', secondWork.id).n, 1);
  assert.equal(fixtureServer.requests.length, 6);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM charges').n, 6);
});
