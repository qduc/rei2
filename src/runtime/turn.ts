import { startTurn, type TurnId, type Item, type ItemId, type Model, type Tool, type TurnEvent, type TurnResult } from '@qduc/agent-core';
import type { Config } from '../config.ts';

export interface TurnInput {
  id: string;
  config: Config;
  model: Model;
  instructions: string;
  prompt: string;
  tools: Tool[];
  history?: Item[];
  signal: AbortSignal;
  accept: (event: TurnEvent, text: string, history: readonly Item[]) => void;
}

export interface TurnOutput {
  id: string;
  result: TurnResult;
  text: string;
  calls: { name: string; ok: boolean }[];
}

export async function runOnce(input: TurnInput): Promise<TurnOutput> {
  const { id, config, model, tools, signal } = input;
  const { limits } = config;
  const registry = new Map(tools.map(tool => [tool.spec.name, tool]));
  const newItems: Item[] = [{ type: 'user_message', id: (id + ':input') as ItemId, content: [{ type: 'text', text: input.prompt }] }];
  let history = [...(input.history ?? []), ...newItems];
  const handle = startTurn({
    turnId: id as TurnId, instructions: input.instructions, history: input.history ?? [], newItems,
    tools: tools.map(tool => tool.spec), model: model.ref, maxOutputTokens: config.model.maxOutputTokens,
    limits: { maxModelCalls: limits.maxModelCalls, maxToolCalls: limits.maxToolCalls },
  }, {
    models: { resolve: () => model, list: () => [model.ref] },
    tools: { get: name => registry.get(name), available: () => tools },
    maxParallelToolCalls: 1, toolContext: {},
    compaction: {
      settings: { enabled: true, mode: 'local', compactThreshold: 0.75,
        // Leave headroom for JSON framing and provider replay state. The
        // transport's exact byte ceiling still applies before every dispatch.
        compactThresholdTokens: Math.max(1000, Math.min(Math.floor(model.contextWindow * 0.75), Math.floor(config.model.maxRequestBytes / 6))) },
      contextWindow: model.contextWindow, maxRequestInputTokens: model.contextWindow - config.model.maxOutputTokens,
    },
    recovery: { maxTransientRetries: 0, maxModelRetries: 0 },
  });
  const cancel = () => handle.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  let result: TurnResult | undefined;
  let text = '';
  let failed = false;
  let failure: unknown;
  const names = new Map<string, string>();
  const calls: TurnOutput['calls'] = [];
  try {
    for await (const { event, token } of handle.events) {
      if (event.type === 'history_replaced') history = [...event.history];
      if (event.type === 'item' && !history.some(item => item.id === event.item.id)) history.push(event.item);
      if (!failed) {
        try {
          input.accept(event, text, history);
        } catch (error) {
          failed = true;
          failure = error;
          cancel();
          continue;
        }
      }
      if (event.type === 'item') {
        const item = event.item;
        if (item.type === 'assistant_message') {
          text = item.content.map(part => part.type === 'text' ? part.text : '').join('');
        } else if (item.type === 'tool_call') {
          names.set(item.callId, item.toolName);
          text = '';
        } else if (item.type === 'tool_result') {
          calls.push({ name: names.get(item.callId) ?? 'unknown', ok: !item.isError });
        }
      }
      if (event.type === 'turn_ended') result = event.result;
      handle.accept(token);
      if (event.type === 'interaction_required') {
        handle.answer(event.request.requestId, { kind: 'deny', reason: 'No interactive grants' });
      } else if (event.type === 'budget_required') {
        handle.answerBudget(event.requestId, { kind: 'stop' });
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel);
  }
  if (failed) throw failure;
  if (!result) throw new Error('Missing terminal result');
  return { id, result, text: result.kind === 'completed' ? text : '', calls };
}
