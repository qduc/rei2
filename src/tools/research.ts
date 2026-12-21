import type { Tool } from '@qduc/agent-core';
import { z } from 'zod';
import { InputError } from '../errors.ts';
import { evidence, listEvidence } from '../state/evidence.ts';
import { enqueue } from '../state/work.ts';
import { readText } from './read.ts';
import { fetchTool } from './fetch.ts';
import { designTool } from './canvas.ts';
import { experimentTool } from './jobs.ts';
import { tool, type Context } from './registry.ts';

const id = z.int().positive();
const title = z.string().trim().min(1).max(160);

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
  if (store.config.fetchHosts.length) tools.push(fetchTool(ctx, store.config.fetchHosts));
  if (store.config.http?.frameOrigin && store.config.http.canvasFiles.length) tools.push(designTool(ctx));
  if (store.config.execution) tools.push(experimentTool(ctx, store.config.execution));

  tools.push(
    tool(ctx, 'save_note', 'Preserve a note, method or question for future work.',
      z.strictObject({ title, text: z.string().min(1).max(12_000) }), async input => ({
        output: 'Note saved', evidence: { kind: 'note', title: input.title, content: input.text, source: { author: 'agent' } },
      })),
    tool(ctx, 'find_evidence', 'List recent evidence or search by text. Use before for older IDs.',
      z.strictObject({ query: z.string().max(200).optional(), before: id.optional() }), async input => ({
        output: JSON.stringify(listEvidence(store, input.query, input.before)),
      })),
    tool(ctx, 'read_evidence', 'Get evidence by ID. Offset is a character index for longer content.',
      z.strictObject({ id, offset: z.int().nonnegative().optional() }), async input => {
        const item = evidence(store, input.id);
        return { output: `${item.kind} #${item.id} ${item.title}\n` + item.content.slice(input.offset ?? 0) };
      }),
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
    tool(ctx, 'schedule_wake', 'Queue one later follow-up without advancing time in the current turn. Give the delay in seconds, a reason and next question.',
      z.strictObject({ seconds: z.int().min(limits.minWakeSeconds).max(2_592_000),
        reason: z.string().trim().min(1).max(1000) }), async input => ({
        commit: () => {
          if (store.get("SELECT id FROM work WHERE parent=? AND kind='wake'", work.id)) throw new InputError('Already scheduled');
          if (work.depth >= limits.maxConsecutiveWakes) throw new InputError('Wake limit reached. Wait for new input.');
          if (work.kind === 'wake' && work.prompt === input.reason &&
              !store.get("SELECT id FROM evidence WHERE work=? AND kind!='note' LIMIT 1", work.id)) {
            throw new InputError('Cannot repeat a wake without a new observation');
          }
          const due = Date.now() + input.seconds * 1000;
          if (due >= Date.parse(store.config.trialEndsAt!)) throw new InputError('Wake outside the trial');
          enqueue(store, 'wake', input.reason, due, work);
          return 'Next wake at ' + new Date(due).toISOString() +
            '. The current turn is still running now. Save any remaining progress and finish this turn. ' +
            'The follow-up begins in a separate turn after the delay.';
        },
      })),
  );
  return tools;
}
