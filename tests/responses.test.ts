import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Item, ModelRequest } from '@qduc/agent-core';
import { configSchema } from '../src/config.ts';
import { createModel } from '../src/runtime/model.ts';
import { responses } from '../src/runtime/responses.ts';

function config(url: string) {
  return configSchema.parse({
    stateDir: '/tmp/example',
    model: { api: 'responses', url, name: 'fixture', contextTokens: 8192,
      maxOutputTokens: 300, reasoningEffort: 'medium', pricing: { kind: 'local' } },
  });
}

function request(input: Item[] = []): ModelRequest {
  return { model: { provider: 'test', model: 'fixture' }, instructions: 'be useful', input,
    tools: [{ name: 'lookup', description: 'Find a value', inputSchema: {
      type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false,
    } }], maxOutputTokens: 250 };
}

async function fixture(replies: unknown[]) {
  const bodies: Record<string, unknown>[] = [];
  let index = 0;
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/responses') return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(replies[index++]));
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  return { bodies, url: `http://127.0.0.1:${port}/v1/responses`, close: async () => {
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  } };
}

const firstResponse = {
  object: 'response', status: 'completed', usage: { input_tokens: 120, output_tokens: 25 },
  output: [
    { id: 'rs_a', type: 'reasoning', encrypted_content: 'opaque-test-only', summary: [] },
    { id: 'fc_a', type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"key":"sample"}', status: 'completed' },
  ],
};

function response(output: unknown[], status = 'completed', usage: unknown = { input_tokens: 1, output_tokens: 1 }) {
  return { object: 'response', status, usage, output };
}
function functionCall(id: string, callId: string, args: string) {
  return { id, type: 'function_call', call_id: callId, name: 'lookup', arguments: args, status: 'completed' };
}

async function events(model: ReturnType<typeof createModel>, req: ModelRequest) {
  const result = [];
  for await (const event of model.stream(req, new AbortController().signal)) result.push(event);
  return result;
}

test('sends Responses wire shape and roundtrips encrypted reasoning with calls', async () => {
  const fixtureServer = await fixture([firstResponse, {
    object: 'response', status: 'completed', usage: { input_tokens: 130, output_tokens: 8 },
    output: [{ id: 'msg_b', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Found it.' }] }],
  }]);
  const settlements: unknown[] = [];
  try {
    const model = createModel(config(fixtureServer.url), undefined, () => usage => settlements.push(usage));
    const first = await events(model, request([{ type: 'user_message', id: 'u1' as Item['id'], content: [{ type: 'text', text: 'Look this up.' }] }]));
    const body = fixtureServer.bodies[0]!;
    assert.equal(body.max_output_tokens, 250);
    assert.equal(body.store, false);
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.instructions, 'be useful');
    assert.equal('messages' in body || 'max_tokens' in body || 'max_completion_tokens' in body, false);
    assert.equal(body.stream, false);
    assert.deepEqual(body.reasoning, { effort: 'medium' });
    assert.deepEqual(body.include, ['reasoning.encrypted_content']);
    assert.deepEqual(body.input, [{ type: 'message', role: 'user', content: 'Look this up.' }]);
    assert.deepEqual(body.tools, [{ type: 'function', name: 'lookup', description: 'Find a value', parameters: {
      type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false,
    }, strict: false }]);
    const call = first.find(event => event.type === 'item' && event.item.type === 'tool_call');
    assert.ok(call?.type === 'item' && call.item.type === 'tool_call');
    assert.equal(JSON.stringify(first).includes('opaque-test-only'), false);
    const secondInput: Item[] = [call.item, {
      type: 'tool_result', id: 'tr1' as Item['id'], callId: call.item.callId, output: 'value', isError: false,
    }];
    const second = await events(model, request(secondInput));
    const body2 = fixtureServer.bodies[1]!;
    const sent = body2.input as Array<Record<string, unknown>>;
    assert.deepEqual(sent.map(item => item.type), ['reasoning', 'function_call', 'function_call_output']);
    assert.equal((sent[0] as { encrypted_content?: string }).encrypted_content, 'opaque-test-only');
    assert.equal((sent[1] as { call_id?: string }).call_id, 'call_a');
    assert.equal((sent[2] as { call_id?: string }).call_id, 'call_a');
    assert.equal(Object.hasOwn(body2, 'previous_response_id'), false);
    assert.ok(second.some(event => event.type === 'item' && event.item.type === 'assistant_message' && event.item.content[0]?.type === 'text' && event.item.content[0].text === 'Found it.'));
    assert.deepEqual(settlements, [
      { inputTokens: 120, outputTokens: 25, cachedInputTokens: 0 },
      { inputTokens: 130, outputTokens: 8, cachedInputTokens: 0 },
    ]);
  } finally { await fixtureServer.close(); }
});

test('settles incomplete Responses usage without releasing items', async () => {
  const fixtureServer = await fixture([response([
    { id: 'msg', type: 'message', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'partial' }] },
  ], 'incomplete', { input_tokens: 9, output_tokens: 2 })]);
  const settlements: unknown[] = [];
  try {
    const output: string[] = [];
    await assert.rejects(async () => {
      for await (const event of createModel(config(fixtureServer.url), undefined, () => usage => settlements.push(usage)).stream(request(), new AbortController().signal)) {
        output.push(event.type);
      }
    });
    assert.equal(output.includes('item'), false);
    assert.deepEqual(settlements, [{ inputTokens: 9, outputTokens: 2, cachedInputTokens: 0 }]);
  } finally { await fixtureServer.close(); }
});

test('refuses malformed and duplicated Responses calls as whole batches', async () => {
  const responses = [
    response([functionCall('fc', 'bad', '{')]),
    response([functionCall('fc', 'bad', 'null')]),
    response([functionCall('fc', 'bad', '[]')]),
    response([functionCall('fc', 'ok', '{}'), { type: 'web_search_call', status: 'completed' }]),
    response([functionCall('fc', 'ok', '{}'), { type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'refusal', refusal: 'No.' }] }]),
    response([functionCall('fc1', 'same', '{}'), functionCall('fc2', 'same', '{}')]),
  ];
  const fixtureServer = await fixture(responses);
  try {
    for (let i = 0; i < responses.length; i++) {
      const output: string[] = [];
      await assert.rejects(async () => { for await (const event of createModel(config(fixtureServer.url), undefined, () => () => {}).stream(request(), new AbortController().signal)) output.push(event.type); });
      assert.equal(output.includes('item'), false);
    }
  } finally { await fixtureServer.close(); }
});

test('missing Responses usage emits no item and does not settle', async () => {
  const fixtureServer = await fixture([{
    object: 'response', status: 'completed', output: [{ id: 'msg', type: 'message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'nope' }] }],
  }]);
  const settlements: unknown[] = [];
  try {
    const output: string[] = [];
    await assert.rejects(async () => { for await (const event of createModel(config(fixtureServer.url), undefined, () => usage => settlements.push(usage)).stream(request(), new AbortController().signal)) output.push(event.type); });
    assert.equal(output.includes('item'), false);
    assert.deepEqual(settlements, []);
  } finally { await fixtureServer.close(); }
});


test('provider replay survives a new model attempt in the same process, never in the visible history', async () => {
  const server = await fixture([firstResponse, response([{id:'msg_b',type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Done.'}]}])]);
  try {
    const cfg = config(server.url);
    const session = responses(cfg.model);
    const one = await events(createModel(cfg, undefined, () => () => {}, session), request());
    const call = one.find(event => event.type==='item' && event.item.type==='tool_call');
    assert.ok(call?.type==='item' && call.item.type==='tool_call');
    const history: Item[] = [call.item,{type:'tool_result',id:'result' as Item['id'],callId:call.item.callId,output:'result',isError:false}];
    session.retain(history);
    assert.equal(JSON.stringify(history).includes('opaque-test-only'),false);
    await events(createModel(cfg, undefined, () => () => {}, session), request(history));
    assert.match(JSON.stringify(server.bodies[1]!.input), /opaque-test-only/);
    session.retain([]);
    assert.doesNotMatch(JSON.stringify(session.encode(request(history),250)), /opaque-test-only/);
  } finally { await server.close(); }
});

test('passes cached-read and cache-write counts from Responses receipts', async () => {
  const fixtureServer=await fixture([response([{type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:'ok'}]}], 'completed',{input_tokens:200,output_tokens:10,input_tokens_details:{cached_tokens:100,cache_write_tokens:80}})]);
  const settled:unknown[]=[];
  try { await events(createModel(config(fixtureServer.url),undefined,()=>u=>settled.push(u)),request());
    assert.deepEqual(settled,[{inputTokens:200,outputTokens:10,cachedInputTokens:100,cacheWriteTokens:80}]);
  } finally {await fixtureServer.close();}
});

test('explicit standard request and provider processing tier are captured for settlement',async()=>{
  const result={...response([{type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:'ok'}]}]),service_tier:'default'};
  const f=await fixture([result]);const settled:unknown[]=[];
  try {const c=config(f.url);const model=createModel({...c,model:{...c.model,serviceTier:'default'}},undefined,()=>u=>settled.push(u));await events(model,request());assert.equal(f.bodies[0]?.service_tier,'default');assert.equal((settled[0] as {serviceTier:string}).serviceTier,'default');}finally{await f.close();}
});

test('Flex selects the explicit tier and recognizes only an unbilled capacity rejection',async()=>{
  let requests=0; const server=createServer((req,res)=>{req.resume();req.on('end',()=>{requests++;res.writeHead(429,{'content-type':'application/json','retry-after':'300'});res.end(JSON.stringify({error:{code:requests===1?'flex_unavailable':'rate_limit_exceeded'}}));});});
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const cfg=config(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`);const settled:unknown[]=[];
  const model=createModel({...cfg,model:{...cfg.model,serviceTier:'flex'}},undefined,()=>u=>settled.push(u));
  try {
    await assert.rejects(()=>events(model,request()),e=>{const error=e as {retryAfterMs:number;retryable:boolean;message:string};assert.equal(error.retryAfterMs,300000);assert.equal(error.retryable,true);assert.match(error.message,/unbilled/);return true;});
    assert.deepEqual(settled,[{inputTokens:0,outputTokens:0,cachedInputTokens:0,serviceTier:'flex',noChargeReason:'flex_unavailable'}]);
    await assert.rejects(()=>events(model,request()),e=>{assert.match((e as Error).message,/Model HTTP 429/);assert.equal((e as {retryable:boolean}).retryable,false);return true;});assert.equal(settled.length,1);assert.equal(requests,2);
  } finally {await new Promise<void>(r=>server.close(()=>r()));}
});

test('successful Flex receipt preserves the returned tier and configured discounted pricing identity',async()=>{
  const result={...response([{type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:'ok'}]}]),service_tier:'flex'};
  const f=await fixture([result]);const settled:unknown[]=[];
  try {const c=config(f.url);const cfg=configSchema.parse({...c,model:{...c.model,serviceTier:'flex'}});const model=createModel(cfg,undefined,()=>u=>settled.push(u));await events(model,request());assert.equal(f.bodies[0]?.service_tier,'flex');assert.equal((settled[0] as {serviceTier:string}).serviceTier,'flex');}finally{await f.close();}
});
