import { randomUUID } from 'node:crypto';
import { ModelFailure, type Item, type ItemId, type ToolCallId } from '@qduc/agent-core';
import { z } from 'zod';

export const tokenCount = z.int().nonnegative().max(100_000_000);
export const callId = z.string().min(1).max(256);
export const toolName = z.string().regex(/^[\w-]{1,128}$/);

export function badResponse(): never {
  throw new ModelFailure({ kind: 'provider', message: 'Invalid or incomplete model response', retryable: false });
}

export function assistant(text: string): Item {
  return { type: 'assistant_message', id: randomUUID() as ItemId, content: [{ type: 'text', text }] };
}

export function toolCall(seen: Set<string>, id: string, name: string, args: string): Item {
  if (seen.has(id)) badResponse();
  seen.add(id);
  let input: unknown;
  try { input = JSON.parse(args); } catch { badResponse(); }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) badResponse();
  return {
    type: 'tool_call', id: randomUUID() as ItemId, callId: id as ToolCallId,
    toolName: name, input,
  };
}
