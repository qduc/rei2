import type { Tool } from '@qduc/agent-core';
import { z } from 'zod';
import { InputError } from '../errors.ts';
import { utf8Prefix } from '../bytes.ts';
import { evidence, findings, listEvidence } from '../state/evidence.ts';
import { enqueue } from '../state/work.ts';
import { readText } from './read.ts';
import { fetchTool } from './fetch.ts';
import { designTool } from './canvas.ts';
import { experimentTool, scriptSchema } from './jobs.ts';
import { tool, type Context } from './registry.ts';

const id = z.int().positive();
const title = z.string().trim().min(1).max(160);

const offset = z.int().nonnegative().optional();

// Use a UTF-16 offset, like String.slice, but enforce the byte budget on
// complete Unicode code points. The first line is always host metadata.
function fragment(label: string, text: string, limit: number, start = 0) {
  if (start > text.length || (start && /[\uDC00-\uDFFF]/.test(text[start] ?? ''))) {
    throw new InputError('Invalid offset. Use the nextOffset returned by this tool.');
  }
  const remaining = text.slice(start);
  const available = limit - Buffer.byteLength(label) - 1;
  if (Buffer.byteLength(remaining) <= available) return { output: label + '\n' + remaining };
  const part = utf8Prefix(remaining, available - 32);
  return { output: label + ' nextOffset=' + (start + part.length) + '\n' + part };
}

function listPage(label: string, rows: unknown[], input: { before?: number; offset?: number }, limit: number) {
  if (input.before && !rows.length) {
    label += ' (searched only IDs below ' + input.before + '). Omit before to include newer records.';
  }
  return fragment(label, JSON.stringify(rows), limit, input.offset);
}

export function researchTools(ctx: Context): Tool[] {
  const { store, work } = ctx;
  const { limits, readRoot } = store.config;
  const tools: Tool[] = [];
  if (readRoot) {
    tools.push(tool(ctx, 'read_file', 'Read a UTF-8 text file by relative path in the permitted input directory.',
      z.strictObject({ path: z.string().min(1).max(512) }), async ({ path }, signal) => {
        try {
          const content = await readText(readRoot, path, limits.toolBytes, signal);
          const http = store.config.http;
          const canvasCleared = !!http?.frameOrigin && http.canvasFiles.includes(path);
          const source = { path, ...(canvasCleared ? { canvasCleared } : {}) };
          return { output: content, evidence: { kind: 'file', title: path, source, content } };
        } catch { throw new InputError('File unavailable or denied by policy'); }
      }));
  }
  if (work.kind === 'once') return tools;
  const canFollowUp = work.depth < limits.maxConsecutiveWakes;
  if (store.config.fetchHosts.length) tools.push(fetchTool(ctx, store.config.fetchHosts));
  if (canFollowUp && readRoot && store.config.http?.frameOrigin && store.config.http.canvasFiles.length) {
    tools.push(designTool(ctx));
  }
  if (store.config.execution) tools.push(experimentTool(ctx, store.config.execution));
  if (store.config.voyager) tools.push(
    tool(ctx, 'save_procedure', 'Save a versioned reusable research procedure to your private workspace. A new save creates a new immutable evidence ID. A saved procedure is not a finding and is not executed automatically.',
      z.strictObject({ title, python: scriptSchema, purpose: z.string().trim().min(1).max(1500) }),
      async input => ({ output: 'Procedure saved; retrieve by ID or find_evidence. Test it before relying on it.',
        evidence: { kind: 'note', title: 'Procedure: ' + input.title, content: input.python,
          source: { author: 'agent', procedure: true, language: 'python', purpose: input.purpose } } })),
  );

  tools.push(
    tool(ctx, 'save_note', 'Preserve a note, method or question for future work.',
      z.strictObject({ title, text: z.string().min(1).max(12_000) }), async input => ({
        output: 'Note saved', evidence: { kind: 'note', title: input.title, content: input.text, source: { author: 'agent' } },
      })),
    tool(ctx, 'find_evidence', 'List recent evidence or search by text. Continue with offset=nextOffset. Pass the last ID as before for older results.',
      z.strictObject({ query: z.string().max(200).optional(), before: id.optional(), offset }), async input =>
        listPage('Evidence list', listEvidence(store, input.query, input.before), input, limits.toolBytes)),
    tool(ctx, 'read_evidence', 'Read a retained observation by ID. Set part to source for provenance and experiment code. Continue with offset=nextOffset.',
      z.strictObject({ id, part: z.enum(['content', 'source']).optional(), offset }), async input => {
        const { kind, id, content, ...metadata } = evidence(store, input.id);
        return fragment(kind + ' #' + id + ' ' + (input.part ?? 'content'),
          input.part === 'source' ? JSON.stringify(metadata) : content, limits.toolBytes, input.offset);
      }),
    tool(ctx, 'list_findings', 'Recall candidate claims, caveats and source IDs. Continue with offset=nextOffset. Pass the last ID as before for older findings.',
      z.strictObject({ before: id.optional(), offset }), async input =>
        listPage('Candidate findings', findings(store, input.before, 5), input, limits.toolBytes)),
    tool(ctx, 'record_finding', 'Record a candidate claim with its limitations and supporting evidence IDs for review.',
      z.strictObject({ claim: z.string().trim().min(1).max(2000), caveats: z.string().trim().min(1).max(1500),
        sources: z.array(id).min(1).max(16) }), async input => ({
        commit: () => {
          const sources = Array.from(new Set(input.sources));
          const checked = sources.map(source => evidence(store, source));
          if (checked.every(row => row.kind === 'note')) throw new InputError('A finding requires primary evidence');
          const row = store.run('INSERT INTO findings(work,claim,caveats,sources,created) VALUES(?,?,?,?,?)',
            work.id, input.claim, input.caveats, JSON.stringify(sources), Date.now());
          return 'Candidate finding #' + row.lastInsertRowid;
        },
      })),
  );
  // Hide scheduling if even the minimum delay would miss the deadline. Recheck at commit.
  const end = store.config.trialEndsAt;
  if (!canFollowUp || !end || Date.now() + limits.minWakeSeconds * 1000 >= Date.parse(end)) return tools;
  tools.push(
    tool(ctx, 'schedule_wake', 'Queue one later follow-up without advancing time in the current turn. Give the delay in seconds, a reason and next question.',
      z.strictObject({ seconds: z.int().min(limits.minWakeSeconds).max(limits.maxWakeSeconds),
        reason: z.string().trim().min(1).max(1000) }), async input => ({
        commit: () => {
          if (store.get("SELECT id FROM work WHERE parent=? AND kind='wake'", work.id)) throw new InputError('Already scheduled');
          if (work.depth >= limits.maxConsecutiveWakes) throw new InputError('Wake limit reached. Wait for new input.');
          if (work.kind === 'wake' && work.prompt === input.reason &&
              !store.get("SELECT id FROM evidence WHERE work=? AND kind!='note' LIMIT 1", work.id)) {
            throw new InputError('Cannot repeat a wake without a new observation');
          }
          const due = Date.now() + input.seconds * 1000;
          if (due >= Date.parse(end)) throw new InputError('Wake outside the trial');
          enqueue(store, 'wake', input.reason, due, work);
          return 'Next wake at ' + new Date(due).toISOString() +
            '. The current turn is still running now. Save any remaining progress and finish this turn. ' +
            'The follow-up begins in a separate turn after the delay.';
        },
      })),
  );
  return tools;
}
