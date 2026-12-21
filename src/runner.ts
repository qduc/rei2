// This forced SSH command has no access to the host's research database.
import { readBytes } from './bytes.ts';
import { jobSchema, localJob, maxJobBytes } from './tools/jobs.ts';
import { executionSchema } from './config.ts';

try {
  if (process.env.SSH_ORIGINAL_COMMAND !== 'rei2-experiment') throw new Error('Unknown command');
  const target = executionSchema.parse({ kind: 'docker', socket: process.env.REI_DOCKER_SOCKET });
  if (target.kind !== 'docker') throw new Error('Expected local worker');
  const data = await readBytes(process.stdin, maxJobBytes);
  const job = jobSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
  const result = await localJob(target.socket, job.script, AbortSignal.timeout(80_000), job.input, job.language);
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
