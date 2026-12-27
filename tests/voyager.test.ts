import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.ts';
import { executeWork } from '../src/worker.ts';
import { Store } from '../src/state/db.ts';
import { evidence, saveEvidence } from '../src/state/evidence.ts';
import { command, startWork } from '../src/state/work.ts';
import { researchTools } from '../src/tools/research.ts';
import { answer, call, provider } from './helpers/provider.ts';

test('Voyager can save procedures, choose a long sleep, pivot and finish without a new wake', async t => {
  const server = await provider((_body, index) => {
    if (index === 0) return call('save_procedure', {title:'Count',python:'print(42)',purpose:'Test a reproducible calculation'}, 'procedure');
    if (index === 1) return call('schedule_wake', {seconds: 36_000, reason:'Re-evaluate this question'}, 'wake');
    return answer('I choose to rest.');
  });
  t.after(() => server.close());
  const path=mkdtempSync(join(tmpdir(),'rei2-voyager-'));
  t.after(()=>rmSync(path,{force:true,recursive:true}));
  const config=configSchema.parse({stateDir:path,voyager:true,trialEndsAt:new Date(Date.now()+86400_000).toISOString(),
    model:{url:server.url,name:'fixture',contextTokens:8192,maxOutputTokens:512,pricing:{kind:'local'}},
    limits:{minWakeSeconds:1,maxWakeSeconds:2_592_000}});
  const store=new Store(config); t.after(()=>store.close()); store.acquireWorker();
  command(store,'local',{type:'mission',text:'Research intelligence'},'voyager-1');
  const first=startWork(store)!;
  assert.equal((await executeWork(store,first,new AbortController().signal)).state,'completed');
  assert.ok(server.requests[0]!.messages.some(m=>m.content?.includes('Voyager mode')));
  assert.ok(!server.requests[0]!.tools?.some(t=>t.function.name==='experiment'));
  const row=evidence(store,1); assert.equal(row.kind,'note'); assert.equal(row.source.procedure,true); assert.equal(row.content,'print(42)');
  const next=store.one<{id:number; due:number;created:number}>("SELECT id,due,created FROM work WHERE kind='wake'");
  assert.ok(next.due-next.created>=35_999_000);
  assert.equal(startWork(store),undefined);
  store.run('UPDATE work SET due=0 WHERE id=?',next.id);
  const second=startWork(store)!; assert.equal(second.id,next.id);
  assert.equal((await executeWork(store,second,new AbortController().signal)).state,'completed');
  assert.ok(server.requests.at(-1)!.messages.some(m=>m.content?.includes('feel free to revisit it, change direction or stop')));
  assert.equal(store.one<{n:number}>("SELECT count(*) AS n FROM work WHERE status='queued'").n,0);
  assert.equal(evidence(store,1).content,'print(42)');
});

test('saved procedure reference is mutually exclusive and invalid notes never spawn a job', async t => {
  const path=mkdtempSync(join(tmpdir(),'rei2-procedure-'));
  t.after(()=>rmSync(path,{force:true,recursive:true}));
  const config=configSchema.parse({stateDir:path,voyager:true,trialEndsAt:new Date(Date.now()+86400_000).toISOString(),
    model:{url:'http://127.0.0.1:1/v1/chat/completions',name:'fixture',contextTokens:8192,maxOutputTokens:512,pricing:{kind:'local'}},
    execution:{kind:'docker',socket:'/no-such-rei2.sock',allowEvidence:true}});
  const store=new Store(config); t.after(()=>store.close()); store.acquireWorker();
  command(store,'local',{type:'message',text:'Test a procedure'});
  const work=startWork(store)!;
  saveEvidence(store,work.id,{kind:'note',title:'Ordinary note',content:'print(42)',source:{author:'agent'}});
  const tools=researchTools({store,work,fault:()=>{}});
  const experiment=tools.find(t=>t.spec.name==='experiment')!;
  assert.deepEqual(experiment.parse({procedureId:1,evidenceId:1}),{procedureId:1,evidenceId:1});
  assert.throws(()=>experiment.parse({procedureId:1,python:'print(42)'}));
  const result=await experiment.execute(experiment.parse({procedureId:1}), {signal:new AbortController().signal} as Parameters<typeof experiment.execute>[1]);
  assert.equal(result.isError,true); assert.match(result.output,/not a saved Python procedure/);
});
