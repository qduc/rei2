import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { reserveAttempt } from '../src/state/ledger.ts';
import { command, enqueue, finishWork, getWork, operator, recover, startWork } from '../src/state/work.ts';

function setup() {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-work-test-'));
  const config = configSchema.parse({
    stateDir,
    model: {
      url: 'http://127.0.0.1:12345/v1/chat/completions',
      name: 'fixture',
      contextTokens: 4096,
      pricing: { kind: 'local' },
    },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
  const store = new Store(config);
  store.acquireWorker();
  return {
    config,
    stateDir,
    store,
    cleanup() {
      store.close();
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

test('commands dedupe by request, reject conflicts, and scope missions to local', () => {
  const f = setup();
  try {
    const first = command(f.store, 'local', { type: 'message', text: 'hello' }, 'req-1');
    assert.deepEqual(command(f.store, 'local', { type: 'message', text: 'hello' }, 'req-1'), first);
    assert.throws(() => command(f.store, 'local', { type: 'message', text: 'different' }, 'req-1'));
    assert.throws(() => command(f.store, 'remote', { type: 'mission', text: 'remote mission' }, 'req-2'));
    const mission = command(f.store, 'local', { type: 'mission', text: 'local mission' }, 'req-3');
    assert.equal(mission.work !== undefined, true);
    assert.equal(operator(f.store).mission,
      f.store.one<{ id: number }>("SELECT id FROM missions WHERE text='local mission'").id);

    command(f.store, 'local', { type: 'pause' }, 'req-pause');
    assert.equal(operator(f.store).mode, 'paused');
    f.store.close();
    const reopened = new Store(f.config);
    try {
      assert.equal(operator(reopened).mode, 'paused');
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test('worker claims one eligible item and respects pause and trial expiry', () => {
  const f = setup();
  try {
    const one = command(f.store, 'local', { type: 'message', text: 'first' }, 'work-1').work!;
    command(f.store, 'local', { type: 'message', text: 'second' }, 'work-2');
    command(f.store, 'local', { type: 'pause' }, 'pause');
    assert.equal(startWork(f.store), undefined);
    command(f.store, 'local', { type: 'resume' }, 'resume');
    assert.equal(startWork(f.store)?.id, one);
    assert.equal(f.store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE status='running'").n, 1);

    finishWork(f.store, getWork(f.store, one)!, 'completed', null, 'done');
    // A second state directory has a valid queued item but an expired trial.
    const expired = setup();
    try {
      const expiredConfig = configSchema.parse({ ...expired.config, trialEndsAt: '2000-01-01T00:00:00.000Z' });
      command(expired.store, 'local', { type: 'message', text: 'not claimable' }, 'expired');
      expired.store.close();
      const reopened = new Store(expiredConfig);
      reopened.acquireWorker();
      try {
        assert.equal(startWork(reopened), undefined);
        assert.equal(reopened.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE status='queued'").n, 1);
      } finally {
        reopened.close();
      }
    } finally {
      expired.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test('recovery retries interrupted work, but blocks uncertain actions', () => {
  const f = setup();
  try {
    const id = command(f.store, 'local', { type: 'message', text: 'interrupted' }, 'recover-1').work!;
    const running = startWork(f.store)!;
    assert.equal(recover(f.store), 'queued');
    const retried = getWork(f.store, id)!;
    assert.equal(retried.status, 'queued');
    assert.equal(retried.attempts, 1);
    assert.equal(retried.finished, null);

    command(f.store, 'local', { type: 'message', text: 'uncertain action' }, 'recover-2');
    const next = startWork(f.store)!;
    f.store.run('INSERT INTO actions(work,name,digest,created,result) VALUES(?,?,?,?,NULL)', next.id, 'unknown', 'digest', Date.now());
    assert.equal(recover(f.store), 'blocked');
    const blocked = getWork(f.store, next.id)!;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.finished !== null, true);
    assert.equal(f.store.one<{ n: number }>("SELECT count(*) AS n FROM work WHERE status='queued' AND id=?", next.id).n, 0);
    assert.equal(running.status, 'running');
  } finally {
    f.cleanup();
  }
});

test('terminal completion recovers exact output without reexecution and rejects stale completion', () => {
  const f = setup();
  try {
    const id = command(f.store, 'local', { type: 'message', text: 'terminal' }, 'terminal-1').work!;
    const running = startWork(f.store)!;
    f.store.run('INSERT INTO events(work,attempt,type,body,created) VALUES(?,?,?,?,?)', id, running.attempts,
      'turn_ended', JSON.stringify({ result: { kind: 'completed' }, text: 'a' }), Date.now());
    assert.equal(recover(f.store), 'completed');
    const completed = getWork(f.store, id)!;
    assert.equal(completed.status, 'completed');
    assert.equal(completed.output, 'a');
    assert.equal(startWork(f.store), undefined);
    assert.throws(() => finishWork(f.store, running, 'completed', null, 'stale'));
    assert.equal(getWork(f.store, id)?.output, 'a');
  } finally {
    f.cleanup();
  }
});

test('stop and pause survive a fast resume and a restart between worker checks', () => {
  const f = setup();
  try {
    for (const action of ['pause', 'stop'] as const) {
      command(f.store, 'local', { type: 'message', text: 'before ' + action });
      const work = startWork(f.store)!;
      command(f.store, 'local', { type: action });
      if (action === 'stop') command(f.store, 'local', { type: 'pause' });
      command(f.store, 'local', { type: 'resume' });
      assert.throws(() => reserveAttempt(f.store, work.id), /paused or inactive/);
      assert.equal(recover(f.store), action === 'pause' ? 'queued' : 'cancelled');
      if (action === 'pause') {
        f.store.run('UPDATE work SET due=0 WHERE id=?', work.id);
        const resumed = startWork(f.store)!;
        assert.equal(resumed.id, work.id);
        assert.equal(resumed.interruption, null);
        finishWork(f.store, resumed, 'completed', null, 'ok');
      }
    }
    assert.equal(startWork(f.store), undefined);
    assert.equal(f.store.one<{n: number}>('SELECT count(*) AS n FROM charges').n, 0);
  } finally {
    f.cleanup();
  }
});


test('local operator can move one queued wake earlier without changing its ID or authority', () => {
  const f = setup();
  try {
    f.store.config.limits.maxWakeSeconds = 1500;
    command(f.store, 'local', {type:'mission',text:'Research'}, 'mission-reschedule');
    const parent = startWork(f.store)!;
    const originalDue = Date.now() + 3600_000;
    const wake = f.store.transaction(() => enqueue(f.store, 'wake', 'same question', originalDue, parent));
    finishWork(f.store, parent, 'completed', null, 'done');
    const due = Date.now() + 1200_000;
    const change = {type:'reschedule_wake' as const, work:wake, due};
    assert.throws(() => command(f.store,'remote',change,'bad-reschedule'), /local operator/);
    const receipt = command(f.store,'local',change,'reschedule-1');
    assert.deepEqual(command(f.store,'local',change,'reschedule-1'), receipt);
    assert.equal(receipt.work,wake);
    const after = getWork(f.store,wake)!;
    assert.equal(after.due,due); assert.equal(after.prompt,'same question'); assert.equal(after.parent,parent.id);
    assert.equal(after.status,'queued'); assert.equal(after.attempts,0);
    assert.equal(f.store.one<{n:number}>("SELECT count(*) AS n FROM work WHERE kind='wake'").n,1);
    assert.deepEqual(JSON.parse(f.store.one<{body:string}>("SELECT body FROM events WHERE work=? AND type='wake_rescheduled'",wake).body),{previousDue:originalDue,due});
    assert.throws(() => command(f.store,'local',{...change,due:originalDue},'later'), /Earlier wake/);
    assert.throws(() => command(f.store,'local',{...change,due:Date.now()+1600_000},'outside-window'), /Earlier wake/);
    assert.throws(() => command(f.store,'local',{...change,due:Date.now()},'too-soon'), /Earlier wake/);
  } finally { f.cleanup(); }
});
