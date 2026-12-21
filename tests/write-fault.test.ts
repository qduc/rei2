import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { configSchema } from '../src/config.ts';
import { StorageError } from '../src/errors.ts';
import { Store } from '../src/state/db.ts';
import { spend } from '../src/state/ledger.ts';
import { command, getWork, recover, startWork } from '../src/state/work.ts';
import { executeWork } from '../src/worker.ts';
import { call, provider } from './helpers/provider.ts';

async function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'rei2-write-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const server = await provider(() => call('save_note', { title: 'test', text: 'one note' }));
  t.after(() => server.close());
  const config = configSchema.parse({
    stateDir: join(base, 'state'), trialEndsAt: '2099-01-01T00:00:00.000Z',
    model: { url: server.url, name: 'fixture', contextTokens: 8192, maxOutputTokens: 512, pricing: { kind: 'local' } },
    limits: { turnMs: 5000, maxModelCalls: 3 },
  });
  const store = new Store(config);
  t.after(() => store.close());
  store.acquireWorker();
  command(store, 'local', { type: 'message', text: 'Save one note.' }, 'fault');
  const work = startWork(store)!;
  return { store, work, server };
}

// Use local SQLite failures at transaction boundaries. No disk on the host is filled.
for (const [name, point, requests, uncertain] of [
  ['reservation', 'INSERT ON charges', 0, 0],
  ['settlement', 'UPDATE ON charges', 1, 1],
  ['turn journal', 'INSERT ON events', 1, 0],
  ['tool receipt', 'UPDATE ON actions', 1, 0],
] as const) {
  test('a rejected ' + name + ' write prevents further dispatch', { timeout: 10_000 }, async t => {
    const { store, work, server } = await setup(t);
    store.db.exec("CREATE TEMP TRIGGER fault BEFORE " + point + " BEGIN SELECT RAISE(ABORT,'write fault'); END;");
    await assert.rejects(executeWork(store, work, new AbortController().signal), StorageError);
    assert.equal(server.requests.length, requests);
    store.close();
    const reopened = new Store(store.config);
    t.after(() => reopened.close());
    reopened.acquireWorker();
    assert.equal(reopened.one<{integrity_check: string}>('PRAGMA integrity_check').integrity_check, 'ok');
    assert.equal(spend(reopened).calls, requests);
    assert.equal(spend(reopened).unsettled, uncertain);
    assert.equal(reopened.one<{n: number}>('SELECT count(*) n FROM evidence').n, 0);
    assert.equal(recover(reopened), name === 'tool receipt' ? 'blocked' : 'queued');
    if (name === 'tool receipt') {
      assert.match(getWork(reopened, work.id)?.reason ?? '', /uncertain/i);
      assert.ok(reopened.get('SELECT id FROM actions WHERE result IS NULL'));
    } else {
      assert.equal(reopened.get('SELECT id FROM actions'), undefined);
    }
  });
}

test('SQLITE_FULL during reservation rolls back and sends no request', async t => {
  const { store, work, server } = await setup(t);
  const pages = store.one<{page_count: number}>('PRAGMA page_count').page_count;
  store.db.exec('PRAGMA max_page_count=' + pages);
  // Force the next charge transaction across the SQLite limit without
  // exhausting the host filesystem or relying on the 95% capacity guard.
  store.db.exec(`CREATE TEMP TRIGGER full BEFORE INSERT ON charges BEGIN
    INSERT INTO events(work,attempt,type,body,created)
      VALUES(NEW.work,1,'fixture',hex(zeroblob(131072)),NEW.created);
    END;`);
  assert.throws(() => store.transaction(() =>
    store.run("INSERT INTO charges(work,created,model,input,output,micros) VALUES(?,0,'fixture',1,1,1)", work.id)),
    { errcode: 13 });
  assert.equal(store.db.isTransaction, false);
  await assert.rejects(executeWork(store, work, new AbortController().signal), StorageError);
  assert.equal(server.requests.length, 0);
  assert.equal(spend(store).calls, 0);
  assert.equal(store.get("SELECT id FROM events WHERE type='fixture'"), undefined);
  assert.equal(store.db.isTransaction, false);
  store.close();
  const reopened = new Store(store.config);
  t.after(() => reopened.close());
  reopened.acquireWorker();
  assert.equal(recover(reopened), 'queued');
  assert.equal(spend(reopened).calls, 0);
  assert.equal(reopened.one<{integrity_check: string}>('PRAGMA integrity_check').integrity_check, 'ok');
});
