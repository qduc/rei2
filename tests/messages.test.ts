import assert from 'node:assert/strict';
import test from 'node:test';
import { chatMessages } from '../src/runtime/messages.ts';

type Request = Parameters<typeof chatMessages>[0];
const itemId = (value: string) => value as Request['input'][number]['id'];
const callId = (value: string) => value as Extract<Request['input'][number], { type: 'tool_call' }>['callId'];
const request = (input: Request['input'], instructions = ''): Request => ({
  model: { provider: 'test', model: 'test' }, instructions, input, tools: [],
});

test('maps instructions, text, summary, and skips reasoning', () => {
  assert.deepEqual(chatMessages(request([
    { type: 'user_message', id: itemId('u'), content: [{ type: 'text', text: ' first ' }, { type: 'text', text: 'second\n' }] },
    { type: 'reasoning', id: itemId('r'), summary: 'hidden' },
    { type: 'assistant_message', id: itemId('a'), content: [{ type: 'text', text: ' answer ' }] },
    { type: 'summary', id: itemId('s'), text: 'earlier facts', replaces: [] },
  ], 'system prompt')), [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: ' first \nsecond\n' },
    { role: 'assistant', content: ' answer ' },
    { role: 'user', content: 'Prior context:\nearlier facts' },
  ]);
});

test('groups parallel calls and preserves exact result output and order', () => {
  const a = callId('call-a');
  const b = callId('call-b');
  assert.deepEqual(chatMessages(request([
    { type: 'tool_call', id: itemId('a1'), callId: a, toolName: 'read', input: { path: 'a' } },
    { type: 'tool_call', id: itemId('b1'), callId: b, toolName: 'write', input: { n: 2 } },
    { type: 'tool_result', id: itemId('ra'), callId: a, output: ' exact\n', isError: false },
    { type: 'tool_result', id: itemId('rb'), callId: b, output: 'failure text', isError: true },
  ])), [
    { role: 'assistant', content: null, tool_calls: [
      { id: a, type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
      { id: b, type: 'function', function: { name: 'write', arguments: '{"n":2}' } },
    ] },
    { role: 'tool', tool_call_id: a, content: ' exact\n' },
    { role: 'tool', tool_call_id: b, content: 'failure text' },
  ]);
});

test('rejects duplicate, dangling, and unmatched tool pairs', () => {
  const call = { type: 'tool_call', id: itemId('c'), callId: callId('same'), toolName: 'x', input: {} } as const;
  const result = { type: 'tool_result', id: itemId('r'), callId: call.callId, output: '', isError: false } as const;
  assert.throws(() => chatMessages(request([call, call])), /Duplicate tool call id/);
  assert.throws(() => chatMessages(request([call])), /Unmatched tool calls/);
  assert.throws(() => chatMessages(request([result])), /no matching call/);
  assert.doesNotThrow(() => chatMessages(request([call, result, call, result])));
});

test('rejects non-text content and provider-specific input', () => {
  assert.throws(() => chatMessages(request([
    { type: 'user_message', id: itemId('u'), content: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }] },
  ])), /Unsupported image content part/);
  assert.throws(() => chatMessages(request([
    { type: 'provider_input', id: itemId('p'), provider: 'x', input: {} },
  ])), /Unsupported provider_input item/);
});
