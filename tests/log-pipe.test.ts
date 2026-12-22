import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { command } from '../src/state/work.ts';
import { answer, provider } from './helpers/provider.ts';

for (const closeStderr of [false, true]) {
  const streams = closeStderr ? 'stdout and stderr' : 'stdout';
  test(`serve keeps processing after losing ${streams}`, { timeout: 30_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'rei2-log-pipe-'));
    const allDispatched = Promise.withResolvers<void>();
    const fixture = await provider((_request, index) => {
      if (index === 1) allDispatched.resolve();
      return answer('Done.');
    });
    const config = configSchema.parse({
      stateDir: join(dir, 'state'),
      trialEndsAt: '2099-01-01T00:00:00.000Z',
      model: { url: fixture.url, name: 'fixture-model', contextTokens: 4096, maxOutputTokens: 128, pricing: { kind: 'local' } },
    });
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify(config));
    const store = new Store(config);
    const secret = 'private secret instruction 84f2';
    const child = spawn(process.execPath, ['src/cli.ts', 'serve'], {
      cwd: process.cwd(), env: { PATH: process.env.PATH ?? '', REI_CONFIG: configPath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      store.close();
      await fixture.close();
      await rm(dir, { recursive: true, force: true });
    });

    const lines = createInterface({ input: child.stdout });
    const [ready] = await once(lines, 'line', { signal: t.signal });
    assert.equal(JSON.parse(ready).event, 'ready');
    for (const stream of closeStderr ? [child.stdout, child.stderr] : [child.stdout]) {
      const closed = once(stream, 'close');
      stream.destroy();
      await closed;
    }
    const ids = [
      command(store, 'local', { type: 'message', text: `${secret} first` }, 'pipe-first').work!,
      command(store, 'local', { type: 'message', text: `${secret} second` }, 'pipe-second').work!,
    ];
    await Promise.race([allDispatched.promise, exited.then(() => assert.fail('Worker exited early: ' + stderr))]);
    // The last provider response can arrive just before the SQLite commit.
    await t.waitFor(() => {
      const work = store.all<{ id: number; attempts: number; status: string }>(
        'SELECT id,attempts,status FROM work ORDER BY id');
      assert.deepEqual(work.map(row => ({ ...row })), ids.map(id => ({ id, attempts: 1, status: 'completed' })));
      if (!closeStderr) assert.match(stderr, /"event":"work"/);
    }, { timeout: 10_000, interval: 100 });
    const charges = store.all<{ work: number; settled: number }>('SELECT work,settled FROM charges ORDER BY id');
    assert.deepEqual(charges.map(row => ({ ...row })), ids.map(work => ({ work, settled: 1 })));
    assert.equal(fixture.requests.length, 2);
    assert.doesNotMatch(stderr, new RegExp(secret));
    assert.equal(child.exitCode, null);
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  });
}
