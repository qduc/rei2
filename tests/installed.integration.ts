import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import type { Config } from '../src/config.ts';
import type { status } from '../src/state/work.ts';
import { answer, call, provider } from './helpers/provider.ts';

const execFileAsync = promisify(execFile);
const enabled = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.env.REI2_TEST_INSTALL === '1';

test('installed SSH service runs the experiment and records evidence', { skip: !enabled, timeout: 90_000 }, async () => {
  const run = async (...args: string[]) => (await execFileAsync('sudo', ['-n', ...args], { maxBuffer: 1_000_000 })).stdout;
  const dir = await mkdtemp(join(tmpdir(), 'rei2-installed-'));
  const temp = join(dir, 'config.json');
  let original: string | undefined;
  let started = false;
  const fixture = await provider((_body, index) => {
    if (index === 0) return call('experiment', { script: 'python3 -c "print(7 * 6)"' }, 'ci_experiment');
    if (index === 1) return answer('The experiment returned 42.');
    throw new Error('Unexpected model call');
  });
  try {
    original = await run('cat', '/etc/rei2/config.json');
    const config = JSON.parse(original) as Config;
    assert.equal(config.execution?.kind, 'ssh');
    assert.equal(config.trialEndsAt, undefined);
    assert.equal(config.readRoot, undefined);
    assert.deepEqual(config.fetchHosts ?? [], []);
    config.model.url = fixture.url;
    config.trialEndsAt = new Date(Date.now() + 4 * 60_000).toISOString();
    await writeFile(temp, JSON.stringify(config), { mode: 0o600 });
    await run('install', '-o', 'root', '-g', 'rei2', '-m', '0640', temp, '/etc/rei2/config.json');
    await run('systemctl', 'start', 'rei2.service');
    started = true;
    await run('rei2', 'resume', 'ci-run-installed');
    const deadline = Date.now() + 75_000;
    let state: ReturnType<typeof status> | undefined;
    while (Date.now() < deadline) {
      state = JSON.parse(await run('rei2', 'status')) as ReturnType<typeof status>;
      if (state.last?.id === 1 && ['completed', 'failed', 'blocked', 'cancelled'].includes(state.last.status)) break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(state?.last?.id, 1, 'fixture work item did not reach a terminal state');
    assert.ok(state?.last);
    assert.equal(state.last.status, 'completed');
    assert.equal(state.mode, 'ready');
    assert.equal(state.pending, 0);
    assert.equal(state.spending.unsettled, 0);
    assert.equal(state.spending.calls, 2);
    assert.equal(fixture.requests.length, 2);
    const reply = fixture.requests[1].messages.find(message => message.role === 'tool');
    assert.ok(reply?.content?.includes('#1') && reply.content.includes('42'));
    const evidence = JSON.parse(await run('rei2', 'evidence', '1')) as { kind: string; source: { target: string }; content: string };
    assert.equal(evidence.kind, 'experiment');
    assert.equal(evidence.source.target, 'ssh');
    assert.deepEqual(JSON.parse(evidence.content), { exitCode: 0, stdout: '42\n', stderr: '' });
  } finally {
    if (started) await run('systemctl', 'stop', 'rei2.service').catch(() => undefined);
    if (original !== undefined) {
      await writeFile(temp, original, { mode: 0o600 });
      await run('install', '-o', 'root', '-g', 'rei2', '-m', '0640', temp, '/etc/rei2/config.json');
    }
    await fixture.close();
    await rm(dir, { recursive: true, force: true });
  }
});
