import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ToolContext, ToolResult } from '@qduc/agent-core';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { listEvidence, saveEvidence } from '../src/state/evidence.ts';
import { command, finishWork, startWork } from '../src/state/work.ts';
import { researchTools } from '../src/tools/research.ts';

test('recall tools paginate UTF-8 evidence and findings within the byte limit', async t => {
  const base = mkdtempSync(join(tmpdir(), 'rei2-recall-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const config = configSchema.parse({
    stateDir: join(base, 'state'), trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: 'http://127.0.0.1:1', name: 'fixture', contextTokens: 8192,
      maxOutputTokens: 512, pricing: { kind: 'local' } },
    limits: { toolBytes: 256, maxToolCalls: 60, minWakeSeconds: 1 },
  });
  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();

  command(store, 'local', { type: 'message', text: 'Old research' });
  const oldWork = startWork(store);
  assert.ok(oldWork);
  const script = ('echo 🧪 — provenance / ').repeat(34);
  const content = ('independent UTF-8 evidence 🌱 café 漢字; ').repeat(38);
  const evidenceId = saveEvidence(store, oldWork.id, {
    kind: 'experiment', title: 'Trial', source: { script, target: 'docker' }, content,
  });
  const noteId = saveEvidence(store, oldWork.id, {
    kind: 'note', title: 'Trial ' + '📔'.repeat(70), source: { author: 'agent' }, content: 'Short note',
  });
  finishWork(store, oldWork, 'completed', null, null);
  store.run('INSERT INTO findings(work,claim,caveats,sources,created) VALUES(?,?,?,?,?)',
    oldWork.id, 'Older candidate', 'Older caveat', JSON.stringify([evidenceId]), Date.now());
  store.run('INSERT INTO findings(work,claim,caveats,sources,created) VALUES(?,?,?,?,?)',
    oldWork.id, 'Newer candidate', 'Newer caveat', JSON.stringify([evidenceId]), Date.now() + 1);

  command(store, 'local', { type: 'message', text: 'Recall the old evidence' });
  const work = startWork(store);
  assert.ok(work);
  const ctx = { store, work, fault: (_error: unknown) => {} };
  const tools = researchTools(ctx);
  const byName = new Map(tools.map(item => [item.spec.name, item]));
  const readEvidence = byName.get('read_evidence');
  const listFindings = byName.get('list_findings');
  assert.ok(readEvidence);
  assert.ok(listFindings);

  async function readPages(name: 'read_evidence' | 'list_findings' | 'find_evidence', initial: Record<string, unknown>, headers: string[] = []) {
    const tool = byName.get(name);
    assert.ok(tool);
    let input = initial;
    const pieces: string[] = [];
    let pages = 0;
    while (true) {
      const parsed = tool.parse(input);
      const toolContext: ToolContext = {
        app: {}, signal: new AbortController().signal, progress: () => {},
        runNested: async () => { throw new Error('Nested runs are not expected in recall tests'); },
      };
      const result: ToolResult = await tool.execute(parsed, toolContext);
      assert.equal(result.isError, false, result.output);
      assert.ok(Buffer.byteLength(result.output) <= config.limits.toolBytes);
      const newline = result.output.indexOf('\n');
      assert.ok(newline >= 0, 'each recall page has a header line');
      const header = result.output.slice(0, newline);
      headers.push(header);
      pieces.push(result.output.slice(newline + 1));
      pages++;
      assert.ok(pages < 12, 'recall should finish within 12 pages');
      const nextOffset = /(?:^|\s)nextOffset=(\d+)(?:\s|$)/.exec(header)?.[1];
      if (!nextOffset) break;
      input = { ...initial, offset: Number(nextOffset) };
    }
    return pieces.join('');
  }

  const sourceJson = await readPages('read_evidence', { id: evidenceId, part: 'source' });
  const sourceRecord = JSON.parse(sourceJson) as { source: Record<string, unknown> };
  assert.deepEqual(sourceRecord.source, { script, target: 'docker' });
  const contentText = await readPages('read_evidence', { id: evidenceId });
  assert.equal(contentText, content);
  const recentHeaders: string[] = [];
  const recent = await readPages('find_evidence', { query: 'trial' }, recentHeaders);
  assert.deepEqual(JSON.parse(recent), listEvidence(store, 'trial').map(row => ({ ...row })));
  assert.ok(recentHeaders.every(header => !/omit before/i.test(header)));
  const earlier = await readPages('find_evidence', { query: 'trial', before: noteId });
  assert.deepEqual(JSON.parse(earlier).map((row: { id: number }) => row.id), [evidenceId]);
  const noEvidenceBeforeHeaders: string[] = [];
  const noEvidenceBefore = await readPages('find_evidence', { query: 'trial', before: 1 }, noEvidenceBeforeHeaders);
  assert.deepEqual(JSON.parse(noEvidenceBefore), []);
  assert.match(noEvidenceBeforeHeaders[0] ?? '', /IDs below 1/i);
  assert.match(noEvidenceBeforeHeaders[0] ?? '', /omit before/i);
  const findingsHeaders: string[] = [];
  const findingsJson = await readPages('list_findings', {}, findingsHeaders);
  assert.deepEqual(JSON.parse(findingsJson).map((row: { claim: string }) => row.claim),
    ['Newer candidate', 'Older candidate']);
  assert.ok(findingsHeaders.every(header => !/omit before/i.test(header)));
  const olderOnly = await readPages('list_findings', { before: 2 });
  assert.deepEqual(JSON.parse(olderOnly).map((row: { claim: string }) => row.claim), ['Older candidate']);
  const noFindingsBeforeHeaders: string[] = [];
  const noFindingsBefore = await readPages('list_findings', { before: 1 }, noFindingsBeforeHeaders);
  assert.deepEqual(JSON.parse(noFindingsBefore), []);
  assert.match(noFindingsBeforeHeaders[0] ?? '', /IDs below 1/i);
  assert.match(noFindingsBeforeHeaders[0] ?? '', /omit before/i);

  finishWork(store, work, 'completed', null, null);
  const once = startWork(store, 'One shot');
  assert.ok(once);
  assert.equal(once.kind, 'once');
  const onceNames = researchTools({ store, work: once, fault: () => {} }).map(item => item.spec.name);
  assert.ok(!onceNames.includes('read_evidence'));
  assert.ok(!onceNames.includes('find_evidence'));
  assert.ok(!onceNames.includes('list_findings'));
});
