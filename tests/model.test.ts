import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelRequest } from '@qduc/agent-core';
import { configSchema } from '../src/config.ts';
import { createModel } from '../src/runtime/model.ts';
import { answer, call, provider } from './helpers/provider.ts';

function config(url: string, requestMs?: number) {
  return configSchema.parse({
    stateDir: '/tmp/example',
    model: { url, name: 'fixture', contextTokens: 8192, pricing: { kind: 'local' } },
    ...(requestMs === undefined ? {} : { limits: { requestMs } }),
  });
}

function request(input: ModelRequest['input'] = [], tools: ModelRequest['tools'] = []): ModelRequest {
  return {
    model: { provider: 'test', model: 'fixture' }, instructions: 'be useful', input, tools,
  };
}

async function events(model: ReturnType<typeof createModel>, req = request(), signal = new AbortController().signal,
  onDispatched?: () => void) {
  const received = [];
  for await (const event of model.stream(req, signal, onDispatched)) received.push(event);
  return received;
}

test('maps assistant text and settles provider usage', async () => {
  const fixture = await provider(() => answer('hello'));
  const settlements: unknown[] = [];
  try {
    const model = createModel(config(fixture.url), undefined, () => usage => settlements.push(usage));
    const output = await events(model);
    assert.equal(Object.hasOwn(fixture.requests[0], 'reasoning_effort'), false);
    assert.deepEqual(output.map(event => event.type), ['usage', 'item', 'done']);
    assert.deepEqual(output[0], { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 } });
    assert.deepEqual(output[1], { type: 'item', item: {
      type: 'assistant_message', id: (output[1] as { item: { id: string } }).item.id,
      content: [{ type: 'text', text: 'hello' }],
    } });
    assert.deepEqual(output[2], { type: 'done', stopReason: 'end_turn' });
    assert.deepEqual(settlements, [{ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }]);
  } finally { await fixture.close(); }
});

test('maps tool calls and sends the tool schema', async () => {
  const fixture = await provider(() => call('lookup', { key: 'v' }, 'call-real'));
  try {
    const model = createModel(config(fixture.url), undefined, () => () => {});
    const output = await events(model, request([], [{
      name: 'lookup', description: 'Find a value', inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    }]));
    const sentTool = fixture.requests[0]?.tools?.[0];
    assert.deepEqual(sentTool, {
      type: 'function', function: {
        name: 'lookup', description: 'Find a value',
        parameters: { type: 'object', properties: { key: { type: 'string' } } },
      },
    });
    const item = output.find(event => event.type === 'item');
    assert.equal(item?.type, 'item');
    if (item?.type === 'item') assert.deepEqual(item.item, {
      type: 'tool_call', id: item.item.id, callId: 'call-real', toolName: 'lookup', input: { key: 'v' },
    });
    const last = output.at(-1);
    assert.equal(last?.type, 'done');
    if (last?.type === 'done') assert.equal(last.stopReason, 'tool_use');
  } finally { await fixture.close(); }
});

test('sends configured reasoning effort on buffered function calls', async () => {
  const fixture = await provider(() => call('lookup', { key: 'v' }, 'call-effort'));
  try {
    const configured = configSchema.parse({
      stateDir: '/tmp/example',
      model: {
        url: fixture.url, name: 'fixture', contextTokens: 8192,
        maxOutputTokens: 512, tokenField: 'max_completion_tokens',
        reasoningEffort: 'none', pricing: { kind: 'local' },
      },
    });
    const model = createModel(configured, undefined, () => () => {});
    await events(model, request([], [{
      name: 'lookup', description: 'Find a value', inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    }]));

    const [body] = fixture.requests;
    assert.ok(body);
    assert.equal(body.reasoning_effort, 'none');
    assert.equal(body.max_completion_tokens, 512);
    assert.equal(body.stream, false);
    assert.equal(body.tools?.[0]?.type, 'function');
    assert.equal(body.tools?.[0]?.function.name, 'lookup');
  } finally { await fixture.close(); }
});

test('reserves before dispatch and settles after the response usage arrives', async () => {
  const order: string[] = [];
  const fixture = await provider(() => { order.push('http'); return answer('ok'); });
  try {
    const model = createModel(config(fixture.url), undefined, () => {
      order.push('reserve');
      return () => order.push('settle');
    });
    await events(model, request(), new AbortController().signal, () => order.push('dispatch'));
    assert.deepEqual(order, ['reserve', 'dispatch', 'http', 'settle']);
  } finally { await fixture.close(); }
});

test('missing usage and invalid or incomplete tool batches emit no item', async () => {
  const missingUsage = { ...(answer('x') as Record<string, unknown>) };
  delete missingUsage.usage;
  const malformed = call('lookup', {}, 'bad-json') as { choices: Array<{ message: { tool_calls: Array<{ function: { arguments: string } }> } }> };
  malformed.choices[0]!.message.tool_calls[0]!.function.arguments = '{';
  const truncated = call('lookup', {}, 'truncated') as { choices: Array<{ finish_reason: string }> };
  truncated.choices[0]!.finish_reason = 'length';
  const duplicate = call('lookup', {}, 'same') as { choices: Array<{ message: { tool_calls: unknown[] }; finish_reason: string }> };
  duplicate.choices[0]!.message.tool_calls.push({
    id: 'same', type: 'function', function: { name: 'other', arguments: '{}' },
  });
  const responses = [missingUsage, malformed, truncated, duplicate];
  const fixture = await provider((_body, index) => responses[index]);
  try {
    for (let i = 0; i < responses.length; i++) {
      const model = createModel(config(fixture.url), undefined, () => () => {});
      const seen: string[] = [];
      await assert.rejects(async () => {
        for await (const event of model.stream(request(), new AbortController().signal)) seen.push(event.type);
      });
      assert.equal(seen.includes('item'), false);
    }
  } finally { await fixture.close(); }
});

test('a retryable 429 makes one HTTP request for one stream', async () => {
  const fixture = await provider((_body, _index, response) => { response.writeHead(429).end(); });
  try {
    const model = createModel(config(fixture.url), undefined, () => () => {});
    await assert.rejects(async () => { for await (const _event of model.stream(request(), new AbortController().signal)) {} });
    assert.equal(fixture.requests.length, 1);
  } finally { await fixture.close(); }
});

test('a throwing reservation refuses before dispatch', async () => {
  const fixture = await provider(() => answer('should not arrive'));
  let dispatched = false;
  try {
    const model = createModel(config(fixture.url), undefined, () => { throw new Error('reserve failed'); });
    await assert.rejects(async () => {
      for await (const _event of model.stream(request(), new AbortController().signal, () => { dispatched = true; })) {}
    });
    assert.equal(dispatched, false);
    assert.equal(fixture.requests.length, 0);
  } finally { await fixture.close(); }
});

test('abort cancels a hung provider request', async () => {
  const arrived = Promise.withResolvers<void>();
  const fixture = await provider(() => {
    arrived.resolve();
    return new Promise<never>(() => {});
  });
  const controller = new AbortController();
  try {
    const model = createModel(config(fixture.url, 2_000), undefined, () => () => {});
    const pending = events(model, request(), controller.signal);
    const outcome = pending.then(
      () => ({ kind: 'completed' as const }),
      error => ({ kind: 'failed' as const, error }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      arrived.promise.then(() => ({ kind: 'arrived' as const })),
      outcome,
      new Promise<{ kind: 'timeout' }>(resolve => { timer = setTimeout(() => resolve({ kind: 'timeout' }), 1_000); }),
    ]);
    if (timer) clearTimeout(timer);
    assert.equal(first.kind, 'arrived', first.kind === 'failed' ? String(first.error) : 'request did not arrive');
    controller.abort();
    await assert.rejects(pending);
    assert.equal(fixture.requests.length, 1);
  } finally { controller.abort(); await fixture.close(); }
});

test('does not follow an unexpected HTTP redirect', async () => {
  const target = await provider(() => answer('redirect target'));
  const fixture = await provider((_body, _index, response) => {
    response.writeHead(302, { location: target.url }).end();
  });
  try {
    const model = createModel(config(fixture.url), undefined, () => () => {});
    await assert.rejects(async () => { for await (const _event of model.stream(request(), new AbortController().signal)) {} });
    assert.equal(fixture.requests.length, 1);
    assert.equal(target.requests.length, 0);
  } finally { await fixture.close(); await target.close(); }
});
