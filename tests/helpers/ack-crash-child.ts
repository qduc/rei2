import { readFile } from 'node:fs/promises';
import { configSchema } from '../../src/config.ts';
import { Store } from '../../src/state/db.ts';
import { worker } from '../../src/worker.ts';

const config = configSchema.parse(JSON.parse(await readFile(process.argv[2]!, 'utf8')));
const store = new Store(config);
store.acquireWorker();
// Interrupt only this disposable process, between SQLite commit and engine acknowledgement.
const original = store.run.bind(store);
store.run = (sql, ...args) => {
  const result = original(sql, ...args);
  if (sql.toLowerCase().startsWith('insert into events') && args[2] === 'turn_ended') {
    process.kill(process.pid, 'SIGKILL');
  }
  return result;
};
await worker(store, new AbortController().signal, () => {});
