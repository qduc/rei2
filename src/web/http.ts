import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { readBytes } from '../bytes.ts';
import type { Store } from '../state/db.ts';
import { authenticate, loadKeys, RateLimits } from './auth.ts';
import { PolicyError } from '../errors.ts';
import { frame, viewer } from './viewer.ts';
import { mcp } from './mcp.ts';

const headers = {
  'cache-control': 'no-store',
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

function reject(status: number) {
  return new Response(null, { status });
}

async function translate(request: IncomingMessage, origin: string, output: ServerResponse) {
  const method = request.method ?? 'GET';
  const path = request.url ?? '/';
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return;
  const url = new URL(path, origin);
  if (url.origin !== origin) return;
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers.set(key, value);
  }
  const controller = new AbortController();
  output.once('close', () => controller.abort());
  const body = method === 'POST' ? new Uint8Array(await readBytes(request, 65_536)) : undefined;
  return new Request(url, { method, headers, body, signal: controller.signal });
}

export async function startHttp(store: Store) {
  const config = store.config.http;
  if (!config) return;
  const keys = loadKeys();
  const limits = new RateLimits();
  if (config.frameOrigin && !keys.viewer) throw new PolicyError('Set the viewer key for the canvas');
  const canvas = config.frameOrigin ? viewer(store, config.frameOrigin, keys.viewer!, limits) : undefined;
  const handler = mcp(store);
  const origin = config.origin;
  const host = new URL(origin).host;
  const frameHost = config.frameOrigin && new URL(config.frameOrigin).host;

  async function route(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' && request.method === 'GET') return Response.json({ ok: true });
    const sender = request.headers.get('origin');
    if (sender !== null && sender !== origin) return reject(403);
    if (url.pathname === '/mcp') {
      const token = /^Bearer ([\w.-]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
      const access = authenticate(token, keys);
      if (!access) {
        if (!limits.admit('unauthorized', 60)) return reject(429);
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="rei2"' } });
      }
      if (!limits.admit(access.clientId, 120)) return reject(429);
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) return reject(415);
      request.headers.delete('authorization');
      request.headers.delete('cookie');
      return handler.fetch(request, { authInfo: { ...access, token: '', resource: new URL('/mcp', origin) } });
    }
    return canvas ? canvas(request) : reject(404);
  }

  const server = createServer({ maxHeaderSize: 16_384, requestTimeout: 15_000, headersTimeout: 10_000 },
    async (request, output) => {
      try {
        if (frameHost && request.headers.host === frameHost) {
          if (request.method !== 'GET' || request.url !== '/frame') { output.writeHead(404, headers).end(); return; }
          const bootstrap = frame(origin);
          output.writeHead(200, { ...headers, ...Object.fromEntries(bootstrap.headers) }).end(await bootstrap.text());
          return;
        }
        if (request.headers.host !== host) { output.writeHead(421, headers).end(); return; }
        if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(request.method ?? '')) {
          output.writeHead(405, headers).end(); return;
        }
        if (Number(request.headers['content-length']) > 65_536) {
          output.writeHead(413, headers).end(); return;
        }
        const input = await translate(request, origin, output);
        const response = input ? await route(input) : reject(400);
        output.writeHead(response.status, { ...headers, ...Object.fromEntries(response.headers) });
        if (response.body) {
          for await (const chunk of response.body) {
            if (!output.write(chunk)) await once(output, 'drain', { signal: input?.signal });
          }
        }
        output.end();
      } catch (error) {
        if (!output.headersSent) output.writeHead(error instanceof RangeError ? 413 : 400, headers);
        output.end();
      }
    });
  server.maxConnections = 64;
  server.setTimeout(30_000, socket => socket.destroy());
  server.listen(config.port, '127.0.0.1');
  await once(server, 'listening');
  return async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await handler.close();
    await closed;
  };
}
