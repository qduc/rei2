import type { ModelConfig } from '../config.ts';
import { PolicyError, StorageError } from '../errors.ts';
import type { Reserve } from '../runtime/model.ts';
import type { Store } from './db.ts';

const DAY = 86_400_000;

export function cost(model: ModelConfig, input: number, output: number): number {
  const { pricing } = model;
  if (pricing.kind === 'local') return 0;
  // One dollar per million tokens equals one microdollar per token.
  return Math.ceil(input * pricing.inputUsdPerMillion + output * pricing.outputUsdPerMillion);
}

export interface Spend {
  calls: number;
  unsettled: number;
  tokens: number;
  micros: number;
  dayTokens: number;
  dayMicros: number;
  runCalls: number;
  runMicros: number;
  runTokens: number;
}

export function spend(store: Store, work = 0, now = Date.now()): Spend {
  const dayStart = Math.floor(now / DAY) * DAY;
  return store.one<Spend>(`
    SELECT count(*) AS calls, count(*) FILTER (WHERE settled=0) AS unsettled,
      coalesce(sum(input+output),0) AS tokens, coalesce(sum(micros),0) AS micros,
      coalesce(sum(input+output) FILTER (WHERE created >= ?),0) AS dayTokens,
      coalesce(sum(micros) FILTER (WHERE created >= ?),0) AS dayMicros,
      count(*) FILTER (WHERE work=?) AS runCalls,
      coalesce(sum(micros) FILTER (WHERE work=?),0) AS runMicros,
      coalesce(sum(input+output) FILTER (WHERE work=?),0) AS runTokens
    FROM charges`, dayStart, dayStart, work, work, work);
}

export function checkDispatch(store: Store, work: number, now: number): void {
  store.assertWorker();
  const { mode, status, kind, interruption } = store.one<{
    mode: string; status: string; kind: string; interruption: string | null;
  }>('SELECT mode,status,kind,interruption FROM operator,work WHERE work.id=?', work);
  if (mode !== 'ready' || status !== 'running' || interruption) throw new PolicyError('Work is paused or inactive');
  const end = store.config.trialEndsAt;
  if ((kind !== 'once' && !end) || (end && now >= Date.parse(end))) {
    throw new PolicyError('No active trial');
  }
  store.ensureCapacity();
}

// Reserve the entire configured input window, independent of heuristic token
// counts. Transport errors or a process crash leave an explicit unsettled debit.
export function reserveAttempt(store: Store, work: number, now = Date.now()): ReturnType<Reserve> {
  const { model, limits } = store.config;
  const input = model.contextTokens;
  const output = model.maxOutputTokens;
  const amount = cost(model, input, output);
  const id = store.transaction(() => {
    checkDispatch(store, work, now);
    const used = spend(store, work, now);
    if (used.runCalls >= limits.maxModelCalls) throw new PolicyError('Model call limit reached');
    if (used.tokens + input + output > limits.trialTokens || used.dayTokens + input + output > limits.dailyTokens) {
      throw new PolicyError('Token allowance exhausted');
    }
    if (used.runMicros + amount > limits.runMicros || used.dayMicros + amount > limits.dayMicros ||
        used.micros + amount > limits.trialMicros) throw new PolicyError('Spend allowance exhausted');
    return store.run('INSERT INTO charges(work,created,model,input,output,micros) VALUES(?,?,?,?,?,?)',
      work, now, model.name, input, output, amount).lastInsertRowid;
  });
  return usage => {
    const micros = cost(model, usage.inputTokens, usage.outputTokens);
    const overrun = usage.inputTokens > input || usage.outputTokens > output || micros > amount;
    store.transaction(() => {
      const changed = store.run('UPDATE charges SET settled=1,input=?,output=?,micros=? WHERE id=? AND settled=0',
        usage.inputTokens, usage.outputTokens, micros, id);
      if (!changed.changes) throw new StorageError('Duplicate settlement');
      if (overrun) store.run("UPDATE operator SET mode='stopped',reason='Provider exceeded contract',changed=?", Date.now());
    });
    if (overrun) throw new PolicyError('Provider exceeded contract');
  };
}
