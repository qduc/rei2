import type { ModelConfig } from '../config.ts';
import { InputError, PolicyError, StorageError } from '../errors.ts';
import type { Reserve } from '../runtime/model.ts';
import type { Store } from './db.ts';

const DAY = 86_400_000;

export function cost(model: ModelConfig, input: number, output: number): number {
  const { pricing } = model;
  if (pricing.kind === 'local') return 0;
  // One dollar per million tokens equals one microdollar per token.
  return Math.ceil(input * pricing.inputUsdPerMillion + output * pricing.outputUsdPerMillion);
}

// Cache writes are accounted at the configured non-cached upper rate. A missing
// or inconsistent cached count never earns a discount. Reserving still uses cost().
export function cacheCost(model: ModelConfig, input: number, output: number, cached: number, written?: number): number {
  const { pricing } = model;
  if (pricing.kind !== 'metered' || !pricing.settlement) return cost(model, input, output);
  const valid = Number.isSafeInteger(cached) && cached >= 0 && cached <= input ? cached : 0;
  const rates = pricing.settlement;
  const writes = written !== undefined && Number.isSafeInteger(written) && written >= 0 && written <= input - valid ? written : input - valid;
  return Math.ceil((input - valid - writes) * rates.inputUsdPerMillion + writes * (rates.cacheWriteUsdPerMillion ?? rates.inputUsdPerMillion) +
    valid * rates.cachedInputUsdPerMillion + output * rates.outputUsdPerMillion);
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
    const validCache = Number.isSafeInteger(usage.cachedInputTokens) && usage.cachedInputTokens >= 0 && usage.cachedInputTokens <= usage.inputTokens;
    const cached = validCache ? usage.cachedInputTokens : 0;
    const validWrites = usage.cacheWriteTokens === undefined || (Number.isSafeInteger(usage.cacheWriteTokens) && usage.cacheWriteTokens >= 0 && usage.cacheWriteTokens <= usage.inputTokens-cached);
    const invalid = usage.inputTokens > input || usage.outputTokens > output || !validCache || !validWrites ||
      (model.serviceTier !== undefined && usage.serviceTier !== model.serviceTier);
    const micros = invalid ? cost(model, usage.inputTokens, usage.outputTokens) : cacheCost(model, usage.inputTokens, usage.outputTokens, cached, usage.cacheWriteTokens);
    const overrun = invalid || micros > amount;
    store.transaction(() => {
      const changed = store.run('UPDATE charges SET settled=1,input=?,output=?,micros=? WHERE id=? AND settled=0',
        usage.inputTokens, usage.outputTokens, micros, id);
      if (!changed.changes) throw new StorageError('Duplicate settlement');
      if (model.pricing.kind === 'metered' && model.pricing.settlement) {
        store.run(`INSERT INTO charge_pricing(charge,sourceEvent,cachedInput,cacheWrite,previousMicros,effectiveMicros,rates,created,kind)
          VALUES(?,NULL,?,?,?,?,?,?,'settlement')`, id, cached, validWrites ? usage.cacheWriteTokens ?? null : null, amount, micros, JSON.stringify({...model.pricing.settlement, ...(model.serviceTier ? {requestedServiceTier:model.serviceTier, actualServiceTier:usage.serviceTier ?? null} : {}), ...(invalid ? {fallbackToReservationRates:true} : {}), ...(usage.noChargeReason ? {noChargeReason:usage.noChargeReason} : {})}), Date.now());
      }
      if (overrun) store.run("UPDATE operator SET mode='stopped',reason='Provider exceeded contract',changed=?", Date.now());
    });
    if (overrun) throw new PolicyError('Provider exceeded contract');
  };
}

// Offline, operator-only reconciliation of legacy settled debits. Match an entire
// work's ordered receipts exactly; incomplete or ambiguous work gets no credits.
// No provider requests, parameter guesses, or modification of historical receipts.
export function repriceCache(store: Store, apply = false, now = Date.now()) {
  store.assertWorker();
  const model = store.config.model;
  if (model.pricing.kind !== 'metered' || !model.pricing.settlement) throw new InputError('Configure cache-aware settlement rates first');
  const rates = JSON.stringify(model.pricing.settlement);
  return store.transaction(() => {
    if (store.get("SELECT id FROM work WHERE status IN ('running','queued')")) throw new PolicyError('Wait until all work is idle before repricing');
    const works = store.all<{work: number}>('SELECT DISTINCT work FROM charges ORDER BY work');
    let corrected = 0, skipped = 0, already = 0, previousMicros = 0, effectiveMicros = 0;
    for (const { work } of works) {
      const charges = store.all<{id: number; created: number; model: string; input: number; output: number; micros: number; settled: number; priced: number; reconciled: number}>(
        `SELECT c.*,p.charge IS NOT NULL AS priced,r.charge IS NOT NULL AS reconciled FROM charges c
         LEFT JOIN charge_pricing p ON p.charge=c.id LEFT JOIN reconciliations r ON r.charge=c.id WHERE c.work=? ORDER BY c.id`,work);
      const events = store.all<{id: number; created: number; body: string}>("SELECT id,created,body FROM events WHERE work=? AND type='usage' ORDER BY id", work);
      const changes: {charge: typeof charges[number]; event: typeof events[number]; cached: number; written: number | null; micros: number}[] = [];
      let valid = charges.length === events.length;
      for (let i=0; valid && i<charges.length; i++) {
        const charge=charges[i]!, event=events[i]!;
        let usage: {inputTokens?: unknown; outputTokens?: unknown; cachedInputTokens?: unknown; cacheWriteTokens?: unknown};
        try { usage = JSON.parse(event.body).usage; } catch { valid=false; break; }
        if (!usage || charge.model !== model.name || charge.settled !== 1 || charge.reconciled ||
            usage.inputTokens !== charge.input || usage.outputTokens !== charge.output ||
            !Number.isSafeInteger(usage.cachedInputTokens) || Number(usage.cachedInputTokens)<0 || Number(usage.cachedInputTokens)>charge.input ||
            event.created<charge.created || (charges[i+1] && event.created>charges[i+1]!.created)) { valid=false; break; }
        if (charge.priced) continue;
        const cached=Number(usage.cachedInputTokens);
        const rawWritten = usage.cacheWriteTokens;
        if (rawWritten !== undefined && (!Number.isSafeInteger(rawWritten) || Number(rawWritten)<0 || Number(rawWritten)>charge.input-cached)) { valid=false; break; }
        const written = rawWritten === undefined ? null : Number(rawWritten);
        const micros=cacheCost(model,charge.input,charge.output,cached,written ?? undefined);
        if (micros>charge.micros) { valid=false; break; }
        changes.push({charge,event,cached,written,micros});
      }
      if (!valid) { skipped+=charges.filter(c=>!c.priced).length; continue; }
      already+=charges.filter(c=>c.priced).length;
      for (const {charge,event,cached,written,micros} of changes) {
        previousMicros+=charge.micros; effectiveMicros+=micros; corrected++;
        if (apply) {
          store.run(`INSERT INTO charge_pricing(charge,sourceEvent,cachedInput,cacheWrite,previousMicros,effectiveMicros,rates,created,kind)
            VALUES(?,?,?,?,?,?,?,?,'historical')`,charge.id,event.id,cached,written,charge.micros,micros,rates,now);
          store.run('UPDATE charges SET micros=? WHERE id=? AND settled=1',micros,charge.id);
        }
      }
    }
    return { applied: apply, corrected, skipped, already, previousMicros, effectiveMicros, creditedMicros: previousMicros-effectiveMicros };
  });
}

// A one-time reviewed tariff correction to existing cache-priced charges. Never
// alter earlier receipts or earlier review records. Only an offline operator
// may apply explicit reviewed evidence. The current configured settlement rates
// must be compatible with the observed provider tariff.
export function reviewCacheRates(store: Store, reference: string, apply = false, now = Date.now()) {
  store.assertWorker();
  if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(reference)) throw new InputError('Invalid provider review reference');
  const model=store.config.model;
  if (model.pricing.kind !== 'metered' || !model.pricing.settlement) throw new InputError('Configure reviewed settlement rates');
  const settlement=model.pricing.settlement;
  const rates=JSON.stringify(settlement);
  return store.transaction(()=>{
    if (store.get("SELECT id FROM work WHERE status='running'")) throw new PolicyError('Wait until active work has ended');
    const rows=store.all<{id:number;model:string;input:number;output:number;micros:number;settled:number;cachedInput:number;cacheWrite:number|null;effectiveMicros:number;rates:string;reviewed:number}>(
      `SELECT c.*,p.cachedInput,p.cacheWrite,p.effectiveMicros,p.rates,r.charge IS NOT NULL AS reviewed
       FROM charges c JOIN charge_pricing p ON c.id=p.charge LEFT JOIN charge_rate_reviews r ON r.charge=c.id ORDER BY c.id`);
    let corrected=0,skipped=0,already=0,previousMicros=0,effectiveMicros=0;
    for(const row of rows){
      if(row.reviewed){already++;continue;}
      const prior=JSON.parse(row.rates) as {fallbackToReservationRates?:boolean;reference?:string};
      if(row.model!==model.name||row.settled!==1||row.effectiveMicros!==row.micros||prior.fallbackToReservationRates||prior.reference===settlement.reference||row.cachedInput>row.input||(row.cacheWrite!==null&&row.cacheWrite>row.input-row.cachedInput)){skipped++;continue;}
      const micros=cacheCost(model,row.input,row.output,row.cachedInput,row.cacheWrite??undefined);
      if(micros>row.micros){skipped++;continue;}
      corrected++;previousMicros+=row.micros;effectiveMicros+=micros;
      if(apply){
        store.run('INSERT INTO charge_rate_reviews(charge,previousMicros,effectiveMicros,rates,reference,created) VALUES(?,?,?,?,?,?)',row.id,row.micros,micros,rates,reference,now);
        store.run('UPDATE charges SET micros=? WHERE id=? AND settled=1',micros,row.id);
      }
    }
    return {applied:apply,corrected,skipped,already,previousMicros,effectiveMicros,creditedMicros:previousMicros-effectiveMicros};
  });
}
