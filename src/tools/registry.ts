import type { Tool, ToolResult } from '@qduc/agent-core';
import { z } from 'zod';
import { utf8Prefix } from '../bytes.ts';
import { InputError, PolicyError, safeMessage } from '../errors.ts';
import { digest, type Store } from '../state/db.ts';
import { saveEvidence, type Artifact } from '../state/evidence.ts';
import { checkDispatch } from '../state/ledger.ts';
import type { Work } from '../state/work.ts';

export interface Context {
  store: Store;
  work: Work;
  fault: (error: unknown) => void;
}

interface Outcome {
  output?: string;
  evidence?: Artifact;
  // Changes to local state and the action receipt commit together.
  commit?: () => string;
  stop?: boolean;
}

export function tool<S extends z.ZodObject>(
  ctx: Context, name: string, description: string, schema: S,
  perform: (input: z.output<S>, signal: AbortSignal) => Promise<Outcome>,
  standalone = false,
): Tool {
  const { store, work } = ctx;
  const limits = store.config.limits;
  const bounded = (output: string) => Buffer.byteLength(output) > limits.toolBytes
    ? utf8Prefix(output, limits.toolBytes - 16) + '\n[truncated]' : output;
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema);
  return {
    spec: { name, description, inputSchema },
    ...(standalone ? { standalone: true as const } : {}),
    parse(raw) {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new Error('Arguments do not match the tool schema');
      return parsed.data;
    },
    approval() {
      try {
        checkDispatch(store, work.id, Date.now());
        return { kind: 'none' };
      } catch (error) {
        ctx.fault(error);
        return { kind: 'deny', reason: 'Permission no longer active' };
      }
    },
    async execute(raw, { signal }): Promise<ToolResult> {
      const hash = digest(JSON.stringify(raw));
      const fail = (output: string) => ({ output, isError: true });
      try {
        signal.throwIfAborted();
        const previous = store.transaction(() => {
          checkDispatch(store, work.id, Date.now());
          const known = store.get<{result: string | null}>(
            'SELECT result FROM actions WHERE work=? AND name=? AND digest=?', work.id, name, hash);
          if (known) {
            if (!known.result) throw new PolicyError('Unresolved tool action');
            return JSON.parse(known.result) as ToolResult;
          }
          const { count } = store.one<{count: number}>('SELECT count(*) AS count FROM actions WHERE work=?', work.id);
          if (count >= limits.maxToolCalls) throw new PolicyError('Tool limit reached');
          store.run('INSERT INTO actions(work,name,digest,created) VALUES(?,?,?,?)', work.id, name, hash, Date.now());
          return undefined;
        });
        if (previous) {
          // Repeating the exact same failed operation can only replay this
          // receipt. Park the loop before paying for another identical step.
          if (previous.isError) throw new PolicyError('Repeated failed action: ' + name);
          const replay = 'Cached result from this work item. No new observation or action occurred.\n' + previous.output;
          return { ...previous, output: bounded(replay) };
        }
        const record = (result: ToolResult) => {
          store.run('UPDATE actions SET result=? WHERE work=? AND name=? AND digest=?',
            JSON.stringify(result), work.id, name, hash);
          return result;
        };
        try {
          const outcome = await perform(raw as z.output<S>, signal);
          return store.transaction(() => {
            signal.throwIfAborted();
            checkDispatch(store, work.id, Date.now());
            let output = outcome.commit?.() ?? outcome.output ?? '';
            if (outcome.evidence) {
              const id = saveEvidence(store, work.id, outcome.evidence);
              output = `Evidence #${id}\n` + output;
            }
            return record({ output: bounded(output), isError: false, ...(outcome.stop ? { stopAfterExecution: true } : {}) });
          });
        } catch (error) {
          if (error instanceof InputError) return record(fail(error.message));
          throw error;
        }
      } catch (error) {
        if (!signal.aborted) ctx.fault(error);
        return fail(safeMessage(error));
      }
    },
  };
}
