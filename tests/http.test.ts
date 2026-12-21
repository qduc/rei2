import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request as httpRequest, createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { startHttp } from '../src/web/http.ts';

const key = () => randomBytes(32).toString('hex');

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function rawRequest(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers }, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode ?? 0));
    });
    req.once('error', reject);
    req.end();
  });
}

function readClient(origin: string, token: string) {
  const client = new Client({ name: 'rei2-http-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', origin), {
    requestInit: { headers: { authorization: `Bearer ${token}`, connection: 'close' } },
  });
  return { client, transport };
}

function jsonText(result: { content: Array<{ type: string; text?: string }> }): unknown {
  assert.equal(result.content[0]?.type, 'text');
  return JSON.parse(result.content[0]?.text ?? '');
}

function setup(port: number) {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-http-test-'));
  const origin = `http://127.0.0.1:${port}`;
  const config = configSchema.parse({
    stateDir,
    http: { origin, port },
    model: {
      url: 'http://127.0.0.1:12345/v1/chat/completions',
      name: 'fixture',
      contextTokens: 4096,
      pricing: { kind: 'local' },
    },
    trialEndsAt: '2099-01-01T00:00:00.000Z',
  });
  return { stateDir, origin, store: new Store(config) };
}

test('HTTP authenticates, enforces request boundaries, and rotates keys across restart', async (t) => {
  const previousRead = process.env.REI_READ_KEY;
  const previousControl = process.env.REI_CONTROL_KEY;
  const previousCredentials = process.env.CREDENTIALS_DIRECTORY;
  const readKey = key();
  const controlKey = key();
  process.env.REI_READ_KEY = readKey;
  process.env.REI_CONTROL_KEY = controlKey;
  delete process.env.CREDENTIALS_DIRECTORY;

  const port = await freePort();
  const f = setup(port);
  let stop = (await startHttp(f.store))!;
  t.after(async () => {
    await stop();
    f.store.close();
    rmSync(f.stateDir, { recursive: true, force: true });
    if (previousRead === undefined) delete process.env.REI_READ_KEY;
    else process.env.REI_READ_KEY = previousRead;
    if (previousControl === undefined) delete process.env.REI_CONTROL_KEY;
    else process.env.REI_CONTROL_KEY = previousControl;
    if (previousCredentials === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = previousCredentials;
  });

  const endpoint = `${f.origin}/mcp`;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const post = (headers: Record<string, string>) => fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', ...headers }, body,
  });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: 'Bearer wrong-token' })).status, 401);
  assert.equal((await post({ authorization: `Bearer ${readKey}`, origin: 'http://wrong.example' })).status, 403);
  assert.equal(await rawRequest(port, { host: 'wrong.example', 'content-type': 'application/json' }), 421);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${readKey}`, 'content-type': 'text/plain' }, body })).status, 415);
  assert.equal(await rawRequest(port, {
    authorization: `Bearer ${readKey}`,
    'content-type': 'application/json',
    'content-length': '65537',
  }), 413);
  const health = await fetch(`${f.origin}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal((await fetch(endpoint, { headers: { authorization: `Bearer ${readKey}` } })).status, 405);

  const control = readClient(f.origin, controlKey);
  await control.client.connect(control.transport);
  try {
    const paused = jsonText(await control.client.callTool({
      name: 'control', arguments: { requestId: 'http-pause', action: 'pause' },
    })) as { mode: string };
    assert.equal(paused.mode, 'paused');
  } finally {
    await control.client.close();
  }

  await stop();
  const oldRead = readKey;
  const rotatedRead = key();
  process.env.REI_READ_KEY = rotatedRead;
  stop = (await startHttp(f.store))!;
  assert.equal((await post({ authorization: `Bearer ${oldRead}` })).status, 401);

  const reader = readClient(f.origin, rotatedRead);
  await reader.client.connect(reader.transport);
  try {
    const status = jsonText(await reader.client.callTool({ name: 'status', arguments: {} })) as { mode: string };
    assert.equal(status.mode, 'paused');
  } finally {
    await reader.client.close();
  }
});

test('HTTP refuses short and duplicate bearer keys at startup', async () => {
  const previousRead = process.env.REI_READ_KEY;
  const previousControl = process.env.REI_CONTROL_KEY;
  const previousCredentials = process.env.CREDENTIALS_DIRECTORY;
  delete process.env.CREDENTIALS_DIRECTORY;
  const port = await freePort();
  const f = setup(port);
  try {
    process.env.REI_READ_KEY = 'too-short';
    process.env.REI_CONTROL_KEY = key();
    await assert.rejects(startHttp(f.store));
    process.env.REI_READ_KEY = key();
    process.env.REI_CONTROL_KEY = process.env.REI_READ_KEY;
    await assert.rejects(startHttp(f.store));
  } finally {
    f.store.close();
    rmSync(f.stateDir, { recursive: true, force: true });
    if (previousRead === undefined) delete process.env.REI_READ_KEY;
    else process.env.REI_READ_KEY = previousRead;
    if (previousControl === undefined) delete process.env.REI_CONTROL_KEY;
    else process.env.REI_CONTROL_KEY = previousControl;
    if (previousCredentials === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = previousCredentials;
  }
});
