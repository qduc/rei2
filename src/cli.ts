import { z } from 'zod';
import { readBytes } from './bytes.ts';
import { loadConfig } from './config.ts';
import { InputError, safeMessage } from './errors.ts';
import { Store } from './state/db.ts';
import { evidence, findings, listEvidence } from './state/evidence.ts';
import { command, getWork, instruction, status } from './state/work.ts';
import { once, worker } from './worker.ts';

process.umask(0o077);

const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');

async function input() {
  try { return z.strictObject({ instruction }).parse(JSON.parse((await readBytes(process.stdin, 64_000)).toString())).instruction; }
  catch { throw new InputError('Expected a JSON instruction on stdin'); }
}

async function main() {
  const [action, arg] = process.argv.slice(2);
  if (!action || action === '--help') {
    print({ commands: ['once', 'serve', 'status', 'mission', 'message', 'pause', 'resume', 'stop', 'work', 'evidence', 'findings'] });
    return;
  }
  const config = loadConfig();
  const store = new Store(config);
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  try {
    switch (action) {
      case 'once': {
        const result = await once(store, await input(), stop.signal);
        print(result);
        if (result.state !== 'completed') process.exitCode = 1;
        break;
      }
      case 'serve':
        store.acquireWorker();
        await worker(store, stop.signal, print);
        break;
      case 'mission': case 'message':
        print(command(store, 'local', { type: action, text: await input() }, arg));
        break;
      case 'pause': case 'resume': case 'stop':
        print(command(store, 'local', { type: action }, arg));
        break;
      case 'status': print(status(store)); break;
      case 'work': print(getWork(store, z.coerce.number().int().positive().parse(arg)) ?? null); break;
      case 'evidence': print(arg ? evidence(store, z.coerce.number().int().positive().parse(arg)) : listEvidence(store)); break;
      case 'findings': print(findings(store)); break;
      default: throw new InputError('Unknown command');
    }
  } finally { store.close(); }
}

main().catch(error => {
  print({ state: 'failed', reason: error instanceof z.ZodError ? 'Invalid input' : safeMessage(error) });
  process.exitCode = 1;
});
