import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { configSchema } from '../src/config.ts';
import { Store, digest } from '../src/state/db.ts';
import { saveEvidence } from '../src/state/evidence.ts';
import { enqueue } from '../src/state/work.ts';
import { mcp } from '../src/web/mcp.ts';

function setup() {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-mcp-test-'));
  const config = configSchema.parse({
    stateDir,
    model: {
      url: 'http://127.0.0.1:12345/v1/chat/completions',
      name: 'fixture',
      contextTokens: 4096,
      pricing: { kind: 'local' },
    },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
  const store = new Store(config);
  const handler = mcp(store);
  const makeClient = async (scopes: string[]) => {
    const client = new Client({ name: 'rei2-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL('http://mcp.invalid/mcp'), {
      fetch: (input, init) => handler.fetch(input instanceof Request ? input : new Request(input, init), {
        authInfo: { token: 'test', clientId: 'test-client', scopes },
      }),
    });
    await client.connect(transport);
    return { client, transport };
  };
  return {
    stateDir,
    store,
    makeClient,
    cleanup() {
      store.close();
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

function textJson(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  assert.equal(first?.type, 'text');
  assert.equal(typeof first.text, 'string');
  return JSON.parse(first.text!);
}

test('MCP reader and control clients share state with scoped tools and idempotent commands', async (t) => {
  const f = setup();
  t.after(() => f.cleanup());

  const reader = await f.makeClient(['read']);
  t.after(async () => { await reader.client.close(); });
  const readerTools = await reader.client.listTools();
  const readerNames = readerTools.tools.map((tool) => tool.name);
  for (const name of ['status', 'work', 'findings', 'evidence', 'search_evidence']) {
    assert.ok(readerNames.includes(name), `reader should see ${name}`);
  }
  assert.equal(readerNames.includes('message'), false);
  assert.equal(readerNames.includes('control'), false);
  await assert.rejects(reader.client.callTool({
    name: 'control', arguments: { requestId: 'reader-pause', action: 'pause' },
  }));

  const control = await f.makeClient(['read', 'control']);
  try {
    const controlTools = await control.client.listTools();
    assert.ok(controlTools.tools.some((tool) => tool.name === 'message'));
    assert.ok(controlTools.tools.some((tool) => tool.name === 'control'));
    const args = { requestId: 'request-1', text: 'A request visible from work lookup.' };
    const first = textJson(await control.client.callTool({ name: 'message', arguments: args })) as { request: string; work: number };
    assert.equal(first.request, args.requestId);
    assert.equal(typeof first.work, 'number');

    await control.client.close();
    const reconnected = await f.makeClient(['read', 'control']);
    try {
      const duplicate = textJson(await reconnected.client.callTool({ name: 'message', arguments: args })) as typeof first;
      assert.deepEqual(duplicate, first);
      const item = textJson(await reconnected.client.callTool({ name: 'work', arguments: { id: first.work } })) as { prompt: string };
      assert.equal(item.prompt, args.text);
      const paused = textJson(await reconnected.client.callTool({
        name: 'control', arguments: { requestId: 'request-pause', action: 'pause' },
      })) as { mode: string };
      assert.equal(paused.mode, 'paused');
    } finally {
      await reconnected.client.close();
    }
  } finally {
    await control.client.close();
  }

  const freshReader = await f.makeClient(['read']);
  try {
    const status = textJson(await freshReader.client.callTool({ name: 'status', arguments: {} })) as { mode: string };
    assert.equal(status.mode, 'paused');
  } finally {
    await freshReader.client.close();
  }
});

test('MCP readers search evidence and page long UTF-8 observations without charges', async (t) => {
  const f = setup();
  t.after(() => f.cleanup());

  const work = f.store.transaction(() => enqueue(f.store, 'once', 'Local pagination fixture', Date.now()));
  const content = 'a'.repeat(23_999) + '😀' + 'b'.repeat(32_000);
  const source = { url: 'https://fixture.invalid/observation', capturedAt: '2026-12-21', note: 'exact provenance' };
  const evidenceId = saveEvidence(f.store, work, {
    kind: 'observation', title: 'boundaryneedle long observation', content, source,
  });
  saveEvidence(f.store, work, { kind: 'note', title: 'other fixture note', content: 'secondary evidence', source: { note: 'second' } });
  saveEvidence(f.store, work, { kind: 'source', title: 'third fixture source', content: 'tertiary evidence', source: { note: 'third' } });

  assert.equal(f.store.get('SELECT id FROM charges'), undefined);
  const reader = await f.makeClient(['read']);
  try {
    const matches = textJson(await reader.client.callTool({
      name: 'search_evidence', arguments: { query: 'boundaryneedle', before: evidenceId + 1 },
    })) as Array<{ id: number; title: string }>;
    assert.deepEqual(matches.map(({ id, title }) => ({ id, title })), [
      { id: evidenceId, title: 'boundaryneedle long observation' },
    ]);
    const older = textJson(await reader.client.callTool({
      name: 'search_evidence', arguments: { query: 'boundaryneedle', before: evidenceId },
    })) as unknown[];
    assert.deepEqual(older, []);

    let offset = 0;
    let reconstructed = '';
    let pages = 0;
    while (true) {
      const result = textJson(await reader.client.callTool({
        name: 'evidence', arguments: { id: evidenceId, offset },
      })) as { content: string; digest: string; source: typeof source; nextOffset: number | null };
      assert.ok(Buffer.byteLength(result.content, 'utf8') <= 24_000);
      assert.equal(result.digest, digest(content));
      assert.deepEqual(result.source, source);
      reconstructed += result.content;
      pages++;
      if (result.nextOffset === null) break;
      assert.ok(result.nextOffset > offset);
      offset = result.nextOffset;
    }
    assert.ok(pages >= 3);
    assert.equal(reconstructed, content);
    assert.equal(Buffer.byteLength(content, 'utf8'), 56_003);

    const split = await reader.client.callTool({ name: 'evidence', arguments: { id: evidenceId, offset: 24_000 } });
    assert.equal(split.isError, true);
    const invalid = await reader.client.callTool({ name: 'evidence', arguments: { id: evidenceId, offset: content.length + 1 } });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0]?.type === 'text' ? invalid.content[0].text ?? '' : '', /Offset exceeds evidence length/);
  } finally {
    await reader.client.close();
  }
  assert.equal(f.store.get('SELECT id FROM charges'), undefined);
});

test('MCP distinguishes an unknown ID from a damaged source when following a citation', async (t) => {
  const f = setup();
  t.after(() => f.cleanup());

  const work = f.store.transaction(() => {
    const id = enqueue(f.store, 'once', 'Evidence integrity fixture', Date.now());
    f.store.run("UPDATE work SET status='completed',output=?,finished=? WHERE id=?", 'fixture complete', Date.now(), id);
    return id;
  });
  const fileId = saveEvidence(f.store, work, {
    kind: 'file', title: 'Fixture source file', content: 'file observation', source: { path: 'fixture.txt' },
  });
  const experimentText = 'experiment observation: simulated result 42';
  const experimentId = saveEvidence(f.store, work, {
    kind: 'experiment', title: 'Fixture experiment', content: experimentText, source: { note: 'simulated run' },
  });
  const experimentWithInputId = saveEvidence(f.store, work, {
    kind: 'experiment', title: 'Fixture experiment with input', content: 'derived result',
    source: { input: { id: fileId, digest: digest('file observation') } },
  });
  f.store.run('INSERT INTO findings(work,claim,caveats,sources,created) VALUES(?,?,?,?,?)',
    work, 'Fixture claim', 'Synthetic data', JSON.stringify([fileId, experimentId]), Date.now());

  const reader = await f.makeClient(['read']);
  try {
    const workItem = textJson(await reader.client.callTool({ name: 'work', arguments: { id: work } })) as {
      evidence: Array<{ id: number; kind: string; inputEvidenceId?: number | null }>;
      findings: Array<{ id: number; sources: number[] }>;
      followUps: unknown[];
    };
    assert.deepEqual(workItem.evidence, [
      { id: fileId, kind: 'file' },
      { id: experimentId, kind: 'experiment', inputEvidenceId: null },
      { id: experimentWithInputId, kind: 'experiment', inputEvidenceId: fileId },
    ]);
    assert.deepEqual(workItem.findings, [{ id: 1, sources: [fileId, experimentId] }]);
    assert.deepEqual(workItem.followUps, []);

    const guessed = await reader.client.callTool({ name: 'evidence', arguments: { id: experimentId + 1000 } });
    assert.equal(guessed.isError, true);
    const guessedText = guessed.content[0]?.type === 'text' ? guessed.content[0].text ?? '' : '';
    assert.match(guessedText, /Unknown evidence ID/);
    assert.match(guessedText, /sources/);

    const listed = textJson(await reader.client.callTool({ name: 'findings', arguments: {} })) as Array<{ sources: number[] }>;
    const citedId = listed[0]?.sources.at(-1);
    assert.equal(citedId, experimentId);
    const valid = textJson(await reader.client.callTool({ name: 'evidence', arguments: { id: citedId } })) as {
      content: string; digest: string;
    };
    assert.equal(valid.content, experimentText);
    assert.equal(valid.digest, digest(experimentText));

    const corruptedText = 'tampered simulated observation contents';
    f.store.run('UPDATE evidence SET content=? WHERE id=?', corruptedText, citedId);
    const damaged = await reader.client.callTool({ name: 'evidence', arguments: { id: citedId } });
    assert.equal(damaged.isError, true);
    const damagedText = damaged.content[0]?.type === 'text' ? damaged.content[0].text ?? '' : '';
    assert.match(damagedText, /digest mismatch/);
    assert.equal(damagedText.includes(corruptedText), false);
  } finally {
    await reader.client.close();
  }
  assert.equal(f.store.get('SELECT id FROM charges'), undefined);
});

test('MCP work reads completed output in UTF-8 pages using returned string offsets', async (t) => {
  const f = setup();
  t.after(() => f.cleanup());

  const pendingId = f.store.transaction(() => enqueue(f.store, 'once', 'Pending output fixture', Date.now()));
  const output = 'a'.repeat(32_767) + '😀' + 'b'.repeat(32_765) + '😀' + 'c'.repeat(32_770);
  const completedId = f.store.transaction(() => {
    const id = enqueue(f.store, 'once', 'Completed output fixture', Date.now());
    f.store.run("UPDATE work SET status='completed',output=?,finished=? WHERE id=?", output, Date.now(), id);
    return id;
  });

  const reader = await f.makeClient(['read']);
  try {
    const pending = textJson(await reader.client.callTool({ name: 'work', arguments: { id: pendingId } })) as {
      output: string | null; nextOffset: number | null; truncated: boolean;
      findings: unknown[];
    };
    assert.deepEqual(pending.findings, []);
    assert.equal(pending.output, null);
    assert.equal(pending.nextOffset, null);
    assert.equal(pending.truncated, false);

    let offset = 0;
    let reconstructed = '';
    let pages = 0;
    while (true) {
      const page = textJson(await reader.client.callTool({
        name: 'work', arguments: offset === 0 ? { id: completedId } : { id: completedId, offset },
      })) as { output: string | null; nextOffset: number | null; truncated: boolean };
      assert.equal(typeof page.output, 'string');
      assert.ok(Buffer.byteLength(page.output!, 'utf8') <= 32_768);
      reconstructed += page.output;
      pages++;
      assert.equal(page.truncated, page.nextOffset !== null);
      if (page.nextOffset === null) break;
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.ok(pages > 2);
    assert.equal(reconstructed, output);
    assert.equal(Buffer.byteLength(output, 'utf8'), 98_310);

    const split = await reader.client.callTool({ name: 'work', arguments: { id: completedId, offset: 32_768 } });
    assert.equal(split.isError, true);
    const outOfRange = await reader.client.callTool({ name: 'work', arguments: { id: completedId, offset: output.length + 1 } });
    assert.equal(outOfRange.isError, true);
    const negative = await reader.client.callTool({ name: 'work', arguments: { id: completedId, offset: -1 } });
    assert.equal(negative.isError, true);
  } finally {
    await reader.client.close();
  }
});
