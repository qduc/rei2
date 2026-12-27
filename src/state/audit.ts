import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { InputError, PolicyError } from '../errors.ts';
import type { Store } from './db.ts';
import { workFindings } from './evidence.ts';

const file = new URL('../../REVISION', import.meta.url);
export const revision = existsSync(file) ? readFileSync(file, 'utf8').trim() : 'development';

// Keep the policy in force at the time of each attempt. Leave out endpoint
// paths, host directories, credential material and private key locations.
export function attemptRecord(store: Store, kind: string) {
  const { limits, model, http, readRoot, trialEndsAt, fetchHosts, execution } = store.config;
  const research = !['once', 'surface', 'feedback'].includes(kind);
  return {
    revision, trialEndsAt: trialEndsAt ?? null, limits,
    model: { name: model.name, contextTokens: model.contextTokens, maxOutputTokens: model.maxOutputTokens,
      maxRequestBytes: model.maxRequestBytes, api: model.api,
      tokenField: model.api === 'responses' ? 'max_output_tokens' : model.tokenField,
      reasoningEffort: model.reasoningEffort ?? null, ...(model.serviceTier ? {serviceTier:model.serviceTier} : {}), pricing: model.pricing },
    grants: {
      files: !!readRoot && (research || kind === 'once'),
      fetchHosts: research ? fetchHosts : [], execution: research ? execution?.kind ?? null : null,
      experimentEvidence: research && execution?.allowEvidence === true,
      canvasFiles: research && readRoot && http?.frameOrigin ? http.canvasFiles : [],
      publish: kind === 'surface' || kind === 'feedback',
    },
  };
}

export function audit(store: Store, id?: number) {
  if (!id) {
    return {
      revision,
      unsettled: store.all('SELECT * FROM charges WHERE settled=0 ORDER BY id LIMIT 50'),
      attention: store.all(`SELECT id,kind,status,reason,finished FROM work WHERE status IN ('blocked','failed')
        ORDER BY id DESC LIMIT 50`),
    };
  }
  const work = store.get('SELECT id,kind,status,mission,parent,due,started,finished,reason FROM work WHERE id=?', id);
  if (!work) throw new InputError('Unknown work ID');
  return {
    work,
    wakeReschedules: store.all(`SELECT created,json_extract(body,'$.previousDue') AS previousDue,json_extract(body,'$.due') AS due FROM events WHERE work=? AND type='wake_rescheduled' ORDER BY id`, id),
    operatorReview: store.get(`SELECT created,json_extract(body,'$.version') AS version FROM events
      WHERE work=? AND attempt=0 AND type='operator_review'`, id),
    attempts: store.all<{ attempt: number; created: number; body: string }>(
      "SELECT attempt,created,body FROM events WHERE work=? AND type='attempt_started' ORDER BY id", id)
      .map(({ attempt, created, body }) => {
        // A retry changes the work row's due time. Older attempt records did
        // not include it, so a historical delay cannot safely be inferred.
        const { due = null, ...policy } = JSON.parse(body) as { due?: number } & Record<string, unknown>;
        return { attempt, due, created, startDelayMs: due === null ? null : created - due, policy };
      }),
    actions: store.all(`SELECT id,name,digest,created,result IS NULL AS uncertain,
      json_extract(result,'$.isError') AS failed FROM actions WHERE work=? ORDER BY id`, id),
    evidence: store.all('SELECT id,kind,digest FROM evidence WHERE work=? ORDER BY id', id),
    findings: workFindings(store, id),
    chargeRateReviews: store.all(`SELECT r.* FROM charge_rate_reviews r JOIN charges c ON c.id=r.charge WHERE c.work=? ORDER BY r.charge`, id),
    chargePricing: store.all(`SELECT p.* FROM charge_pricing p JOIN charges c ON c.id=p.charge WHERE c.work=? ORDER BY p.charge`, id),
    charges: store.all(`SELECT c.*,r.reference,r.created AS reviewed,r.reservedInput,r.reservedOutput,r.reservedMicros
      FROM charges c LEFT JOIN reconciliations r ON c.id=r.charge WHERE c.work=? ORDER BY c.id`, id),
  };
}

const receipt = z.strictObject({
  inputTokens: z.int().min(0).max(100_000_000),
  outputTokens: z.int().min(0).max(100_000_000),
  micros: z.int().min(0).max(2_000_000_000_000),
  reference: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/),
});

// Only available through the local CLI, with the service offline and the
// operator stopped. Preserve the original debit alongside the verified count.
export function reconcile(store: Store, id: number, raw: unknown) {
  const data = receipt.parse(raw);
  store.assertWorker();
  return store.transaction(() => {
    if (!store.get("SELECT singleton FROM operator WHERE mode='stopped'") ||
        store.get("SELECT id FROM work WHERE status='running'")) {
      throw new PolicyError('Stop all work before reconciliation');
    }
    const pending = store.get<{input: number; output: number; micros: number}>(
      'SELECT input,output,micros FROM charges WHERE id=? AND settled=0', id);
    if (!pending) throw new InputError('No unsettled charge with this ID');
    store.run(`INSERT INTO reconciliations(charge,reference,created,reservedInput,reservedOutput,reservedMicros)
      VALUES(?,?,?,?,?,?)`, id, data.reference, Date.now(), pending.input, pending.output, pending.micros);
    store.run('UPDATE charges SET input=?,output=?,micros=?,settled=1 WHERE id=?',
      data.inputTokens, data.outputTokens, data.micros, id);
    return { charge: id, settled: true, mode: 'stopped' };
  });
}
