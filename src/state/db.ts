import { createHash } from 'node:crypto';
import { mkdirSync, lstatSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { Config } from '../config.ts';
import { PolicyError, StorageError } from '../errors.ts';
import { migrations } from './schema.ts';

export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export class Store {
  readonly db: DatabaseSync;
  readonly config: Config;
  private worker?: DatabaseSync;

  constructor(config: Config) {
    this.config = config;
    const dir = config.stateDir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new PolicyError('State directory must be private and owned by the service user (0700)');
    }
    this.db = new DatabaseSync(join(dir, 'rei2.sqlite'), { timeout: 5000 });
    try {
      this.db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
      const { page_size } = this.one<{ page_size: number }>('PRAGMA page_size');
      const pages = Math.floor(config.limits.storageMiB * 1024 * 1024 / page_size);
      this.db.exec(`PRAGMA max_page_count=${pages}; PRAGMA wal_autocheckpoint=128;`);
      this.transaction(() => {
        const { user_version } = this.one<{ user_version: number }>('PRAGMA user_version');
        if (user_version > migrations.length) throw new StorageError('Database is newer than this release');
        for (const [n, migration] of migrations.entries()) {
          if (n >= user_version) this.db.exec(migration + `\nPRAGMA user_version=${n + 1};`);
        }
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // The lease is a separate SQLite file. The OS drops the lock on process
  // death and a blocked event loop can never look like an expired lease.
  acquireWorker(): void {
    if (this.worker) throw new PolicyError('Worker already acquired');
    const lock = new DatabaseSync(join(this.config.stateDir, 'worker.lock'));
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { lock.close(); throw new PolicyError('Cannot acquire exclusive worker lock'); }
    this.worker = lock;
  }

  assertWorker(): void {
    if (!this.worker?.isTransaction) throw new PolicyError('A worker lock is required');
  }

  storage() {
    const space = statfsSync(this.config.stateDir);
    const { size } = this.one<{ size: number }>(
      'SELECT (page_count-freelist_count)*page_size AS size FROM pragma_page_count,pragma_freelist_count,pragma_page_size',
    );
    return { usedBytes: size, limitBytes: this.config.limits.storageMiB * 1024 * 1024,
      freeBytes: space.bavail * space.bsize };
  }

  ensureCapacity(): void {
    const { usedBytes, limitBytes, freeBytes } = this.storage();
    if (freeBytes < 16 * 1024 * 1024 || usedBytes >= limitBytes * 0.95) {
      throw new StorageError('Storage limit reached');
    }
  }

  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  one<T>(sql: string, ...args: SQLInputValue[]): T {
    const row = this.get<T>(sql, ...args);
    if (!row) throw new StorageError('Missing state record');
    return row;
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }

  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      if (result instanceof Promise) throw new TypeError('SQLite transactions must be synchronous');
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
    if (this.worker?.isOpen) this.worker.close();
  }
}
