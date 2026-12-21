import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { utf8Prefix } from '../bytes.ts';
import { InputError, safeMessage } from '../errors.ts';
import type { Store } from '../state/db.ts';
import { evidence, findings, listEvidence } from '../state/evidence.ts';
import { command, getWork, instruction, requestId, status } from '../state/work.ts';

const id = z.int().positive();
const cursor = id.optional();
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const changes = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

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
      description: 'Check work by receipt ID, including its result, evidence IDs and follow-ups.',
      inputSchema: z.strictObject({ id }), annotations: readOnly,
    }, ({ id }) => respond(() => {
      const row = getWork(store, id);
      if (!row) throw new InputError('Unknown work ID');
      return {
        ...row, output: row.output === null ? null : utf8Prefix(row.output, 32_768),
        truncated: row.output !== null && Buffer.byteLength(row.output) > 32_768,
        evidence: store.all('SELECT id FROM evidence WHERE work=? ORDER BY id', id),
        followUps: store.all('SELECT id,kind,due,status FROM work WHERE parent=? ORDER BY id', id),
      };
    }));
    server.registerTool('findings', {
      description: 'List candidate findings with limitations and evidence IDs, newest first. Pass the last ID as before.',
      inputSchema: z.strictObject({ before: cursor }), annotations: readOnly,
    }, ({ before }) => respond(() => findings(store, before, 5)));
    server.registerTool('search_evidence', {
      description: 'Find stored sources, observations and notes by text. Pass the last ID as before.',
      inputSchema: z.strictObject({ query: z.string().max(200).optional(), before: cursor }), annotations: readOnly,
    }, ({ query, before }) => respond(() => listEvidence(store, query, before, 10)));
    server.registerTool('evidence', {
      description: 'Read an evidence record with provenance and SHA-256 digest. Follow nextOffset until null.',
      inputSchema: z.strictObject({ id, offset: z.int().nonnegative().optional() }), annotations: readOnly,
    }, ({ id, offset = 0 }) => respond(() => {
      const row = evidence(store, id);
      if (offset > row.content.length) throw new InputError('Offset exceeds evidence length');
      if (/[\uDC00-\uDFFF]/.test(row.content[offset] ?? '')) throw new InputError('Use nextOffset from the previous page');
      const content = utf8Prefix(row.content.slice(offset), 24_000);
      const next = offset + content.length;
      return { ...row, content, nextOffset: next < row.content.length ? next : null };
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
