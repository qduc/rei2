import { randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { ModelFailure, type Item, type ItemId, type Model, type ModelEvent, type ToolCallId, type Usage } from '@qduc/agent-core';
import { z } from 'zod';
import { readBytes } from '../bytes.ts';
import type { Config } from '../config.ts';
import { PolicyError } from '../errors.ts';
import { chatMessages } from './messages.ts';

const count = z.int().nonnegative().max(100_000_000);
const responseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({
      role: z.literal('assistant'),
      content: z.string().nullish(),
      refusal: z.string().nullish(),
      tool_calls: z.array(z.object({
        id: z.string().min(1).max(256),
        type: z.literal('function'),
        function: z.object({ name: z.string().regex(/^[\w-]{1,128}$/), arguments: z.string() }),
      })).max(96).nullish(),
    }),
    finish_reason: z.enum(['stop', 'tool_calls', 'length', 'content_filter']),
  })).length(1),
  usage: z.object({ prompt_tokens: count, completion_tokens: count }),
});

export type Reserve = () => (usage: Usage) => void;

function badResponse(): never {
  throw new ModelFailure({ kind: 'provider', message: 'Invalid or incomplete model response', retryable: false });
}

function outputItems(choice: z.infer<typeof responseSchema>['choices'][number]): Item[] {
  const { message, finish_reason: reason } = choice;
  const calls = message.tool_calls ?? [];
  // Validate the whole batch before releasing a single executable item.
  if (reason === 'length' || reason === 'content_filter' || message.refusal ||
      (reason === 'tool_calls') !== (calls.length > 0)) badResponse();
  const result: Item[] = [];
  if (message.content?.trim()) {
    result.push({
      type: 'assistant_message', id: randomUUID() as ItemId,
      content: [{ type: 'text', text: message.content }],
    });
  }
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.id)) badResponse();
    seen.add(call.id);
    let input: unknown;
    try { input = JSON.parse(call.function.arguments); } catch { badResponse(); }
    if (input === null || typeof input !== 'object' || Array.isArray(input)) badResponse();
    result.push({
      type: 'tool_call', id: randomUUID() as ItemId, callId: call.id as ToolCallId,
      toolName: call.function.name, input,
    });
  }
  if (!result.length) badResponse();
  return result;
}

// Use one connection with the configured deadline. A buffered local model
// can take longer than fetch's implicit five-minute response-header timeout.
function post(url: string, key: string | undefined, body: string, signal: AbortSignal): Promise<IncomingMessage> {
  const request = new URL(url).protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((accept, reject) => {
    const outgoing = request(url, {
      method: 'POST', signal, agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'accept-encoding': 'identity', ...(key ? { authorization: 'Bearer ' + key } : {}),
      },
    }, accept);
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

// A single transport attempt per stream. The upstream driver owns retries and
// compaction. Buffering one bounded completion avoids executing partial JSON.
export function createModel(config: Config, key: string | undefined, reserve: Reserve): Model {
  const { model, limits } = config;
  return {
    ref: { provider: 'chat-completions', model: model.name },
    contextWindow: model.contextTokens,
    catalogContextWindow: model.contextTokens,
    async *stream(request, signal, onDispatched): AsyncGenerator<ModelEvent> {
      const tools = request.toolChoice === 'none' ? [] : request.tools.map(tool => ({
        type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      }));
      const body = JSON.stringify({
        model: model.name, messages: chatMessages(request), stream: false,
        reasoning_effort: model.reasoningEffort,
        [model.tokenField]: Math.min(request.maxOutputTokens ?? model.maxOutputTokens, model.maxOutputTokens),
        ...(tools.length ? { tools } : {}),
      });
      if (Buffer.byteLength(body) > model.maxRequestBytes) throw new PolicyError('Request byte limit exceeded');
      if (model.pricing.kind === 'metered' && !key) throw new PolicyError('No provider credential');
      signal.throwIfAborted();
      const settle = reserve();
      const timeout = AbortSignal.timeout(limits.requestMs);
      let json: unknown;
      try {
        onDispatched?.();
        const response = await post(model.url, key, body, AbortSignal.any([signal, timeout]));
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          response.destroy();
          throw new ModelFailure({
            kind: status === 401 || status === 403 ? 'authentication' : status === 429 ? 'rate_limit' : 'provider',
            message: 'Model HTTP ' + status, retryable: status === 429 || status >= 500,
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
      const parsed = responseSchema.safeParse(json);
      if (!parsed.success) badResponse();
      const { usage, choices } = parsed.data;
      const measured = { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens, cachedInputTokens: 0 };
      settle(measured);
      yield { type: 'usage', usage: measured };
      const items = outputItems(choices[0]);
      for (const item of items) yield { type: 'item', item };
      yield { type: 'done', stopReason: choices[0].finish_reason === 'tool_calls' ? 'tool_use' : 'end_turn' };
    },
  };
}
