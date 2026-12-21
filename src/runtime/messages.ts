import type { ModelRequest } from '@qduc/agent-core';

type ChatCall = { id: string; type: 'function'; function: { name: string; arguments: string } };

export type ChatMessage =
  | { readonly role: 'system' | 'user' | 'assistant'; readonly content: string }
  | {
      readonly role: 'assistant';
      readonly content?: null;
      readonly tool_calls: ChatCall[];
    }
  | { readonly role: 'tool'; readonly tool_call_id: string; readonly content: string };

export function chatMessages(request: ModelRequest): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (request.instructions.length > 0) messages.push({ role: 'system', content: request.instructions });

  const outstanding = new Set<string>();
  let batch: ChatCall[] | undefined;

  for (const item of request.input) {
    if (item.type === 'reasoning') continue;

    if (outstanding.size && item.type !== 'tool_result' && item.type !== 'tool_call') {
      throw new Error('Tool call batch has unmatched results');
    }

    if (item.type === 'user_message' || item.type === 'assistant_message') {
      const role = item.type === 'user_message' ? 'user' : 'assistant';
      const content = item.content.map((part) => {
        if (part.type !== 'text') throw new Error(`Unsupported ${part.type} content part`);
        return part.text;
      }).join('\n');
      messages.push({ role, content });
      continue;
    }

    if (item.type === 'summary') {
      messages.push({ role: 'user', content: `Prior context:\n${item.text}` });
      continue;
    }

    if (item.type === 'provider_opaque' || item.type === 'provider_input') {
      throw new Error(`Unsupported ${item.type} item`);
    }

    if (item.type === 'tool_call') {
      if (!item.callId) throw new Error('Tool call is missing callId');
      if (outstanding.has(item.callId)) throw new Error(`Duplicate tool call id: ${item.callId}`);
      if (!batch) {
        if (outstanding.size) throw new Error('Tool call interrupted an unfinished batch');
        batch = [];
        messages.push({ role: 'assistant', content: null, tool_calls: batch });
      }
      outstanding.add(item.callId);
      const argumentsJson = JSON.stringify(item.input);
      if (argumentsJson === undefined) throw new Error(`Tool input is not JSON serializable: ${item.callId}`);
      batch.push({
        id: item.callId,
        type: 'function',
        function: { name: item.toolName, arguments: argumentsJson },
      });
      continue;
    }

    if (item.type === 'tool_result') {
      if (!outstanding.has(item.callId)) throw new Error(`Tool result has no matching call: ${item.callId}`);
      outstanding.delete(item.callId);
      messages.push({ role: 'tool', tool_call_id: item.callId, content: item.output });
      batch = undefined;
      continue;
    }

    throw new Error(`Unsupported input item: ${(item as { type: string }).type}`);
  }

  if (outstanding.size > 0) throw new Error(`Unmatched tool calls: ${[...outstanding.keys()].join(', ')}`);
  return messages;
}
