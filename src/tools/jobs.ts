import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readBytes } from '../bytes.ts';
import type { Execution } from '../config.ts';
import { InputError, PolicyError } from '../errors.ts';
import { evidence } from '../state/evidence.ts';
import { type Context, tool } from './registry.ts';

// python:3.13-alpine. The runner never pulls an image and accepts no overrides.
export const image = 'python@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e';
const timeoutSeconds = 60;
const maxBytes = 64 * 1024;
export const scriptSchema = z.string().min(1).max(16_384).refine(text => !text.includes('\0') && text.isWellFormed());
const observation = z.string().max(256_000).refine(text => text.isWellFormed() && Buffer.byteLength(text) <= 256_000);
const language = z.enum(['python', 'shell']);
type Language = z.infer<typeof language>;
export const jobSchema = z.strictObject({ script: scriptSchema, input: observation.optional(), language: language.optional() });
// Includes the worst-case six JSON bytes per escaped control character.
export const maxJobBytes = 1_700_000;

const supervisor = `
import fcntl, json, os, subprocess, sys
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
# Input bytes arrive through stdin. No host paths, mounts or model-selected
# names are involved. The kernel seals the memory file before the interpreter starts.
try:
    job = json.load(sys.stdin.buffer)
    env = {'HOME':'/tmp','PATH':'/usr/local/bin:/usr/bin:/bin'}
    fds = ()
    if 'input' in job:
        data = job['input'].encode('utf-8')
        fd = os.memfd_create('rei2-input', os.MFD_ALLOW_SEALING)
        if len(data) > 256000 or os.write(fd, data) != len(data):
            sys.exit(125)
        seals = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
        os.lseek(fd, 0, os.SEEK_SET)
        fds = (fd,)
        env['REI_INPUT'] = '/proc/self/fd/' + str(fd)
    # The interpreter and its flags are fixed. Source is data on stdin.
    command = {'shell': ['/bin/sh', '-s'], 'python': [sys.executable, '-I', '-S', '-']}
    rc = subprocess.run(command[job.get('language', 'shell')], input=job['script'].encode('utf-8'),
                        pass_fds=fds, env=env, timeout=${timeoutSeconds}).returncode
except (AttributeError, KeyError, ValueError, OSError):
    sys.exit(125)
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

export async function localJob(socket: string, script: string, signal: AbortSignal, input?: string, language?: Language): Promise<Report> {
  const job = jobSchema.parse({ script, input, language });
  const name = 'rei2-job-' + randomUUID();
  const timeout = AbortSignal.timeout((timeoutSeconds + 15) * 1000);
  let result: Report;
  try {
    result = await processIO('docker', dockerArgs(socket, name), JSON.stringify(job),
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

export async function runJob(target: Execution, raw: string, signal: AbortSignal, input?: string, language?: Language): Promise<Report> {
  if (input !== undefined && !target.allowEvidence) throw new PolicyError('Experiment evidence input is disabled');
  const job = jobSchema.parse({ script: raw, input, language });
  if (target.kind === 'docker') return localJob(target.socket, job.script, signal, job.input, job.language);
  // The remote key must have a forced command pointing to our fixed runner.
  // Never interpolate model-controlled data into an SSH command.
  try {
    const remote = await processIO('ssh', sshArgs(target), JSON.stringify(job),
      AbortSignal.any([signal, AbortSignal.timeout(100_000)]), maxBytes * 12 + 1024);
    if (remote.exitCode !== 0) throw new Error('Remote job failed');
    return report.parse(JSON.parse(remote.stdout));
  } catch { throw new PolicyError('Remote job outcome uncertain'); }
}

export function experimentTool(ctx: Context, target: Execution) {
  const description = 'Run one offline experiment (60 s, 192 MiB). For Python use the python field with raw source. ' +
    'Python 3 standard library only, including csv and statistics. No pandas, NumPy, network or package installs. ' +
    'For a POSIX shell use script instead. Supply exactly one code source. Print measurements and check the exit code.';
  const code = z.strictObject({
    python: scriptSchema.describe('Raw Python code, without shell commands or code fences.').optional(),
    script: scriptSchema.describe('POSIX shell script. Omit when using python.').optional(),
  });
  const baseSchema = ctx.store.config.voyager ? code.extend({
    procedureId: z.int().positive().optional().describe('Run the exact saved Python procedure evidence ID instead of providing raw code.'),
  }) : code;
  const argsSchema = target.allowEvidence ? baseSchema.extend({
    evidenceId: z.int().positive().optional().describe('Attach a saved observation by ID. Read its exact bytes via REI_INPUT instead of copying data into code.'),
  }) : baseSchema;
  const schema = argsSchema.refine(args => [args.python, args.script, 'procedureId' in args ? args.procedureId : undefined]
    .filter(value => value !== undefined).length === 1);
  return tool(ctx, 'experiment', description + (target.allowEvidence ?
    ' With evidenceId, the only input is the read-only snapshot (up to 256000 bytes). ' +
    'Use import os and open(os.environ["REI_INPUT"]) in Python. The original filename is unavailable.' : '') +
    (ctx.store.config.voyager ? ' Alternatively, use procedureId to run an exact saved Python procedure. Supply exactly one of python, script, or procedureId.' : ''),
    schema, async (args, signal) => {
      const procedure = 'procedureId' in args && typeof args.procedureId === 'number' ? evidence(ctx.store, args.procedureId) : undefined;
      if (procedure && (procedure.kind !== 'note' || procedure.source.author !== 'agent' ||
          procedure.source.procedure !== true || procedure.source.language !== 'python' || !scriptSchema.safeParse(procedure.content).success))
        throw new InputError('Evidence is not a saved Python procedure');
      const script = procedure?.content ?? args.python ?? args.script!;
      const language = procedure || args.python !== undefined ? 'python' : 'shell';
      const item = 'evidenceId' in args && typeof args.evidenceId === 'number' ? evidence(ctx.store, args.evidenceId) : undefined;
      if (item && !observation.safeParse(item.content).success) throw new InputError('Experiment input exceeds 256000 bytes');
      const result = await runJob(target, script, signal, item?.content, language);
      const content = JSON.stringify(result);
      const attachment = item ? 'Attached evidence #' + item.id + '.' : 'No evidence snapshot attached.';
      const lines = [attachment];
      if (result.exitCode !== 0) {
        lines.push('Experiment failed. Check stderr before drawing conclusions.');
        if (target.allowEvidence) {
          const read = language === 'python' ? 'import os and open(os.environ["REI_INPUT"])' : 'read "$REI_INPUT"';
          if (!item) lines.push('Host files are unavailable. To use saved data, pass evidenceId and ' + read + '.');
          else if (/FileNotFoundError|NotADirectoryError|No such file|Not a directory/i.test(result.stderr)) {
            lines.push('REI_INPUT is the complete path to one file. Use ' + read + ' without appending a filename.');
          }
        }
      }
      const output = [...lines, content].join('\n');
      return { output, evidence: {
        kind: 'experiment', title: 'Experiment (exit ' + result.exitCode + ')',
        content, source: { language, script, image, target: target.kind, timeoutSeconds,
          ...(procedure && { procedure: { id: procedure.id, digest: procedure.digest } }),
          ...(item && { input: { id: item.id, digest: item.digest } }) },
      } };
    });
}
