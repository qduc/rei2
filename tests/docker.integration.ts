import assert from 'node:assert/strict';
import test from 'node:test';
import { runJob } from '../src/tools/jobs.ts';

const target = { kind: 'docker', socket: process.env.REI_DOCKER_SOCKET ?? '/var/run/docker.sock' } as const;

test('run Python under kernel-enforced limits with only ephemeral storage', async () => {
  const job = await runJob(target, `
set -eu
test "$(id -u)" = 65534
test ! -e /var/run/docker.sock
test ! -e /run/secrets
test ! -w /
test "$(ls /sys/class/net)" = "lo"
test ! -e /tmp/previous
echo 14 >/tmp/previous
python3 -c "print(int(open('/tmp/previous').read()) * 3)"
`, AbortSignal.timeout(25_000));
  assert.deepEqual(job, { exitCode: 0, stdout: '42\n', stderr: '' });
  const second = await runJob(target, 'test ! -f /tmp/previous && exit 7', AbortSignal.timeout(25_000));
  assert.equal(second.exitCode, 7);
});

test('bound stdout and terminate cancelled jobs', async () => {
  await assert.rejects(runJob(target, "python3 -c 'print(0x10000 * \"x\")'", AbortSignal.timeout(25_000)),
    /output limit/);
  await assert.rejects(runJob(target, 'sleep 60', AbortSignal.timeout(1500)), /interrupted/);
});

test('memory exhaustion stays inside a disposable container', async () => {
  // Deliberately exceed the verified 192 MiB cgroup with touched pages.
  const exhausted = await runJob(target,
    'python3 -c "data = bytearray(256 * 1024 * 1024); print(len(data))"',
    AbortSignal.timeout(25_000));
  assert.notEqual(exhausted.exitCode, 0);
  assert.equal(exhausted.stdout, '');
  const next = await runJob(target, 'printf still-running', AbortSignal.timeout(25_000));
  assert.deepEqual(next, { exitCode: 0, stdout: 'still-running', stderr: '' });
});

test('the sandbox enforces its own wall clock without a client cancellation', async () => {
  await assert.rejects(runJob(target, 'sleep 90', AbortSignal.timeout(85_000)), /time limit/);
});
