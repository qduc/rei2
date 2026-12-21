import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { configSchema } from '../src/config.ts';
import { PolicyError, StorageError } from '../src/errors.ts';
import { reserveAttempt } from '../src/state/ledger.ts';
import { Store } from '../src/state/db.ts';
import { command, operator } from '../src/state/work.ts';
import { migrations } from '../src/state/schema.ts';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'rei2-capacity-'));
  const stateDir = join(root, 'state');
  const config = configSchema.parse({
    stateDir,
    model: { url: 'http://127.0.0.1:12345/v1', name: 'fixture', contextTokens: 4096,
      maxOutputTokens: 512, pricing: { kind: 'local' } },
    limits: { storageMiB: 4 },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
  return { root, stateDir, config };
}

test('storage guard rejects new work and charges while preserving operator stop and existing data', t => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  let store = new Store(f.config);
  store.acquireWorker();
  const existing = command(store, 'local', { type: 'message', text: 'preserved command' }, 'preserve').work!;
  store.run("UPDATE work SET status='running' WHERE id=?", existing);
  let inserted = 0;
  const payload = 'x'.repeat(6000);
  for (;;) {
    try {
      store.run('INSERT INTO events(work,attempt,type,body,created) VALUES(?,?,?,?,?)',
        existing, 1, 'capacity-fill', payload, inserted);
      inserted++;
      store.ensureCapacity();
    } catch (error) {
      assert.ok(error instanceof StorageError, `unexpected error after ${inserted} rows: ${String(error)}`);
      break;
    }
  }
  assert.ok(inserted > 100, 'the disposable database should fill through small rows');
  const beforeWork = store.one<{ n: number }>('SELECT count(*) AS n FROM work').n;
  const beforeCommands = store.one<{ n: number }>('SELECT count(*) AS n FROM commands').n;
  assert.throws(() => command(store, 'local', { type: 'message', text: 'must not queue' }, 'blocked'), StorageError);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM work').n, beforeWork);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM commands').n, beforeCommands);
  assert.throws(() => reserveAttempt(store, existing), StorageError);
  assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM charges').n, 0);
  command(store, 'local', { type: 'stop' }, 'operator-stop');
  assert.equal(operator(store).mode, 'stopped');
  store.close();

  store = new Store(f.config);
  try {
    assert.equal(store.one<{ n: number }>('SELECT count(*) AS n FROM events').n, inserted);
    assert.equal(store.get<{ prompt: string }>('SELECT prompt FROM work WHERE id=?', existing)?.prompt,
      'preserved command');
    assert.equal(operator(store).mode, 'stopped');
  } finally {
    store.close();
  }
});

test('state directory must be private', t => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const store = new Store(f.config);
  store.close();
  chmodSync(f.stateDir, 0o755);
  assert.throws(() => new Store(f.config), PolicyError);
});

test('refuses databases created by a newer schema version', t => {
  const f = setup();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const store = new Store(f.config);
  store.close();
  const db = new DatabaseSync(join(f.stateDir, 'rei2.sqlite'));
  db.exec(`PRAGMA user_version=${migrations.length + 1}`);
  db.close();
  assert.throws(() => new Store(f.config), StorageError);
});
