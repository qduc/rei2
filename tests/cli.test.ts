import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { answer, call, provider } from './helpers/provider.ts';

type CliResult = { state: string; reason: string | null; text?: string; evidence?: Array<{ id: number; digest: string }>; calls?: Array<{ name: string; ok: boolean }> };

async function runOnce(configPath: string, instruction: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/cli.ts', 'once'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH ?? '', REI_CONFIG: configPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({ instruction }) + '\n');
  });
}

async function writeConfig(dir: string, url: string, readRoot?: string): Promise<string> {
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    stateDir: join(dir, 'state'),
    model: {
      url,
      name: 'fixture-model',
      contextTokens: 4096,
      maxOutputTokens: 128,
      pricing: { kind: 'local' },
    },
    ...(readRoot ? { readRoot } : {}),
    trialEndsAt: '2099-01-01T00:00:00.000Z',
    limits: { requestMs: 1000, turnMs: 5000 },
  }));
  return configPath;
}

function parsed(stdout: string): CliResult {
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1, `expected one JSON line, got ${JSON.stringify(stdout)}`);
  return JSON.parse(lines[0]!) as CliResult;
}

test('once exposes permitted file content only through its tool result and stores its digest', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-cli-read-'));
  const inputDir = join(dir, 'input');
  await mkdir(inputDir);
  const inputFile = join(inputDir, 'note.txt');
  const texts = ['first private text', 'second private text'];
  await writeFile(inputFile, texts[0]!);
  const p = await provider((_body, index) => {
    if (index === 0 || index === 2) return call('read_file', { path: 'note.txt' }, `read-${index}`);
    return answer(index === 1 ? 'I saw the first text.' : 'I saw the changed text.');
  });
  t.after(async () => { await p.close(); await rm(dir, { recursive: true, force: true }); });
  const configPath = await writeConfig(dir, p.url, inputDir);

  const first = parsed((await runOnce(configPath, 'Read note.txt and summarize it.')).stdout);
  assert.equal(first.state, 'completed');
  assert.equal(first.text, 'I saw the first text.');
  assert.equal(first.evidence?.length, 1);
  assert.equal(p.requests[0]?.tools?.some(tool => tool.function.name === 'read_file'), true);
  const initialMessages = JSON.stringify(p.requests[0]?.messages);
  assert.equal(initialMessages.includes(texts[0]!), false);
  assert.equal(JSON.stringify(p.requests[1]?.messages).includes(texts[0]!), true);

  await writeFile(inputFile, texts[1]!);
  const second = parsed((await runOnce(configPath, 'Read note.txt again and summarize it.')).stdout);
  assert.equal(second.state, 'completed');
  assert.equal(second.text, 'I saw the changed text.');
  assert.notEqual(second.evidence?.[0]?.digest, first.evidence?.[0]?.digest);
  assert.equal(JSON.stringify(p.requests[2]?.messages).includes(texts[1]!), false);
  assert.equal(JSON.stringify(p.requests[3]?.messages).includes(texts[1]!), true);

  const evidenceId = second.evidence?.[0]?.id;
  assert.ok(evidenceId);
  // Check persisted evidence directly in the SQLite file without changing it.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dir, 'state', 'rei2.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT content,digest FROM evidence WHERE id=?').get(evidenceId) as { content: string; digest: string } | undefined;
    assert.equal(row?.content, texts[1]);
    assert.equal(row?.digest, createHash('sha256').update(texts[1]!).digest('hex'));
  } finally {
    db.close();
  }
});

test('once preserves a UTF-8 BOM file byte-for-byte through read_file and returns its full content', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-cli-bom-'));
  const inputDir = join(dir, 'input');
  await mkdir(inputDir);
  const inputFile = join(inputDir, 'unicode.txt');
  const raw = Buffer.from('\uFEFFZażółć 日本語 — café\r\nsecond line 🐈', 'utf8');
  const content = raw.toString('utf8');
  await writeFile(inputFile, raw);
  const p = await provider((body, index) => {
    if (index === 0) return call('read_file', { path: 'unicode.txt' }, 'read-bom');
    return answer(body.messages.at(-1)?.content ?? '');
  });
  t.after(async () => { await p.close(); await rm(dir, { recursive: true, force: true }); });
  const configPath = await writeConfig(dir, p.url, inputDir);

  const output = parsed((await runOnce(configPath, 'Read unicode.txt and return its full content.')).stdout);
  assert.equal(output.state, 'completed');
  assert.ok(output.text?.includes(content));
  assert.equal(output.evidence?.length, 1);
  const receipt = output.evidence?.[0];
  assert.ok(receipt);
  const saved = JSON.parse(execFileSync(process.execPath, ['src/cli.ts', 'evidence', String(receipt.id)], {
    env: { REI_CONFIG: configPath }, encoding: 'utf8',
  }));
  assert.deepEqual(Buffer.from(saved.content, 'utf8'), raw);
  assert.equal(saved.digest, createHash('sha256').update(raw).digest('hex'));
  assert.equal(receipt.digest, saved.digest);
});

test('without readRoot the model gets no read tool and can return a refusal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-cli-denied-'));
  const p = await provider(() => answer('I cannot read files without an authorized input directory.'));
  t.after(async () => { await p.close(); await rm(dir, { recursive: true, force: true }); });
  const configPath = await writeConfig(dir, p.url);
  const result = await runOnce(configPath, 'Read the private file.');
  assert.equal(result.code, 0);
  assert.equal(parsed(result.stdout).text, 'I cannot read files without an authorized input directory.');
  assert.equal(p.requests[0]?.tools?.some(tool => tool.function.name === 'read_file') ?? false, false);
});

test('unknown and malformed tool calls do not read files', async () => {
  for (const [label, firstCall] of [
    ['unknown', call('not_a_tool', { path: 'secret.txt' }, 'unknown-call')],
    ['malformed', call('read_file', { path: 42 }, 'bad-args')],
  ] as const) {
    const dir = await mkdtemp(join(tmpdir(), `rei2-cli-${label}-`));
    const inputDir = join(dir, 'input');
    await mkdir(inputDir);
    await writeFile(join(inputDir, 'secret.txt'), 'must stay unread');
    let index = 0;
    const p = await provider(() => index++ === 0 ? firstCall : answer('No file content was available.'));
    try {
      const configPath = await writeConfig(dir, p.url, inputDir);
      const result = await runOnce(configPath, 'Inspect secret.txt.');
      assert.equal(result.code, 0, result.stderr);
      const output = parsed(result.stdout);
      assert.equal(output.text, 'No file content was available.');
      assert.equal(output.evidence?.length, 0);
      assert.equal(index, 2);
    } finally {
      await p.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('once fails when the local provider stalls past requestMs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rei2-cli-hung-'));
  const p = await provider(() => new Promise<never>(() => {}));
  t.after(async () => { await p.close(); await rm(dir, { recursive: true, force: true }); });
  const configPath = await writeConfig(dir, p.url);
  const result = await runOnce(configPath, 'Answer this request.');
  assert.equal(result.code, 1, result.stderr);
  const output = parsed(result.stdout);
  assert.equal(output.state, 'failed');
  assert.equal(output.reason, 'Model deadline exceeded');
  assert.equal(p.requests.length, 1);
});
