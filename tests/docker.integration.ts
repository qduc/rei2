import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

test('exact evidence arrives as a sealed file and stays out of later jobs', async () => {
  const data = '*/\n\0'.repeat(64_000);
  const result = await runJob({ ...target, allowEvidence: true }, `
set -eu
python3 - <<'PY'
import hashlib, os
path = os.environ['REI_INPUT']
with open(path, 'rb') as f:
    print(hashlib.sha256(f.read()).hexdigest())
try:
    with open(path, 'wb') as f:
        f.write(b'changed')
    raise AssertionError("input was writable")
except OSError:
    pass
PY
`, AbortSignal.timeout(25_000), data);
  const expected = createHash('sha256').update(data).digest('hex');
  assert.deepEqual(result, { exitCode: 0, stdout: expected + '\n', stderr: '' });
  const clean = await runJob(target, 'test -z "$REI_INPUT"', AbortSignal.timeout(25_000));
  assert.equal(clean.exitCode, 0);
});

test('direct Python reads evidence without shell expansion', async () => {
  const data = "item,price\nit's,$42\n";
  const result = await runJob({ ...target, allowEvidence: true }, `
import csv
import os

with open(os.environ['REI_INPUT'], newline='') as source:
    row = list(csv.reader(source))[1]
print(row[0] + '|' + row[1])
`, AbortSignal.timeout(25_000), data, 'python');
  assert.deepEqual(result, { exitCode: 0, stdout: "it's|$42\n", stderr: '' });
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
