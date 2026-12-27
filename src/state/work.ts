import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PolicyError, InputError } from '../errors.ts';
import { attemptRecord } from './audit.ts';
import { digest, type Store } from './db.ts';
import { cost, spend } from './ledger.ts';
import { workFindings } from './evidence.ts';

export type Kind = 'once' | 'message' | 'mission' | 'wake' | 'feedback' | 'surface';
export type Status = 'queued' | 'running' | 'completed' | 'blocked' | 'failed' | 'cancelled';
export type Mode = 'ready' | 'paused' | 'stopped';
export interface Operator { mode: Mode; reason: string; mission: number | null; changed: number }
export interface Work {
  id: number;
  kind: Kind;
  prompt: string;
  status: Status;
  mission: number | null;
  parent: number | null;
  due: number;
  created: number;
  started: number | null;
  finished: number | null;
  output: string | null;
  reason: string | null;
  attempts: number;
  depth: number;
  interruption: 'pause' | 'stop' | null;
}

export const requestId = z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/);
export const instruction = z.string().trim().min(1).max(12_000);
export const commandSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('message'), text: instruction }),
  z.strictObject({ type: z.literal('mission'), text: instruction }),
  z.strictObject({ type: z.literal('reschedule_wake'), work: z.int().positive(), due: z.int().positive() }),
  z.strictObject({ type: z.enum(['pause', 'resume', 'stop']) }),
]);
export type Command = z.infer<typeof commandSchema>;
export interface Receipt { request: string; work?: number; mode: Mode }

export const operator = (store: Store) => store.one<Operator>('SELECT * FROM operator');
export const getWork = (store: Store, id: number) => store.get<Work>('SELECT * FROM work WHERE id=?', id);

// Read committed records independently of the model's final text.
export function workRecords(store: Store, id: number) {
  // A citation is separate from the snapshot the runner received.
  const evidence = store.all<{ id: number; kind: string; inputEvidenceId: number | null }>(
    `SELECT id,kind,CASE WHEN kind='experiment' THEN json_extract(source,'$.input.id') END AS inputEvidenceId
     FROM evidence WHERE work=? ORDER BY id`, id);
  return {
    evidence: evidence.map(({ id, kind, inputEvidenceId }) => kind === 'experiment' ? { id, kind, inputEvidenceId } : { id, kind }),
    findings: workFindings(store, id),
    followUps: store.all<Pick<Work, 'id' | 'kind' | 'due' | 'status'>>(
      'SELECT id,kind,due,status FROM work WHERE parent=? ORDER BY id', id),
  };
}

// Call under the transaction that accepts the originating command, action or feedback.
export function enqueue(store: Store, kind: Kind, text: string, due: number, parent?: Work): number {
  const { count } = store.one<{count: number}>("SELECT count(*) AS count FROM work WHERE status='queued'");
  if (count >= 100) throw new PolicyError('Inbox full');
  const depth = parent ? parent.depth + 1 : 0;
  // A published version can receive feedback even if the process died
  // before its creator's final receipt. Keep its generation limit only.
  const dependsOn = kind === 'feedback' ? null : parent?.id ?? null;
  if (depth > store.config.limits.maxConsecutiveWakes) throw new PolicyError('Autonomous wake limit reached');
  return Number(store.run(`INSERT INTO work(kind,prompt,mission,parent,due,created,status,depth)
    VALUES(?,?,?,?,?,?,'queued',?)`, kind, text, kind === 'once' ? null : operator(store).mission,
    dependsOn, due, Date.now(), depth).lastInsertRowid);
}

export function command(store: Store, actor: string, action: Command, request: string = randomUUID()): Receipt {
  const data = commandSchema.parse(action);
  requestId.parse(request);
  const hash = digest(JSON.stringify(data));
  return store.transaction(() => {
    const previous = store.get<{digest: string; result: string}>(
      'SELECT digest,result FROM commands WHERE actor=? AND request=?', actor, request);
    if (previous) {
      if (previous.digest !== hash) throw new InputError('Request ID already used for a different command');
      return JSON.parse(previous.result) as Receipt;
    }
    const now = Date.now();
    let work: number | undefined;
    if (data.type === 'mission' || data.type === 'message') {
      store.ensureCapacity();
      if (data.type === 'mission') {
        if (actor !== 'local') throw new PolicyError('Only the local operator can set the mission');
        if (store.get("SELECT id FROM work WHERE status='running'")) throw new PolicyError('Wait until the worker is idle');
        const id = store.run('INSERT INTO missions(text,created) VALUES(?,?)', data.text, now).lastInsertRowid;
        store.run("UPDATE work SET status='cancelled',reason='Mission superseded',finished=? WHERE status='queued'", now);
        store.run("UPDATE operator SET mission=?,changed=?,reason='Mission updated'", id, now);
      }
      work = enqueue(store, data.type, data.text, now);
    } else if (data.type === 'reschedule_wake') {
      if (actor !== 'local') throw new PolicyError('Only the local operator can reschedule a wake');
      const previous = getWork(store, data.work);
      const { minWakeSeconds, maxWakeSeconds } = store.config.limits;
      const end = store.config.trialEndsAt;
      if (!previous || previous.kind !== 'wake' || previous.status !== 'queued' || previous.mission !== operator(store).mission ||
          !previous.parent || getWork(store, previous.parent)?.status !== 'completed') throw new PolicyError('Wake is not queued with a completed parent in the current mission');
      if (!end || data.due < now + minWakeSeconds * 1000 || data.due > now + maxWakeSeconds * 1000 ||
          data.due >= Date.parse(end) || data.due >= previous.due) throw new InputError('Earlier wake must fit the configured delay and trial');
      store.run('UPDATE work SET due=? WHERE id=?', data.due, data.work);
      store.run(`INSERT INTO events(work,attempt,type,body,created) VALUES(?,0,'wake_rescheduled',?,?)`,
        data.work, JSON.stringify({ previousDue: previous.due, due: data.due }), now);
      work = data.work;
    } else {
      const mode = data.type === 'resume' ? 'ready' : data.type === 'stop' ? 'stopped' : 'paused';
      // A fast resume cannot erase an interruption that the active worker
      // hasn't observed yet. A stop always takes precedence over a pause.
      if (data.type !== 'resume') {
        store.run("UPDATE work SET interruption=? WHERE status='running' AND interruption IS NOT 'stop'", data.type);
      }
      store.run('UPDATE operator SET mode=?,changed=?,reason=?', mode, now, 'Operator ' + data.type);
    }
    const receipt = { request, mode: operator(store).mode, ...(work ? { work } : {}) };
    store.run('INSERT INTO commands(actor,request,digest,command,result,created) VALUES(?,?,?,?,?,?)',
      actor, request, hash, data.type, JSON.stringify(receipt), now);
    return receipt;
  });
}

const eligible = `status='queued' AND due<=? AND
  (parent IS NULL OR EXISTS(SELECT 1 FROM work AS previous WHERE previous.id=work.parent AND previous.status='completed'))`;

type WorkSummary = Omit<Work, 'prompt' | 'mission' | 'output' | 'depth' | 'parent'> & { wakeReason: string | null };

export function status(store: Store, now = Date.now()) {
  const { limits, trialEndsAt, model } = store.config;
  const used = spend(store, 0, now);
  const current = operator(store);
  const projection = `id,kind,status,attempts,created,due,started,finished,reason,interruption,
    CASE WHEN kind='wake' THEN prompt END AS wakeReason`;
  const next = store.get<WorkSummary>(`SELECT ${projection} FROM work WHERE status='queued' ORDER BY due,id LIMIT 1`);
  const active = store.get<WorkSummary>(`SELECT ${projection} FROM work WHERE status='running'`);
  const last = store.get<WorkSummary>(`SELECT ${projection} FROM work WHERE finished IS NOT NULL ORDER BY finished DESC,id DESC LIMIT 1`);
  const trialActive = !!trialEndsAt && Date.parse(trialEndsAt) > now;
  const storage = store.storage();
  const alerts: string[] = [];
  if (storage.usedBytes >= storage.limitBytes * 0.85 || storage.freeBytes < 64 * 1024 * 1024) alerts.push('storage_low');
  if (active?.started && now > active.started + limits.turnMs + 30_000) alerts.push('turn_overdue');
  // A queued child can wait on its parent, and only one item runs at once.
  // Start the idle clock when both the worker and the item are ready.
  if (!active && current.mode === 'ready' && next && trialActive && next.due <= now) {
    const runnable = store.get<{due: number}>(`SELECT due FROM work WHERE ${eligible} ORDER BY due LIMIT 1`, now);
    if (runnable && now - Math.max(runnable.due, current.changed, last?.finished ?? 0) > 60_000) alerts.push('queue_overdue');
  }
  if (next && trialEndsAt && !trialActive) alerts.push('trial_expired');
  if (last?.status === 'blocked' || last?.status === 'failed') alerts.push('work_' + last.status);
  if (used.unsettled && store.get(`SELECT id FROM charges WHERE settled=0
      AND (work IS NOT ? OR created < ?) LIMIT 1`, active?.id ?? null, now - limits.requestMs - 30_000)) {
    alerts.push('unsettled_usage');
  }
  const tokens = model.contextTokens + model.maxOutputTokens;
  const price = cost(model, model.contextTokens, model.maxOutputTokens);
  if (used.tokens >= limits.trialTokens * 0.9 || used.dayTokens >= limits.dailyTokens * 0.9 ||
      used.tokens + tokens > limits.trialTokens || used.dayTokens + tokens > limits.dailyTokens) alerts.push('tokens_low');
  if (price && (price > limits.runMicros || used.micros + price > limits.trialMicros ||
      used.dayMicros + price > limits.dayMicros || used.micros >= limits.trialMicros * 0.9 ||
      used.dayMicros >= limits.dayMicros * 0.9)) alerts.push('spend_low');
  return {
    ...current, trialEndsAt: trialEndsAt ?? null, trialActive, alerts, storage,
    active: active ?? null, next: next ?? null, last: last ?? null,
    pending: store.one<{n: number}>("SELECT count(*) AS n FROM work WHERE status='queued'").n,
    spending: used, remaining: {
      dayTokens: limits.dailyTokens - used.dayTokens, trialTokens: limits.trialTokens - used.tokens,
      dayMicros: limits.dayMicros - used.dayMicros, trialMicros: limits.trialMicros - used.micros,
    },
  };
}

export function startWork(store: Store, once?: string): Work | undefined {
  store.assertWorker();
  const now = Date.now();
  const end = store.config.trialEndsAt;
  if (!once && (!end || now >= Date.parse(end))) return;
  if (!once && !store.get(`SELECT id FROM work WHERE ${eligible} LIMIT 1`, now)) return;
  return store.transaction(() => {
    if (operator(store).mode !== 'ready') {
      if (once) throw new PolicyError('Worker paused or stopped');
      return;
    }
    store.ensureCapacity();
    const id = once ? enqueue(store, 'once', instruction.parse(once), now) :
      store.get<{id: number}>(`SELECT id FROM work WHERE ${eligible} ORDER BY due,id LIMIT 1`, now)?.id;
    if (!id) return;
    store.run("UPDATE work SET status='running',started=?,attempts=attempts+1,reason=NULL,interruption=NULL WHERE id=?", now, id);
    const work = getWork(store, id)!;
    store.run("INSERT INTO events(work,attempt,type,body,created) VALUES(?,?,'attempt_started',?,?)",
      work.id, work.attempts, JSON.stringify({ ...attemptRecord(store, work.kind), due: work.due }), now);
    return work;
  });
}

export function finishWork(store: Store, work: Work, state: 'completed' | 'failed' | 'blocked' | 'cancelled',
  reason: string | null, output: string | null, retry = false, retryAfterMs = 0) {
  store.assertWorker();
  return store.transaction(() => {
    const interruption = getWork(store, work.id)?.interruption;
    if (interruption === 'stop' || (interruption === 'pause' && state !== 'completed')) {
      state = 'cancelled';
      reason = interruption === 'stop' ? 'Operator stopped work' : 'Operator paused work';
      retry = interruption === 'pause';
      output = null;
    }
    const pending = store.get('SELECT id FROM actions WHERE work=? AND result IS NULL', work.id);
    if (pending) { state = 'blocked'; reason = 'Uncertain tool outcome. Operator review required'; }
    const now = Date.now();
    const retryDue=now+Math.max(1_000*2**work.attempts, Number.isFinite(retryAfterMs) ? Math.max(0,retryAfterMs) : 0);
    const retrying = !pending && retry && work.kind !== 'once' && work.attempts < store.config.limits.maxAttempts &&
      (!store.config.trialEndsAt || retryDue<Date.parse(store.config.trialEndsAt));
    const final = retrying ? 'queued' : state;
    const due = retrying ? retryDue : work.due;
    const update = store.run(`UPDATE work SET status=?,reason=?,output=?,finished=?,due=?
      WHERE id=? AND attempts=? AND status='running'`, final, reason, output, retrying ? null : now, due, work.id, work.attempts);
    if (!update.changes) throw new PolicyError('Stale worker completion');
    if (!retrying && final !== 'completed') {
      store.run("UPDATE work SET status='cancelled',finished=?,reason='Parent did not complete' WHERE parent=? AND status='queued'", now, work.id);
    }
    return final;
  });
}

export function recover(store: Store) {
  store.assertWorker();
  const work = store.get<Work>("SELECT * FROM work WHERE status='running'");
  if (!work) return;
  const terminal = store.get<{body: string}>(
    "SELECT body FROM events WHERE work=? AND attempt=? AND type='turn_ended' ORDER BY id DESC LIMIT 1", work.id, work.attempts);
  if (terminal) {
    const data = JSON.parse(terminal.body) as { result: {kind: string}; text: string };
    if (data.result.kind === 'completed') {
      return finishWork(store, work, 'completed', null, data.text);
    }
  }
  return finishWork(store, work, 'blocked', 'Worker interrupted before completion', null, true);
}
