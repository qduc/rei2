import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runJob } from '../src/tools/jobs.ts';

const execFileAsync = promisify(execFile);

async function keyPair(dir: string, name: string) {
  const privateKey = join(dir, name);
  const publicKey = privateKey + '.pub';
  await execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', privateKey]);
  return { privateKey, publicLine: (await readFile(publicKey, 'utf8')).trim() };
}

async function freePort() {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

test('real SSH runner accepts pinned host and rejects a wrong host key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-ssh-'));
  let sshd: ReturnType<typeof spawn> | undefined;
  try {
    const port = await freePort();
    const host = await keyPair(dir, 'host_ed25519');
    const client = await keyPair(dir, 'client_ed25519');
    const wrongHost = await keyPair(dir, 'wrong_host_ed25519');
    const runner = join(process.cwd(), 'dist/runner.js');
    const socket = process.env.REI_DOCKER_SOCKET ?? '/var/run/docker.sock';
    const wrapper = join(dir, 'forced-runner');
    await writeFile(wrapper,
      `#!/bin/sh\nREI_DOCKER_SOCKET='${socket}' exec '${process.execPath}' '${runner}'\n`, { mode: 0o700 });
    await writeFile(join(dir, 'authorized_keys'),
      `restrict,command="${wrapper}" ${client.publicLine}\n`,
      { mode: 0o600 });
    await writeFile(join(dir, 'sshd_config'), [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${host.privateKey}`,
      `PidFile ${join(dir, 'sshd.pid')}`, `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
      `AllowUsers ${process.env.USER ?? 'agent'}`, 'StrictModes no', 'UsePAM no',
      'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes',
      'PermitRootLogin no', 'AllowTcpForwarding no', 'AllowAgentForwarding no',
      'X11Forwarding no', 'PermitTTY no', 'LogLevel ERROR',
    ].join('\n') + '\n');
    const knownHosts = join(dir, 'known_hosts');
    await writeFile(knownHosts, `[127.0.0.1]:${port} ${host.publicLine}\n`);
    const badKnownHosts = join(dir, 'bad_known_hosts');
    await writeFile(badKnownHosts, `[127.0.0.1]:${port} ${wrongHost.publicLine}\n`);

    sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd_config')], { stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      sshd?.once('error', reject);
      const probe = () => {
        if (sshd?.exitCode !== null && sshd?.exitCode !== undefined) return reject(new Error(`sshd exited: ${sshd.exitCode}`));
        const socketProbe = net.connect(port, '127.0.0.1');
        socketProbe.once('connect', () => { socketProbe.destroy(); resolve(); });
        socketProbe.once('error', () => {
          socketProbe.destroy();
          if (Date.now() - start > 8000) reject(new Error('sshd did not start'));
          else setTimeout(probe, 50);
        });
      };
      probe();
    });

    const target = (knownHostsPath: string) => ({
      kind: 'ssh' as const, host: '127.0.0.1', user: process.env.USER ?? 'agent', port,
      identity: client.privateKey, knownHosts: knownHostsPath,
    });
    const result = await runJob(target(knownHosts), 'python3 -c "print(42)"', AbortSignal.timeout(30_000));
    assert.deepEqual(result, { exitCode: 0, stdout: '42\n', stderr: '' });
    const withInput = await runJob({ ...target(knownHosts), allowEvidence: true },
      'cat "$REI_INPUT"', AbortSignal.timeout(30_000), 'line one\n# untrusted shell text $(exit 42)\nłódź');
    assert.deepEqual(withInput, { exitCode: 0, stdout: 'line one\n# untrusted shell text $(exit 42)\nłódź', stderr: '' });
    const python = await runJob({ ...target(knownHosts), allowEvidence: true }, `
import csv
import os

with open(os.environ['REI_INPUT'], newline='') as source:
    row = list(csv.reader(source))[1]
print(row[0] + '|' + row[1])
`, AbortSignal.timeout(30_000), "item,price\nit's,$42\n", 'python');
    assert.deepEqual(python, { exitCode: 0, stdout: "it's|$42\n", stderr: '' });
    await assert.rejects(runJob(target(badKnownHosts), 'python3 -c "print(42)"', AbortSignal.timeout(15_000)),
      /Remote job outcome uncertain/);
  } finally {
    if (sshd?.pid && sshd.exitCode === null && sshd.signalCode === null) {
      sshd.kill('SIGTERM');
      await new Promise<void>(resolve => sshd?.once('exit', () => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  }
});
