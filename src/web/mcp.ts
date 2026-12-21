import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { utf8Prefix } from '../bytes.ts';
import { InputError, safeMessage } from '../errors.ts';
import type { Store } from '../state/db.ts';
import { evidence, findings, listEvidence } from '../state/evidence.ts';
import { command, getWork, instruction, requestId, status } from '../state/work.ts';

const id = z.int().positive();
const cursor = id.describe('Omit on the first request. For older entries use the last ID returned by the previous page.').optional();
const byOffset = z.strictObject({ id, offset: z.int().nonnegative().optional() });
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const changes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

function page(text: string, offset: number, maxBytes: number, field: string) {
  if (offset > text.length) throw new InputError('Offset exceeds ' + field + ' length');
  if (/[\uDC00-\uDFFF]/.test(text[offset] ?? '')) throw new InputError('Use nextOffset from the previous page');
  const content = utf8Prefix(text.slice(offset), maxBytes);
  const next = offset + content.length;
  return { content, nextOffset: next < text.length ? next : null };
}

function respond(operation: () => unknown) {
  try {
    const text = JSON.stringify(operation());
    return { content: [{ type: 'text' as const, text }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text' as const, text: safeMessage(error) }] };
  }
}

export function mcp(store: Store) {
  return createMcpHandler(({ authInfo }) => {
    if (!authInfo?.scopes.includes('read')) throw new InputError('Missing read authorization');
    const server = new McpServer({ name: 'rei2', version: '0.1.0' }, { capabilities: { tools: {} } });
    server.registerTool('status', {
      description: 'Read activity, next wake, spending and limits. Times are Unix milliseconds. Costs are USD millionths.',
      inputSchema: z.strictObject({}), annotations: readOnly,
    }, () => respond(() => status(store)));
    server.registerTool('work', {
      description: 'Check work by receipt ID, including its result, evidence IDs and follow-ups. Follow nextOffset until null for long output.',
      inputSchema: byOffset, annotations: readOnly,
    }, ({ id, offset = 0 }) => respond(() => {
      const row = getWork(store, id);
      if (!row) throw new InputError('Unknown work ID');
      const { content, nextOffset } = page(row.output ?? '', offset, 32_768, 'output');
      return {
        ...row, output: row.output === null ? null : content, nextOffset, truncated: nextOffset !== null,
        evidence: store.all('SELECT id FROM evidence WHERE work=? ORDER BY id', id),
        followUps: store.all('SELECT id,kind,due,status FROM work WHERE parent=? ORDER BY id', id),
      };
    }));
    server.registerTool('findings', {
      description: 'List candidate claims and limitations, newest first. Start with {}. Each finding’s sources array contains the IDs to read with evidence.',
      inputSchema: z.strictObject({ before: cursor }), annotations: readOnly,
    }, ({ before }) => respond(() => findings(store, before, 5)));
    server.registerTool('search_evidence', {
      description: 'Find stored sources, observations and notes by text. Omit before for the newest results. Use a returned ID to read evidence.',
      inputSchema: z.strictObject({ query: z.string().max(200).optional(), before: cursor }), annotations: readOnly,
    }, ({ query, before }) => respond(() => listEvidence(store, query, before, 10)));
    server.registerTool('evidence', {
      description: 'Read a source with provenance and SHA-256 digest. Wait for findings, work or search_evidence to return its ID. Never guess an ID. Follow nextOffset until null.',
      inputSchema: byOffset.extend({ id: id.describe('One known evidence ID, for example a number in a finding’s sources array.') }),
      annotations: readOnly,
    }, ({ id, offset = 0 }) => respond(() => {
      const row = evidence(store, id);
      return { ...row, ...page(row.content, offset, 24_000, 'evidence') };
    }));

    if (authInfo.scopes.includes('control')) {
      const actor = 'mcp:' + authInfo.clientId;
      server.registerTool('message', {
        description: 'Queue one instruction within the existing policy. Supply a new requestId, reusing it only for retries.',
        inputSchema: z.strictObject({ requestId, text: instruction }), annotations: changes,
      }, ({ text, requestId }) => respond(() => command(store, actor, { type: 'message', text }, requestId)));
      server.registerTool('control', {
        description: 'Pause, stop or resume work. Resume can spend resources. Reuse requestId only for a retry.',
        inputSchema: z.strictObject({ requestId, action: z.enum(['pause', 'resume', 'stop']) }), annotations: changes,
      }, ({ action, requestId }) => respond(() => command(store, actor, { type: action }, requestId)));
    }
    return server;
  }, { maxSubscriptions: 0, maxRequestBodySize: 65_536 });
}
