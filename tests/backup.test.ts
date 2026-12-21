import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { evidence, saveEvidence } from '../src/state/evidence.ts';
import { migrations } from '../src/state/schema.ts';
import { Store } from '../src/state/db.ts';
import { reserveAttempt } from '../src/state/ledger.ts';
import { restore, snapshot, verify } from '../src/state/backup.ts';
import { command, getWork, operator, startWork } from '../src/state/work.ts';

function config(stateDir: string) {
  return configSchema.parse({
    stateDir,
    model: {
      url: 'http://127.0.0.1:12345/v1/chat/completions',
      name: 'fixture', contextTokens: 4096, pricing: { kind: 'local' },
    },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
}

test('snapshots live WAL state, refuses replacement, and restores safely into a fresh directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rei2-backup-test-'));
  const stateDir = join(root, 'live');
  const backupDir = join(root, 'backups');
  const restoredDir = join(root, 'restored');
  const corruptDir = join(root, 'corrupt-restore');
  mkdirSync(backupDir, { mode: 0o700 });
  const store = new Store(config(stateDir));
  try {
    store.acquireWorker();
    const runningId = command(store, 'local', { type: 'message', text: 'running synthetic work' }, 'backup-running').work!;
    const running = startWork(store)!;
    assert.equal(running.id, runningId);
    const queuedId = command(store, 'local', { type: 'message', text: 'queued synthetic work' }, 'backup-queued').work!;
    saveEvidence(store, runningId, {
      kind: 'test', title: 'Synthetic evidence', content: 'evidence survives snapshot', source: { fixture: true },
    });
    reserveAttempt(store, runningId);
    assert.equal(store.one<{ count: number }>('SELECT count(*) AS count FROM charges WHERE settled=0').count, 1);

    // The database is in WAL mode and has live, uncheckpointed writes.
    assert.equal(store.one<{ journal_mode: string }>('PRAGMA journal_mode').journal_mode, 'wal');
    assert.equal(readdirSync(stateDir).includes('rei2.sqlite-wal'), true);
    const destination = join(backupDir, 'snapshot.sqlite');
    const report = await snapshot(store, destination);
    assert.deepEqual(report, { version: migrations.length, evidence: 1 });
    const snapshotDb = new DatabaseSync(destination, { readOnly: true });
    try {
      assert.deepEqual(verify(snapshotDb), { version: migrations.length, evidence: 1 });
      assert.equal(snapshotDb.prepare('SELECT count(*) AS n FROM charges WHERE settled=0').get()?.n, 1);
      assert.equal(snapshotDb.prepare('SELECT count(*) AS n FROM work WHERE status=\'running\'').get()?.n, 1);
    } finally { snapshotDb.close(); }

    const protectedFile = join(backupDir, 'existing.sqlite');
    writeFileSync(protectedFile, 'keep this file');
    await assert.rejects(snapshot(store, protectedFile));
    assert.equal(readFileSync(protectedFile, 'utf8'), 'keep this file');
    assert.deepEqual(readdirSync(backupDir).filter(name => name.startsWith('.snapshot-')), []);

    const restoredConfig = config(restoredDir);
    assert.deepEqual(await restore(restoredConfig, destination), { version: migrations.length, evidence: 1, mode: 'stopped' });
    const restored = new Store(restoredConfig);
    try {
      assert.equal(operator(restored).mode, 'stopped');
      assert.equal(getWork(restored, runningId)?.status, 'blocked');
      assert.equal(getWork(restored, queuedId)?.status, 'blocked');
      assert.equal(restored.one<{ count: number }>('SELECT count(*) AS count FROM charges WHERE settled=0').count, 1);
      assert.equal(evidence(restored, 1).content, 'evidence survives snapshot');
      assert.equal(restored.one<{ count: number }>('SELECT count(*) AS count FROM commands').count, 2);
    } finally { restored.close(); }

    await assert.rejects(restore(restoredConfig, destination));
    const stillRestored = new Store(restoredConfig);
    try { assert.equal(operator(stillRestored).mode, 'stopped'); }
    finally { stillRestored.close(); }
    assert.deepEqual(readdirSync(restoredDir).filter(name => name.startsWith('.restore-')), []);

    const corruptPath = join(backupDir, 'corrupt.sqlite');
    copyFileSync(destination, corruptPath);
    const corrupt = new DatabaseSync(corruptPath);
    try { corrupt.prepare('UPDATE evidence SET content=? WHERE id=1').run('tampered without digest update'); }
    finally { corrupt.close(); }
    const corruptConfig = config(corruptDir);
    await assert.rejects(restore(corruptConfig, corruptPath));
    assert.equal(existsSync(join(corruptDir, 'rei2.sqlite')), false);
    assert.deepEqual(readdirSync(corruptDir).filter(name => name.startsWith('.restore-')), []);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
