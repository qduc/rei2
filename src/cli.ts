import { z } from 'zod';
import { readBytes } from './bytes.ts';
import { credential, loadConfig } from './config.ts';
import { InputError, safeMessage } from './errors.ts';
import { audit, reconcile, revision } from './state/audit.ts';
import { restore, snapshot, verify } from './state/backup.ts';
import { runJob } from './tools/jobs.ts';
import { loadKeys } from './web/auth.ts';
import { Store } from './state/db.ts';
import { repriceCache, reviewCacheRates } from './state/ledger.ts';
import { evidence, findings, listEvidence } from './state/evidence.ts';
import { disableSurface, pages, recentFeedback, requestReview, requestSurface, selectVersion, versions } from './state/surfaces.ts';
import { command, getWork, instruction, status, workRecords } from './state/work.ts';
import { startHttp } from './web/http.ts';
import { once, worker } from './worker.ts';

process.umask(0o077);

const print = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');

// Service logs are notifications. SQLite owns the receipts. A disconnected
// journal or a slow reader must not interrupt the next item or buffer forever.
function serviceLogger() {
  const out = process.stdout;
  const fallback = process.stderr;
  let primary = true;
  let secondary = true;
  out.on('error', () => { primary = false; });
  fallback.on('error', () => { secondary = false; });
  const warn = (line: string) => {
    if (secondary && fallback.writable && !fallback.writableNeedDrain) fallback.write(line);
  };
  return (value: unknown) => {
    const line = JSON.stringify(value) + '\n';
    if (!primary || !out.writable || out.writableNeedDrain) return warn(line);
    out.write(line, error => {
      if (error) {
        primary = false;
        warn(line);
      }
    });
  };
}

async function input() {
  try { return z.strictObject({ instruction }).parse(JSON.parse((await readBytes(process.stdin, 64_000)).toString())).instruction; }
  catch { throw new InputError('Expected a JSON instruction on stdin'); }
}

async function main() {
  const [action, arg] = process.argv.slice(2);
  if (!action || action === '--help') {
    print({ commands: ['once', 'serve', 'status', 'mission', 'message', 'reschedule-wake', 'pause', 'resume', 'stop', 'work', 'evidence', 'findings', 'share', 'review', 'pages', 'activate', 'withdraw', 'disable', 'snapshot', 'restore', 'doctor', 'health', 'audit', 'reconcile', 'reprice-cache', 'review-cache-rates'] });
    return;
  }
  const config = loadConfig();
  if (action === 'restore') {
    print(await restore(config, z.string().min(1).parse(arg)));
    return;
  }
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
      case 'serve': {
        store.acquireWorker();
        const log = serviceLogger();
        const close = await startHttp(store);
        try {
          log({ event: 'ready', revision, http: !!close });
          await worker(store, stop.signal, log);
        } finally { await close?.(); }
        break;
      }
      case 'mission': case 'message':
        print(command(store, 'local', { type: action, text: await input() }, arg));
        break;
      case 'reschedule-wake': {
        const data = z.strictObject({ work: z.int().positive(), due: z.int().positive() }).parse(JSON.parse((await readBytes(process.stdin, 4096)).toString()));
        print(command(store, 'local', { type: 'reschedule_wake', ...data }, arg));
        break;
      }
      case 'pause': case 'resume': case 'stop':
        print(command(store, 'local', { type: action }, arg));
        break;
      case 'pages': {
        if (!arg) { print(pages(store)); break; }
        const id = z.coerce.number().int().positive().parse(arg);
        const surface = store.get('SELECT id,active,enabled FROM surfaces WHERE id=?', id);
        if (!surface) throw new InputError('Unknown surface');
        print({ surface, versions: versions(store, id), feedback: recentFeedback(store, id) });
        break;
      }
      case 'review': {
        const id = z.coerce.number().int().positive().parse(arg);
        const version = z.coerce.number().int().positive().parse(process.argv[4]);
        let raw: unknown;
        try { raw = JSON.parse((await readBytes(process.stdin, 4096)).toString()); }
        catch { throw new InputError('Expected a JSON observation on stdin'); }
        const { observation } = z.strictObject({ observation: z.string() }).parse(raw);
        print({ work: requestReview(store, id, version, observation) });
        break;
      }
      case 'share': {
        const id = z.coerce.number().int().positive().parse(arg);
        print({ work: store.transaction(() => requestSurface(store, id)) });
        break;
      }
      case 'disable': case 'activate': case 'withdraw': {
        const id = z.coerce.number().int().positive().parse(arg);
        store.transaction(() => {
          if (action === 'disable') {
            disableSurface(store, id);
          } else {
            selectVersion(store, id, action === 'withdraw' ? null : z.coerce.number().int().positive().parse(process.argv[4]));
          }
        });
        print({ action, id });
        break;
      }
      case 'snapshot': print(await snapshot(store, z.string().min(1).parse(arg))); break;
      case 'doctor': {
        const integrity = verify(store.db);
        store.ensureCapacity();
        if (config.http) {
          const keys = loadKeys();
          if (config.http.frameOrigin && !keys.viewer) throw new InputError('Missing viewer key');
        }
        if (config.model.pricing.kind === 'metered' && !credential('model')) throw new InputError('Missing model key');
        if (config.execution) {
          const result = config.execution.allowEvidence ?
            await runJob(config.execution, 'import os\nprint(open(os.environ["REI_INPUT"]).read(), end="")',
              stop.signal, 'rei2-ok', 'python') :
            await runJob(config.execution, 'print("rei2-ok", end="")', stop.signal, undefined, 'python');
          if (result.exitCode !== 0 || result.stdout !== 'rei2-ok') throw new InputError('Failed execution probe');
        }
        print({ ...integrity, revision, execution: config.execution?.kind ?? 'disabled',
          http: !!config.http, canvas: !!config.http?.frameOrigin, inferenceTested: false });
        break;
      }
      case 'audit': print(audit(store, arg ? z.coerce.number().int().positive().parse(arg) : undefined)); break;
      case 'review-cache-rates': {
        store.acquireWorker();
        const reference=z.string().min(1).parse(arg);
        if (process.argv[4] !== undefined && process.argv[4] !== 'apply') throw new InputError('Use review-cache-rates reference [apply]');
        print(reviewCacheRates(store,reference,process.argv[4] === 'apply'));
        break;
      }
      case 'reprice-cache': {
        store.acquireWorker();
        if (arg !== undefined && arg !== 'apply') throw new InputError('Use reprice-cache or reprice-cache apply');
        print(repriceCache(store, arg === 'apply'));
        break;
      }
      case 'reconcile': {
        store.acquireWorker();
        const id = z.coerce.number().int().positive().parse(arg);
        let receipt: unknown;
        try { receipt = JSON.parse((await readBytes(process.stdin, 4096)).toString()); }
        catch { throw new InputError('Expected a verified usage receipt on stdin'); }
        print(reconcile(store, id, receipt));
        break;
      }
      case 'health': {
        const { alerts } = status(store);
        print({ ok: alerts.length === 0, alerts });
        if (alerts.length) process.exitCode = 2;
        break;
      }
      case 'status': print(status(store)); break;
      case 'work': {
        const work = getWork(store, z.coerce.number().int().positive().parse(arg));
        print(work ? { ...work, ...workRecords(store, work.id) } : null);
        break;
      }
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
