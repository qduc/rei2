import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { ModelFailure, type Item, type Model, type ModelEvent, type ModelRequest, type Usage } from '@qduc/agent-core';
import { z } from 'zod';
import { readBytes } from '../bytes.ts';
import type { Config } from '../config.ts';
import { PolicyError } from '../errors.ts';
import { chatMessages } from './messages.ts';
import { assistant, badResponse, callId, tokenCount, toolCall, toolName } from './output.ts';
import { responses } from './responses.ts';

const responseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({
      role: z.literal('assistant'),
      content: z.string().nullish(),
      refusal: z.string().nullish(),
      tool_calls: z.array(z.object({
        id: callId,
        type: z.literal('function'),
        function: z.object({ name: toolName, arguments: z.string() }),
      })).max(96).nullish(),
    }),
    finish_reason: z.enum(['stop', 'tool_calls', 'length', 'content_filter']),
  })).length(1),
  usage: z.object({ prompt_tokens: tokenCount, completion_tokens: tokenCount }),
});

export type ReceiptUsage = Usage & { serviceTier?: string | null; noChargeReason?: 'flex_unavailable' };
export type Reserve = () => (usage: ReceiptUsage) => void;

function chatReply(json: unknown, settle: (usage: Usage) => void) {
  const parsed = responseSchema.safeParse(json);
  if (!parsed.success) badResponse();
  const { usage, choices } = parsed.data;
  const measured = { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, cachedInputTokens: 0 };
  settle(measured);
  const { message, finish_reason: reason } = choices[0];
  const calls = message.tool_calls ?? [];
  // Validate the whole batch before releasing a single executable item.
  if (reason === 'length' || reason === 'content_filter' || message.refusal ||
      (reason === 'tool_calls') !== (calls.length > 0)) badResponse();
  const items: Item[] = [];
  if (message.content?.trim()) items.push(assistant(message.content));
  const seen = new Set<string>();
  for (const call of calls) items.push(toolCall(seen, call.id, call.function.name, call.function.arguments));
  if (!items.length) badResponse();
  return { items, measured };
}

function chatBody(model: Config['model'], request: ModelRequest, maxOutputTokens: number) {
  const tools = request.toolChoice === 'none' ? [] : request.tools.map(tool => ({
    type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
  return {
    model: model.name, messages: chatMessages(request), stream: false,
    reasoning_effort: model.reasoningEffort, [model.tokenField]: maxOutputTokens,
    ...(tools.length ? { tools } : {}),
  };
}

// Use one connection with the configured deadline. A buffered local model
// can take longer than fetch's implicit five-minute response-header timeout.
function post(model: Config['model'], key: string | undefined, body: string, signal: AbortSignal): Promise<IncomingMessage> {
  const { url } = model;
  const request = new URL(url).protocol === 'https:' ? httpsRequest : httpRequest;
  // agent: false bypasses Node's environment proxy. Opt in only for the
  // configured HTTPS provider, never for loopback inference or research tools.
  const agent = model.pricing.kind === 'metered' && process.env.NODE_USE_ENV_PROXY === '1'
    ? new HttpsAgent({ keepAlive: false, proxyEnv: process.env }) : false;
  return new Promise((accept, reject) => {
    const outgoing = request(url, {
      method: 'POST', signal, agent,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'accept-encoding': 'identity', ...(key ? { authorization: 'Bearer ' + key } : {}),
      },
    }, accept);
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

// OpenAI documents only this exact Flex capacity rejection as unbilled. Keep
// all other failed/unknown attempts reserved. The work scheduler owns retries.
function retryDelay(headers: IncomingMessage['headers']): number {
  const ms=headers['retry-after-ms'];
  if (typeof ms==='string' && /^\d+(?:\.\d+)?$/.test(ms) && Number.isFinite(Number(ms))) return Math.max(0,Math.ceil(Number(ms)));
  const raw=headers['retry-after'];
  if (typeof raw==='string') {
    if (/^\d+(?:\.\d+)?$/.test(raw) && Number.isFinite(Number(raw))) return Math.max(0,Math.ceil(Number(raw)*1000));
    const date=Date.parse(raw);if(Number.isFinite(date))return Math.max(0,date-Date.now());
  }
  return 30_000 + Math.floor(Math.random()*15_000);
}

// A single transport attempt per stream. The upstream driver owns retries and
// compaction. Buffering one bounded completion avoids executing partial JSON.
export function createModel(config: Config, key: string | undefined, reserve: Reserve, session?: ReturnType<typeof responses>): Model {
  const { model, limits } = config;
  const protocol = model.api === 'responses' ? session ?? responses(model) : { encode: chatBody.bind(null, model), decode: chatReply };
  return {
    ref: { provider: model.api, model: model.name },
    contextWindow: model.contextTokens,
    catalogContextWindow: model.contextTokens,
    async *stream(request, signal, onDispatched): AsyncGenerator<ModelEvent> {
      const maxOutput = Math.min(request.maxOutputTokens ?? model.maxOutputTokens, model.maxOutputTokens);
      const body = JSON.stringify(protocol.encode(request, maxOutput));
      if (Buffer.byteLength(body) > model.maxRequestBytes) throw new PolicyError('Request byte limit exceeded');
      if (model.pricing.kind === 'metered' && !key) throw new PolicyError('No provider credential');
      signal.throwIfAborted();
      const settle = reserve();
      const timeout = AbortSignal.timeout(limits.requestMs);
      let json: unknown;
      try {
        onDispatched?.();
        const response = await post(model, key, body, AbortSignal.any([signal, timeout]));
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          if (status===429 && model.serviceTier==='flex' && (model.url==='https://api.openai.com/v1/responses' || model.pricing.kind==='local')) {
            let errorCode:unknown;
            try {const data=JSON.parse((await readBytes(response,16384)).toString());errorCode=data?.error?.code;}catch {response.destroy();}
            if (errorCode==='flex_unavailable') {
              const usage:ReceiptUsage={inputTokens:0,outputTokens:0,cachedInputTokens:0,serviceTier:'flex',noChargeReason:'flex_unavailable'};
              settle(usage);
              // An explicit rejection is not an actual model output. The debit is
              // audited by the ledger; avoid duplicate usage and never execute tools.
              throw new ModelFailure({kind:'rate_limit',message:'Flex capacity unavailable (unbilled)',retryable:response.headers['x-should-retry']!=='false',retryAfterMs:retryDelay(response.headers)},undefined,'provider_state_rejected');
            }
          }
          response.destroy();
          throw new ModelFailure({
            kind: status === 401 || status === 403 ? 'authentication' : status === 429 ? 'rate_limit' : 'provider',
            message: 'Model HTTP ' + status, retryable: (status === 429 && model.serviceTier !== 'flex') || status >= 500,
          });
        }
        const data = await readBytes(response, 1_048_576);
        try { json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); }
        catch { badResponse(); }
      } catch (error) {
        if (error instanceof ModelFailure) throw error;
        if (error instanceof RangeError) badResponse();
        throw new ModelFailure({
          kind: 'network', message: timeout.aborted ? 'Model deadline exceeded' : 'Model connection failed',
          retryable: !signal.aborted,
        });
      }
      const { measured, items } = protocol.decode(json, settle);
      yield { type: 'usage', usage: measured };
      for (const item of items) yield { type: 'item', item };
      yield { type: 'done', stopReason: items.some(item => item.type === 'tool_call') ? 'tool_use' : 'end_turn' };
    },
  };
}
