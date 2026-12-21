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
