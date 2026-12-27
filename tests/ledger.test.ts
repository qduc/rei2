import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { PolicyError, StorageError } from '../src/errors.ts';
import { cacheCost, cost, repriceCache, reviewCacheRates, reserveAttempt, spend } from '../src/state/ledger.ts';
import { Store } from '../src/state/db.ts';

const DAY = 86_400_000;
const day = Date.UTC(2026, 0, 2);

function open(t: { after(fn: () => void): void }, limits: Record<string, number> = {}, trialEndsAt?: string) {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-ledger-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const config = configSchema.parse({
    stateDir,
    model: { url: 'https://provider.example/v1', name: 'metered-test', contextTokens: 1024,
      maxOutputTokens: 256, pricing: { kind: 'metered', inputUsdPerMillion: 0.001, outputUsdPerMillion: 0.002 } },
    limits: { maxModelCalls: 8, dailyTokens: 10_000, trialTokens: 20_000,
      runMicros: 10_000, dayMicros: 10_000, trialMicros: 20_000, ...limits },
    ...(trialEndsAt ? { trialEndsAt } : {}),
  });
  const store = new Store(config);
  store.run("INSERT INTO work(kind,prompt,due,created,status) VALUES('once','test',0,0,'running')");
  store.acquireWorker();
  t.after(() => store.close());
  return { config, store, work: 1 };
}

test('rounds cost up, reserves the full configured window, then settles the remainder once', t => {
  const { config, store, work } = open(t);
  assert.equal(cost(config.model, 1024, 256), 2);
  const settle = reserveAttempt(store, work, day);
  assert.deepEqual({ ...spend(store, work, day) }, {
    calls: 1, unsettled: 1, tokens: 1280, micros: 2,
    dayTokens: 1280, dayMicros: 2, runCalls: 1, runMicros: 2, runTokens: 1280,
  });
  settle({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
  assert.deepEqual({ ...spend(store, work, day) }, {
    calls: 1, unsettled: 0, tokens: 15, micros: 1,
    dayTokens: 15, dayMicros: 1, runCalls: 1, runMicros: 1, runTokens: 15,
  });
  assert.throws(() => settle({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }), StorageError);
});

test('unsettled receipts persist and count across reopen; UTC day resets while trial totals remain', t => {
  const { config, store, work } = open(t, { dailyTokens: 1500, trialTokens: 2600 });
  reserveAttempt(store, work, day);
  store.close();
  const reopened = new Store(config);
  reopened.acquireWorker();
  t.after(() => reopened.close());
  assert.equal(spend(reopened, work, day + DAY - 1).unsettled, 1);
  assert.equal(spend(reopened, work, day + DAY - 1).dayTokens, 1280);
  const nextDay = day + DAY;
  assert.equal(spend(reopened, work, nextDay).dayTokens, 0);
  reserveAttempt(reopened, work, nextDay);
  assert.equal(spend(reopened, work, nextDay).dayTokens, 1280);
  // The day allowance rolled over, but both unsettled receipts use trial tokens.
  assert.throws(() => reserveAttempt(reopened, work, nextDay), PolicyError);
  assert.equal(spend(reopened, work, nextDay).calls, 2);
});

test('inactive work, call/token caps, and each spend window reject without a debit', async t => {
  for (const mode of ['paused', 'inactive'] as const) {
    await t.test(mode, tt => {
      const { store, work } = open(tt);
      if (mode === 'paused') store.run("UPDATE operator SET mode='paused' WHERE singleton=1");
      else store.run("UPDATE work SET status='completed' WHERE id=?", work);
      assert.throws(() => reserveAttempt(store, work, day), PolicyError);
      assert.equal(spend(store, work, day).calls, 0);
    });
  }
  for (const [label, limits] of [
    ['calls', { maxModelCalls: 1 }], ['daily tokens', { dailyTokens: 1000 }],
    ['trial tokens', { trialTokens: 1000 }], ['run spend', { runMicros: 1 }],
    ['day spend', { dayMicros: 1 }], ['trial spend', { trialMicros: 1 }],
  ] as const) {
    await t.test(label, tt => {
      const { store, work } = open(tt, limits);
      if (label === 'calls') {
        store.run('INSERT INTO charges(work,created,model,input,output,micros,settled) VALUES(?,?,?,?,?,?,1)',
          work, day, 'metered-test', 1, 1, 1);
      }
      assert.throws(() => reserveAttempt(store, work, day), PolicyError);
      assert.equal(spend(store, work, day).calls, label === 'calls' ? 1 : 0);
    });
  }
});

test('settles provider overrun at actual usage and stops service', t => {
  const { store, work } = open(t);
  const settle = reserveAttempt(store, work, day);
  assert.throws(() => settle({ inputTokens: 2048, outputTokens: 300, cachedInputTokens: 0 }), PolicyError);
  assert.deepEqual({ ...store.one<{ mode: string; reason: string }>('SELECT mode,reason FROM operator') },
    { mode: 'stopped', reason: 'Provider exceeded contract' });
  assert.equal(spend(store, work, day).tokens, 2348);
  assert.equal(spend(store, work, day).unsettled, 0);
});

test('only one worker can hold the state lease at a time', t => {
  const { config, store } = open(t);
  const second = new Store(config);
  t.after(() => second.close());
  assert.throws(() => second.acquireWorker(), PolicyError);
  store.close();
  assert.doesNotThrow(() => second.acquireWorker());
});

const settlement = { inputUsdPerMillion: 1.1, cachedInputUsdPerMillion: 0.055, cacheWriteUsdPerMillion: 1.375, outputUsdPerMillion: 5.5, reference: 'terra-test' };
function priced(t: { after(fn: () => void): void }) {
  const { config, store } = open(t);
  store.close();
  const c = configSchema.parse({...config, model:{...config.model, pricing:{kind:'metered',inputUsdPerMillion:3,outputUsdPerMillion:11,settlement}}});
  const db = new Store(c); db.acquireWorker(); t.after(()=>db.close()); return {config:c,store:db,work:1};
}
test('cache-aware settlement keeps the full worst-case reservation and exact receipt', t => {
  const {config,store,work}=priced(t);
  assert.equal(cacheCost(config.model,1000,10,800,100),347);
  assert.equal(cacheCost(config.model,1000,10,800),374);
  const settle=reserveAttempt(store,work,day);
  assert.equal(spend(store,work,day).micros,5888);
  settle({inputTokens:1000,outputTokens:10,cachedInputTokens:800,cacheWriteTokens:100});
  assert.equal(spend(store,work,day).micros,347);
  const row=store.one<{previousMicros:number;effectiveMicros:number;cachedInput:number;cacheWrite:number;kind:string}>('SELECT previousMicros,effectiveMicros,cachedInput,cacheWrite,kind FROM charge_pricing');
  assert.deepEqual({...row},{previousMicros:5888,effectiveMicros:347,cachedInput:800,cacheWrite:100,kind:'settlement'});
  assert.throws(()=>settle({inputTokens:1000,outputTokens:10,cachedInputTokens:800}),StorageError);
});
test('inconsistent cached counts cannot discount usage or evade the stop', t => {
  const {store,work}=priced(t);
  const settle=reserveAttempt(store,work,day);
  assert.throws(()=>settle({inputTokens:1000,outputTokens:10,cachedInputTokens:1001}),PolicyError);
  assert.equal(spend(store,work,day).micros,3110);
  assert.equal(store.one<{mode:string}>('SELECT mode FROM operator').mode,'stopped');
});
test('historical correction only credits complete matched receipts, preserves the original debit, and is idempotent',t=>{
  const {store,work}=priced(t);
  store.run("UPDATE work SET status='completed' WHERE id=?",work);
  const add=(id:number,created:number,input:number,output:number,cached:number)=>{
    if(id>1) store.run("INSERT INTO work(id,kind,prompt,due,created,status) VALUES(?,'once','test',0,0,'completed')",id);
    store.run('INSERT INTO charges(work,created,model,input,output,micros,settled) VALUES(?,?,?,?,?,?,1)',id,created,'metered-test',input,output,input*3+output*11);
    store.run("INSERT INTO events(work,attempt,type,body,created) VALUES(?,1,'usage',?,?)",id,JSON.stringify({usage:{inputTokens:input,outputTokens:output,cachedInputTokens:cached}}),created+1);
  };
  add(1,day,1000,10,800);add(2,day+100,1000,10,1001);
  store.run("INSERT INTO charges(work,created,model,input,output,micros,settled) VALUES(2,?,'metered-test',1000,10,3110,1)",day+102);
  const trial=spend(store,work,day).micros;
  assert.deepEqual(repriceCache(store,false,day),{applied:false,corrected:1,skipped:2,already:0,previousMicros:3110,effectiveMicros:374,creditedMicros:2736});
  assert.equal(spend(store,work,day).micros,trial);
  assert.equal(repriceCache(store,true,day).creditedMicros,2736);
  assert.equal(spend(store,work,day).micros,trial-2736);
  assert.equal(repriceCache(store,true,day).corrected,0);
  const row=store.one<{previousMicros:number;effectiveMicros:number;sourceEvent:number;cachedInput:number}>('SELECT previousMicros,effectiveMicros,sourceEvent,cachedInput FROM charge_pricing');
  assert.deepEqual({...row},{previousMicros:3110,effectiveMicros:374,sourceEvent:1,cachedInput:800});
  assert.equal(store.one<{n:number}>('SELECT count(*) AS n FROM charges').n,3);
});
test('settlement configuration rejects rates that exceed reservation',t=>{
  const {config}=priced(t);
  assert.throws(()=>configSchema.parse({...config,model:{...config.model,pricing:{kind:'metered',inputUsdPerMillion:1,outputUsdPerMillion:2,settlement}}}),/settlement/i);
});

test('standard-tier settlement stops on an unexpected or missing provider tier',t=>{
  const {config,store}=priced(t);store.close();
  const c=configSchema.parse({...config,model:{...config.model,api:'responses',serviceTier:'default'}});
  const db=new Store(c);db.acquireWorker();t.after(()=>db.close());
  const settle=reserveAttempt(db,1,day);
  assert.throws(()=>settle({inputTokens:1000,outputTokens:10,cachedInputTokens:800,serviceTier:'priority'}),PolicyError);
  assert.equal(spend(db,1,day).micros,3110);
  const audit=db.one<{rates:string}>('SELECT rates FROM charge_pricing');assert.equal(JSON.parse(audit.rates).fallbackToReservationRates,true);
});
test('reviewed exact tariff retains the earlier correction and cannot double-credit',t=>{
  const {config,store}=priced(t);const debit=reserveAttempt(store,1,day);debit({inputTokens:1000,outputTokens:10,cachedInputTokens:800,cacheWriteTokens:100});
  store.run("UPDATE work SET status='completed' WHERE id=1");store.close();
  const cfg=configSchema.parse({...config,model:{...config.model,pricing:{kind:'metered',inputUsdPerMillion:3,outputUsdPerMillion:11,settlement:{inputUsdPerMillion:1,cachedInputUsdPerMillion:0.05,cacheWriteUsdPerMillion:1.25,outputUsdPerMillion:5,reference:'terra-standard'}}}});
  const db=new Store(cfg);db.acquireWorker();t.after(()=>db.close());
  const p=db.one<{effectiveMicros:number}>('SELECT effectiveMicros FROM charge_pricing');assert.equal(p.effectiveMicros,347);
  const dry=reviewCacheRates(db,'owner-dashboard',false,day);assert.equal(dry.creditedMicros,32);assert.equal(spend(db,1,day).micros,347);
  const result=reviewCacheRates(db,'owner-dashboard',true,day);assert.equal(result.effectiveMicros,315);assert.equal(spend(db,1,day).micros,315);
  assert.equal(db.one<{effectiveMicros:number}>('SELECT effectiveMicros FROM charge_pricing').effectiveMicros,347);
  assert.equal(db.one<{previousMicros:number}>('SELECT previousMicros FROM charge_rate_reviews').previousMicros,347);
  assert.equal(reviewCacheRates(db,'owner-dashboard',true,day).corrected,0);
});
