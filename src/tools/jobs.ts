import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readBytes } from '../bytes.ts';
import type { Execution } from '../config.ts';
import { InputError, PolicyError } from '../errors.ts';
import { type Context, tool } from './registry.ts';

// python:3.13-alpine. The runner never pulls an image and accepts no overrides.
export const image = 'python@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e';
const timeoutSeconds = 60;
const maxBytes = 64 * 1024;
export const scriptSchema = z.string().min(1).max(16_384).refine(text => !text.includes('\0'));

const supervisor = `
import os, subprocess, sys
def value(name):
    with open('/sys/fs/cgroup/' + name) as f:
        return f.read().strip()
try:
    quota, period = value('cpu.max').split()
    ok = (
        os.getuid() == 65534 and
        os.statvfs('/').f_flag & os.ST_RDONLY and
        set(os.listdir('/sys/class/net')) <= {'lo'} and
        int(quota) <= int(period) and
        int(value('memory.max')) <= 201326592 and
        int(value('memory.swap.max')) == 0 and
        int(value('pids.max')) <= 32
    )
except (ValueError, OSError):
    ok = False
if not ok:
    sys.exit(125)
try:
    rc = subprocess.run(['/bin/sh', '-s'], env={'HOME':'/tmp','PATH':'/usr/local/bin:/usr/bin:/bin'},
                        timeout=${timeoutSeconds}).returncode
except subprocess.TimeoutExpired:
    sys.exit(124)
sys.exit(rc if 0 <= rc < 124 else 123)
`;

export function dockerArgs(socket: string, name: string) {
  return [
    '--host=unix://' + socket, 'run', '--name', name, '--rm', '--pull=never', '-i',
    '--read-only', '--network=none', '--cap-drop=ALL', '--user=65534:65534',
    '--security-opt=no-new-privileges=true', '--memory=192m', '--memory-swap=192m',
    '--pids-limit=32', '--cpus=1', '--ulimit=nofile=64:64', '--ulimit=fsize=8388608:8388608',
    '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16777216,mode=1777', '--workdir=/tmp', '--log-driver=none',
    ...['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','FTP_PROXY'].flatMap(key => [
      '--env=' + key + '=', '--env=' + key.toLowerCase() + '=',
    ]),
    '--entrypoint=python3', image, '-I', '-S', '-c', supervisor,
  ];
}

export function sshArgs(target: Extract<Execution, {kind: 'ssh'}>) {
  return [
    '-T', '-F', '/dev/null', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oIdentitiesOnly=yes',
    '-oIdentityAgent=none', '-oForwardAgent=no', '-oClearAllForwardings=yes', '-oConnectTimeout=10',
    '-oGlobalKnownHostsFile=/dev/null', '-oUserKnownHostsFile=' + target.knownHosts,
    '-i', target.identity, '-p', String(target.port), target.user + '@' + target.host, 'rei2-experiment',
  ];
}

const report = z.strictObject({
  exitCode: z.int().min(0).max(123), stdout: z.string().max(maxBytes), stderr: z.string().max(maxBytes),
});
type Report = z.infer<typeof report>;

async function processIO(file: string, args: string[], input: string, signal: AbortSignal, cap: number) {
  signal.throwIfAborted();
  const child = spawn(file, args, {
    env: { PATH: process.env.PATH, ...(file === 'docker' ? { DOCKER_CONFIG: process.env.DOCKER_CONFIG } : {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const stop = () => { child.kill('SIGKILL'); };
  signal.addEventListener('abort', stop, { once: true });
  try {
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const [code, stdout, stderr] = await Promise.all([done, readBytes(child.stdout, cap), readBytes(child.stderr, cap)]);
    signal.throwIfAborted();
    if (code === null) throw new Error('No exit status');
    return { exitCode: code, stdout: stdout.toString(), stderr: stderr.toString() };
  } catch (error) {
    stop();
    await done.catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function localJob(socket: string, script: string, signal: AbortSignal): Promise<Report> {
  const name = 'rei2-job-' + randomUUID();
  const timeout = AbortSignal.timeout((timeoutSeconds + 15) * 1000);
  let result: Report;
  try {
    result = await processIO('docker', dockerArgs(socket, name), script,
      AbortSignal.any([signal, timeout]), maxBytes);
  } catch (error) {
    // A killed CLI may have left a running container. The in-container clock
    // remains independent even if this process is killed during cleanup.
    await processIO('docker', ['--host=unix://' + socket, 'rm', '-f', name], '', AbortSignal.timeout(10_000), 4096)
      .catch(() => {});
    if (error instanceof RangeError) throw new InputError('Job exceeded its output limit');
    throw new PolicyError('Execution unavailable or interrupted');
  }
  if (result.exitCode === 124) throw new InputError('Job time limit exceeded');
  if (result.exitCode > 124) throw new PolicyError('Container unavailable or missing enforced isolation');
  return result;
}

export async function runJob(target: Execution, raw: string, signal: AbortSignal): Promise<Report> {
  const script = scriptSchema.parse(raw);
  if (target.kind === 'docker') return localJob(target.socket, script, signal);
  // The remote key must have a forced command pointing to our fixed runner.
  // Never interpolate model-controlled data into an SSH command.
  try {
    const remote = await processIO('ssh', sshArgs(target), JSON.stringify({ script }),
      AbortSignal.any([signal, AbortSignal.timeout(100_000)]), maxBytes * 12 + 1024);
    if (remote.exitCode !== 0) throw new Error('Remote job failed');
    return report.parse(JSON.parse(remote.stdout));
  } catch { throw new PolicyError('Remote job outcome uncertain'); }
}

export function experimentTool(ctx: Context, target: Execution) {
  return tool(ctx, 'experiment', 'Run a shell script with Python 3 in an empty, disposable offline sandbox. 60 s, 192 MiB. Print results to stdout.',
    z.strictObject({ script: scriptSchema }), async ({ script }, signal) => {
      const result = await runJob(target, script, signal);
      const content = JSON.stringify(result);
      return { output: content, evidence: {
        kind: 'experiment', title: 'Experiment (exit ' + result.exitCode + ')',
        content, source: { script, image, target: target.kind, timeoutSeconds },
      } };
    });
}
