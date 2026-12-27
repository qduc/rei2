import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { digest, Store } from '../src/state/db.ts';
import { evidence } from '../src/state/evidence.ts';
import { command, startWork } from '../src/state/work.ts';
import { executeWork } from '../src/worker.ts';
import { answer, call, provider } from './helpers/provider.ts';

test('worker persists real local compaction and retains earlier evidence', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'rei2-compaction-state-'));
  const readRoot = await mkdtemp(join(tmpdir(), 'rei2-compaction-files-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(readRoot, { recursive: true, force: true });
  });
  const contents = ['amber', 'cobalt', 'umber', 'indigo', 'sienna'].map((word, i) => `${word} evidence ${i}: ` + (word + '-detail ').repeat(220));
  for (let i = 0; i < contents.length; i++) await writeFile(join(readRoot, `note-${i}.txt`), contents[i]);
  // Script progress independently of the retained tail. After compaction,
  // counting tool calls still in the request would reissue old reads.
  let next = 0;
  let compactions = 0;
  const fixture = await provider(body => {
    if (body.messages.some(message => message.content?.includes('You compact historical conversation data'))) {
      compactions++;
      return answer([
        '## Current goal and success criteria',
        'Read five files and retain first evidence.',
        '## User constraints and corrections',
        'None.',
        '## Decisions and rejected alternatives',
        'None.',
        '## Completed work and observed results',
        'Read earlier files; evidence #1 remains available.',
        '## Relevant files, symbols, commands, and identifiers',
        'Evidence #1.',
        '## Tool side effects already performed',
        'Read files in the permitted temporary directory.',
        '## Errors, blockers, open questions, and next actions',
        'Continue reading files and retrieve evidence #1.',
      ].join('\n'));
    }
    const step = next++;
    if (step < contents.length) return call('read_file', { path: `note-${step}.txt` }, `read-${step}`);
    if (step === contents.length) return call('read_evidence', { id: 1 }, 'retrieve-first');
    return answer('Finished with the retained evidence.');
  });
  t.after(() => fixture.close());
  const config = configSchema.parse({
    stateDir, readRoot,
    model: { url: fixture.url, name: 'fixture', contextTokens: 4096, maxOutputTokens: 128, pricing: { kind: 'local' } },
    limits: { maxModelCalls: 16, maxToolCalls: 16 },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
  let store = new Store(config);
  store.acquireWorker();
  t.after(() => store.close());
  const workId = command(store, 'local', { type: 'message', text: 'Read all five files and keep the first evidence retrievable.' }, 'compact-turn').work!;
  const work = startWork(store)!;
  const result = await executeWork(store, work, new AbortController().signal);
  assert.equal(result.state, 'completed', result.reason ?? '');
  assert.ok(compactions > 0);
  assert.equal(result.evidence.length, contents.length);
  assert.deepEqual(result.calls.at(-1), { name: 'read_evidence', ok: true });
  assert.equal(fixture.requests.length, contents.length + 2 + compactions);
  const replacements = store.all<{ body: string }>("SELECT body FROM events WHERE work=? AND type='history_replaced'", workId);
  assert.ok(replacements.length > 0);
  assert.equal(JSON.parse(replacements[0].body).reason, 'compaction');
  const first = evidence(store, result.evidence[0]!.id);
  assert.equal(first.digest, digest(contents[0]));
  assert.equal(first.content, contents[0]);
  assert.equal(result.usage.requests, fixture.requests.length);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM charges WHERE work=?', workId).n, fixture.requests.length);
  const terminal = JSON.parse(store.one<{body: string}>("SELECT body FROM events WHERE work=? AND type='turn_ended'", workId).body);
  assert.ok(terminal.sessionHistory.some((item: {type: string; replaces?: string[]}) => item.type === 'summary' && item.replaces?.length));
  // Wake/message resumes the compacted conversation after a process restart,
  // not the original raw transcript, and earlier evidence remains addressable.
  const priorCalls = fixture.requests.length;
  store.close();
  store = new Store(config); store.acquireWorker();
  command(store, 'local', {type: 'message', text: 'Continue from the compacted context.'}, 'next-visit');
  assert.equal((await executeWork(store, startWork(store)!, AbortSignal.timeout(10_000))).state, 'completed');
  const resumed = fixture.requests.slice(priorCalls);
  assert.ok(resumed.some(body => JSON.stringify(body.messages).includes('Evidence #1.')));
  assert.equal(evidence(store, result.evidence[0]!.id).digest, digest(contents[0]));
});
