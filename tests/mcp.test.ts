import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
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
