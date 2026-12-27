import type { Item, ItemId, ModelRequest } from '@qduc/agent-core';
import { z } from 'zod';
import type { ModelConfig } from '../config.ts';
import type { ReceiptUsage } from './model.ts';
import { assistant, badResponse, callId, tokenCount, toolCall, toolName } from './output.ts';

const receipt = z.object({
  object: z.literal('response'),
  service_tier: z.string().nullish(),
  usage: z.object({
    input_tokens: tokenCount, output_tokens: tokenCount,
    input_tokens_details: z.object({ cached_tokens: tokenCount.optional(), cache_write_tokens: tokenCount.optional() }).nullish(),
  }),
});
const reasoning = z.object({
  type: z.literal('reasoning'), id: callId, encrypted_content: z.string().min(1),
});
const phase = z.enum(['commentary', 'final_answer']);
const completion = z.object({
  status: z.literal('completed'), error: z.null().optional(), incomplete_details: z.null().optional(),
  output: z.array(z.discriminatedUnion('type', [
    reasoning,
    z.object({
      type: z.literal('message'), status: z.literal('completed'), role: z.literal('assistant'),
      phase: phase.nullish(), content: z.array(z.object({ type: z.literal('output_text'), text: z.string() })).min(1),
    }),
    z.object({
      type: z.literal('function_call'), status: z.literal('completed').optional(),
      call_id: callId, name: toolName, arguments: z.string(),
    }),
  ])).min(1).max(192),
});

type Reasoning = z.infer<typeof reasoning>;
type Replay = { before: Reasoning[]; phase?: z.infer<typeof phase> };

// Keep encrypted provider state in the process-local research session, keyed
// to the item it precedes. Never put it in the journal or a summary.
export function responses(model: ModelConfig) {
  const replay = new Map<ItemId, Replay>();

  function encode(request: ModelRequest, maxOutputTokens: number) {
    const input: unknown[] = [];
    const outstanding = new Set<string>();
    for (const item of request.input) {
      const prior = replay.get(item.id);
      if (prior) for (const entry of prior.before) input.push({ ...entry, summary: [] });
      if (outstanding.size && item.type !== 'tool_call' && item.type !== 'tool_result') {
        throw new Error('Tool call batch has unmatched results');
      }
      switch (item.type) {
        case 'user_message':
        case 'assistant_message': {
          const role = item.type === 'user_message' ? 'user' : 'assistant';
          const content = item.content.map(part => {
            if (part.type !== 'text') throw new Error('Unsupported model input');
            return part.text;
          }).join('');
          input.push({ type: 'message', role, content, phase: role === 'assistant' ? prior?.phase : undefined });
          break;
        }
        case 'summary':
          input.push({ type: 'message', role: 'user', content: 'Prior context:\n' + item.text });
          break;
        case 'tool_call': {
          const args = JSON.stringify(item.input);
          if (!item.callId || outstanding.has(item.callId) || args === undefined) throw new Error('Invalid tool call');
          outstanding.add(item.callId);
          input.push({ type: 'function_call', call_id: item.callId, name: item.toolName, arguments: args });
          break;
        }
        case 'tool_result':
          if (!outstanding.delete(item.callId)) throw new Error('Tool result has no matching call');
          input.push({ type: 'function_call_output', call_id: item.callId, output: item.output });
          break;
        default:
          throw new Error('Unsupported model input');
      }
    }
    if (outstanding.size) throw new Error('Unmatched tool calls');
    const tools = request.toolChoice === 'none' ? [] : request.tools.map(tool => ({
      type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false,
    }));
    return {
      model: model.name, instructions: request.instructions, input, store: false, stream: false,
      max_output_tokens: maxOutputTokens, include: ['reasoning.encrypted_content'],
      reasoning: model.reasoningEffort ? { effort: model.reasoningEffort } : undefined,
      ...(model.serviceTier ? {service_tier: model.serviceTier} : {}),
      ...(tools.length ? { tools, parallel_tool_calls: false } : {}),
    };
  }

  function decode(json: unknown, settle: (usage: ReceiptUsage) => void) {
    // Truncation can still be billable. Settle a complete usage receipt even
    // when the output is unusable, before releasing any part of the batch.
    const parsed = receipt.safeParse(json);
    if (!parsed.success) badResponse();
    const { usage } = parsed.data;
    const measured: ReceiptUsage = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens,
      cachedInputTokens: usage.input_tokens_details?.cached_tokens ?? 0,
      ...(model.serviceTier ? {serviceTier: parsed.data.service_tier ?? null} : {}),
      ...(usage.input_tokens_details?.cache_write_tokens === undefined ? {} : {cacheWriteTokens: usage.input_tokens_details.cache_write_tokens}) };
    settle(measured);
    const result = completion.safeParse(json);
    if (!result.success) badResponse();
    const items: Item[] = [];
    const seen = new Set<string>();
    let before: Reasoning[] = [];
    for (const entry of result.data.output) {
      if (entry.type === 'reasoning') {
        before.push(entry);
        continue;
      }
      const item = entry.type === 'function_call'
        ? toolCall(seen, entry.call_id, entry.name, entry.arguments)
        : assistant(entry.content.map(part => part.text).join(''));
      const messagePhase = entry.type === 'message' ? entry.phase ?? undefined : undefined;
      if (before.length || messagePhase) replay.set(item.id, { before, phase: messagePhase });
      before = [];
      items.push(item);
    }
    if (!items.length || before.length || !items.some(item => item.type === 'tool_call' ||
        (item.type === 'assistant_message' && item.content.some(part => part.type === 'text' && part.text.trim())))) badResponse();
    return { items, measured };
  }
  function retain(history: readonly Item[]) {
    const retained = new Set(history.map(item => item.id));
    for (const id of replay.keys()) if (!retained.has(id)) replay.delete(id);
  }
  return { encode, decode, retain };
}
