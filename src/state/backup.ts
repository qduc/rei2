import { backup, DatabaseSync } from 'node:sqlite';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from '../config.ts';
import { InputError, StorageError } from '../errors.ts';
import { digest, Store } from './db.ts';
import { migrations } from './schema.ts';

export function verify(db: DatabaseSync) {
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get() !== undefined) throw new StorageError('Database integrity check failed');
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (!version || version > migrations.length) throw new StorageError('Unsupported schema version');
  let checked = 0;
  for (const row of db.prepare('SELECT content,digest FROM evidence').iterate()) {
    if (typeof row.content !== 'string' || digest(row.content) !== row.digest) {
      throw new StorageError('Evidence digest mismatch');
    }
    checked++;
  }
  return { version, evidence: checked };
}

function privateDirectory(path: string) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new InputError('Use a private directory owned by this user');
  }
}

// Stage in a private directory on the destination filesystem. Linking creates
// the final file atomically and cannot replace somebody else's backup.
export async function snapshot(store: Store, destination: string) {
  const dir = dirname(destination);
  privateDirectory(dir);
  const stage = mkdtempSync(join(dir, '.snapshot-'));
  try {
    const file = join(stage, 'copy.sqlite');
    await backup(store.db, file);
    chmodSync(file, 0o600);
    const copy = new DatabaseSync(file);
    let report;
    try {
      copy.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE');
      report = verify(copy);
    } finally { copy.close(); }
    linkSync(file, destination);
    return report;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

export async function restore(config: Config, source: string) {
  const dir = config.stateDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  privateDirectory(dir);
  if (readdirSync(dir).length) throw new InputError('Restore requires a new, empty state directory');
  const stage = mkdtempSync(join(dir, '.restore-'));
  try {
    const file = join(stage, 'rei2.sqlite');
    const original = new DatabaseSync(source, { readOnly: true });
    try {
      original.exec('PRAGMA trusted_schema=OFF');
      verify(original);
      await backup(original, file);
    } finally { original.close(); }
    chmodSync(file, 0o600);
    const restored = new Store({ ...config, stateDir: stage });
    let report;
    try {
      restored.transaction(() => {
        const now = Date.now();
        restored.run("UPDATE operator SET mode='stopped',reason='Review restored state before resuming',changed=?", now);
        // An off-host snapshot cannot prove whether queued work subsequently ran.
        restored.run(`UPDATE work SET status='blocked',reason='Restored from backup. Verify outcome before resubmitting',
          finished=? WHERE status IN ('running','queued')`, now);
      });
      report = verify(restored.db);
      restored.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
    } finally { restored.close(); }
    linkSync(file, join(dir, 'rei2.sqlite'));
    return { ...report, mode: 'stopped' };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
