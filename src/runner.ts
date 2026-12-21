// This forced SSH command has no access to the host's research database.
import { z } from 'zod';
import { readBytes } from './bytes.ts';
import { localJob, scriptSchema } from './tools/jobs.ts';
import { executionSchema } from './config.ts';

try {
  if (process.env.SSH_ORIGINAL_COMMAND !== 'rei2-experiment') throw new Error('Unknown command');
  const target = executionSchema.parse({ kind: 'docker', socket: process.env.REI_DOCKER_SOCKET });
  if (target.kind !== 'docker') throw new Error('Expected local worker');
  const { script } = z.strictObject({ script: scriptSchema }).parse(JSON.parse((await readBytes(process.stdin, 128_000)).toString()));
  const result = await localJob(target.socket, script, AbortSignal.timeout(80_000));
  process.stdout.write(JSON.stringify(result));
} catch {
  process.exitCode = 1;
}
