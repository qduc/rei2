import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { command } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

class Lines {
  private readonly values: string[] = [];
  private readonly waiters: Array<{ predicate: (value: string) => boolean; resolve: (value: string) => void }> = [];

  add(value: string) {
    const index = this.waiters.findIndex((waiter) => waiter.predicate(value));
    if (index >= 0) this.waiters.splice(index, 1)[0]!.resolve(value);
    else this.values.push(value);
  }

  next(predicate: (value: string) => boolean): Promise<string> {
    const index = this.values.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.values.splice(index, 1)[0]!);
    return new Promise((resolve) => this.waiters.push({ predicate, resolve }));
  }
}

function startWorker(configPath: string) {
  const child = spawn(process.execPath, ['src/cli.ts', 'serve'], {
    cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? '', REI_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = new Lines();
  const output = createInterface({ input: child.stdout });
  output.on('line', (line) => lines.add(line));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, lines, exited, get stderr() { return stderr; } };
}

test('worker crash recovers the completed read action without executing it again', { timeout: 60_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-crash-test-'));
  const inputRoot = join(dir, 'input');
  const stateDir = join(dir, 'state');
  await mkdir(inputRoot);
  const contents = 'crash-safe evidence payload';
  await writeFile(join(inputRoot, 'source.txt'), contents);
  const firstContinuation = Promise.withResolvers<void>();
  const p = await provider((body, index) => {
    if (index === 0) return call('read_file', { path: 'source.txt' }, 'read-once');
    if (index === 1) {
      assert.ok(body.messages.some((message) => message.role === 'tool' && message.content?.includes(contents)));
      firstContinuation.resolve();
      return new Promise<never>(() => {});
    }
    if (index === 2) {
      const serialized = JSON.stringify(body.messages);
      assert.match(serialized, /Interrupted attempt, recorded tool results/);
      assert.ok(serialized.includes(contents));
      return answer('Recovered with the recorded source.');
    }
    assert.fail(`unexpected model request ${index}`);
  });

  const config = configSchema.parse({
    stateDir,
    readRoot: inputRoot,
    model: {
      url: p.url,
      name: 'fixture-model',
      contextTokens: 4096,
      maxOutputTokens: 128,
      pricing: { kind: 'local' },
    },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    limits: { maxAttempts: 3, maxModelCalls: 8, trialTokens: 100_000, dailyTokens: 100_000 },
  });
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  const queue = new Store(config);
  const receipt = command(queue, 'local', { type: 'message', text: 'Read source.txt and report its contents.' }, 'crash-case');
  queue.close();
  assert.ok(receipt.work);
  const workId = receipt.work;

  let first: ReturnType<typeof startWorker> | undefined;
  let replacement: ReturnType<typeof startWorker> | undefined;
  t.after(async () => {
    const exiting: Promise<unknown>[] = [];
    for (const run of [first, replacement]) {
      if (run && run.child.exitCode === null && run.child.signalCode === null) {
        run.child.kill('SIGKILL');
        exiting.push(run.exited);
      }
    }
    await Promise.all(exiting);
    await p.close();
    await rm(dir, { recursive: true, force: true });
  });

  first = startWorker(configPath);
  await firstContinuation.promise;
  first.child.kill('SIGKILL');
  const killed = await first.exited;
  assert.equal(killed.signal, 'SIGKILL');

  replacement = startWorker(configPath);
  const completedLine = await replacement.lines.next((line) => {
    const value = JSON.parse(line) as { event?: string; id?: number; state?: string };
    return value.event === 'work' && value.id === workId && value.state === 'completed';
  });
  assert.equal(JSON.parse(completedLine).state, 'completed');
  replacement.child.kill('SIGTERM');
  const stopped = await replacement.exited;
  assert.equal(stopped.code, 0, replacement.stderr);

  assert.equal(p.requests.length, 3);
  const start = p.requests[0].messages.find(m => m.role === 'user' && m.content?.startsWith('Current visit state'))?.content ?? '';
  const resumed = p.requests[2].messages.find(m => m.role === 'user' && m.content?.startsWith('Current visit state'))?.content ?? '';
  assert.match(start, /8 model requests including this one, 12 new actions, 100000 tokens/);
  // The first response measured 15 tokens. The interrupted dispatch still
  // reserves 4,096 input and 128 output tokens and the read is committed.
  assert.match(resumed, /6 model requests including this one, 11 new actions, 95761 tokens/);
  assert.match(resumed, /Trial ends 2099-01-01/);
  const db = new DatabaseSync(join(stateDir, 'rei2.sqlite'), { readOnly: true });
  try {
    const evidence = db.prepare('SELECT kind,title,content,digest FROM evidence WHERE work=?').all(workId) as Array<{
      kind: string; title: string; content: string; digest: string;
    }>;
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]?.kind, 'file');
    assert.equal(evidence[0]?.title, 'source.txt');
    assert.equal(evidence[0]?.content, contents);
    assert.equal(evidence[0]?.digest, createHash('sha256').update(contents).digest('hex'));

    const actions = db.prepare('SELECT name,result FROM actions WHERE work=?').all(workId) as Array<{ name: string; result: string | null }>;
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.name, 'read_file');
    assert.ok(actions[0]?.result);

    const work = db.prepare('SELECT status,attempts,output FROM work WHERE id=?').get(workId) as {
      status: string; attempts: number; output: string | null;
    } | undefined;
    assert.equal(work?.status, 'completed');
    assert.equal(work?.attempts, 2);
    assert.equal(work?.output, 'Recovered with the recorded source.');

    const charges = db.prepare('SELECT count(*) AS total, sum(settled=0) AS unsettled FROM charges WHERE work=?').get(workId) as {
      total: number; unsettled: number;
    };
    assert.equal(charges.total, 3);
    assert.equal(charges.unsettled, 1);
  } finally {
    db.close();
  }
});
