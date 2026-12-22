import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { answer } from './helpers/provider.ts';

function runOnce(configPath: string, credentialsDir: string, caPath: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/cli.ts', 'once'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '', REI_CONFIG: configPath, CREDENTIALS_DIRECTORY: credentialsDir, NODE_EXTRA_CA_CERTS: caPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(JSON.stringify({ instruction: 'Say done.' }) + '\n');
  });
}

test('metered once reserves the full window over verified TLS, settles usage, then blocks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-metered-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  const credentials = join(dir, 'credentials');
  await mkdir(credentials);
  const token = `dummy-${crypto.randomUUID()}`;
  await writeFile(join(credentials, 'model'), token);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  const requests: Array<{ authorization?: string; body: Record<string, unknown> }> = [];
  const reservations: unknown[] = [];
  const stateDir = join(dir, 'state');
  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown> });
      const db = new DatabaseSync(join(stateDir, 'rei2.sqlite'), { readOnly: true });
      try {
        const row = db.prepare('SELECT input,output,micros,settled FROM charges ORDER BY id DESC LIMIT 1').get();
        reservations.push(row && { ...row });
      } finally { db.close(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer('done')));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    stateDir,
    model: { url: `https://127.0.0.1:${address.port}/v1/chat/completions`, name: 'fixture-model', contextTokens: 8192,
      maxOutputTokens: 512, tokenField: 'max_completion_tokens', reasoningEffort: 'none',
      pricing: { kind: 'metered', inputUsdPerMillion: 1, outputUsdPerMillion: 4 } },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    limits: { requestMs: 5000, turnMs: 10000, dailyTokens: 100000, trialTokens: 100000, runMicros: 10240, dayMicros: 10240, trialMicros: 10240 },
  }));

  const first = await runOnce(configPath, credentials, cert);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).text, 'done');
  assert.equal(requests.length, 1);
  assert.deepEqual(reservations, [{ input: 8192, output: 512, micros: 10240, settled: 0 }]);
  assert.equal(requests[0]?.authorization, `Bearer ${token}`);
  assert.equal(requests[0]?.body.max_completion_tokens, 512);
  assert.equal(requests[0]?.body.reasoning_effort, 'none');
  assert.equal('max_tokens' in (requests[0]?.body ?? {}), false);
  const db = new DatabaseSync(join(stateDir, 'rei2.sqlite'), { readOnly: true });
  try {
    const charges = db.prepare('SELECT micros,settled FROM charges ORDER BY id').all() as Array<{ micros: number; settled: number }>;
    assert.deepEqual(charges.map(row => ({ ...row })), [{ micros: 30, settled: 1 }]);
    const events = db.prepare('SELECT type,body FROM events').all() as Array<{ type: string; body: string }>;
    assert.equal(JSON.stringify(events).includes(token), false);
    const attempt = JSON.parse(events.find(event => event.type === 'attempt_started')!.body);
    assert.equal(attempt.model.reasoningEffort, 'none');
    assert.equal(attempt.model.tokenField, 'max_completion_tokens');
  } finally { db.close(); }
  const second = await runOnce(configPath, credentials, cert);
  assert.equal(second.code, 1);
  assert.equal(JSON.parse(second.stdout).state, 'blocked');
  assert.match(JSON.parse(second.stdout).reason, /Spend allowance exhausted/);
  assert.equal(requests.length, 1);
  assert.equal(first.stdout.includes(token) || first.stderr.includes(token) || second.stdout.includes(token) || second.stderr.includes(token), false);
});
