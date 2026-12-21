import assert from 'node:assert/strict';
import test from 'node:test';
import { executionSchema } from '../src/config.ts';
import { dockerArgs, image, sshArgs } from '../src/tools/jobs.ts';

test('docker arguments enforce the isolated, resource-limited immutable runner', () => {
  const args = dockerArgs('/run/docker.sock', 'rei2-job-fixture');
  const has = (value: string) => assert.ok(args.includes(value), `expected ${value}`);
  has('--network=none');
  has('--cap-drop=ALL');
  has('--read-only');
  has('--user=65534:65534');
  has('--security-opt=no-new-privileges=true');
  has('--memory=192m');
  has('--memory-swap=192m');
  has('--pids-limit=32');
  has('--cpus=1');
  has('--pull=never');
  has(image);
  assert.match(image, /^python@sha256:[a-f0-9]{64}$/);

  assert.equal(args.some(arg => arg === '-v' || arg === '--volume' || arg.startsWith('--volume=') || arg.startsWith('--mount=')), false);
  assert.equal(args.includes('--privileged'), false);
  assert.equal(args.some(arg => arg.startsWith('--privileged=')), false);
  assert.equal(args.includes('-i'), true);
  assert.equal(args.includes('--entrypoint=python3'), true);
  const supervisor = args.at(-1) ?? '';
  assert.ok(supervisor.includes("'shell': ['/bin/sh', '-s']"));
  assert.ok(supervisor.includes("'python': [sys.executable, '-I', '-S', '-']"));
  assert.equal(args.includes('/bin/sh'), false);
  assert.equal(args.includes('model supplied script'), false);
});

test('SSH arguments pin host verification and disable agent or forwarding', () => {
  const target = executionSchema.parse({
    kind: 'ssh', host: 'runner.example', user: 'rei2_user', port: 2222,
    identity: '/keys/runner_ed25519', knownHosts: '/keys/known_hosts',
  });
  assert.equal(target.kind, 'ssh');
  if (target.kind !== 'ssh') return;
  const args = sshArgs(target);
  assert.deepEqual(args, [
    '-T', '-F', '/dev/null', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oIdentitiesOnly=yes',
    '-oIdentityAgent=none', '-oForwardAgent=no', '-oClearAllForwardings=yes', '-oConnectTimeout=10',
    '-oGlobalKnownHostsFile=/dev/null', '-oUserKnownHostsFile=/keys/known_hosts',
    '-i', '/keys/runner_ed25519', '-p', '2222', 'rei2_user@runner.example', 'rei2-experiment',
  ]);
  assert.equal(args.includes('-A'), false);
  assert.equal(args.includes('-X'), false);
  assert.equal(args.includes('-Y'), false);
  assert.equal(args.includes('ForwardAgent=yes'), false);
});

test('SSH schema defaults the port and rejects unsafe host, user, paths, and ports', () => {
  const valid = {
    kind: 'ssh', host: 'runner.example', user: 'rei2',
    identity: '/keys/id_ed25519', knownHosts: '/keys/known_hosts',
  } as const;
  const parsed = executionSchema.parse(valid);
  assert.equal(parsed.kind, 'ssh');
  if (parsed.kind === 'ssh') assert.equal(parsed.port, 22);

  for (const host of ['localhost;id', '-oProxyCommand=evil', 'bad host', 'bad%20host', 'runner.example/extra']) {
    assert.equal(executionSchema.safeParse({ ...valid, host }).success, false, `host ${host}`);
  }
  for (const user of ['root;id', 'rei2 user', 'user%20name', '-oProxyCommand=x', '']) {
    assert.equal(executionSchema.safeParse({ ...valid, user }).success, false, `user ${user}`);
  }
  for (const path of ['/keys/id key', '/keys/id%20key', '/keys/id%p', 'relative/key', '/keys/id;touch']) {
    assert.equal(executionSchema.safeParse({ ...valid, identity: path }).success, false, `identity ${path}`);
    assert.equal(executionSchema.safeParse({ ...valid, knownHosts: path }).success, false, `knownHosts ${path}`);
  }
  for (const port of [0, -1, 65_536, 22.5, '22']) {
    assert.equal(executionSchema.safeParse({ ...valid, port }).success, false, `port ${port}`);
  }
});
