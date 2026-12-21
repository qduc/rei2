import { Resolver } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { readBytes } from '../bytes.ts';
import { InputError } from '../errors.ts';
import { type Context, tool } from './registry.ts';

export function allowedUrl(raw: string, hosts: readonly string[], base?: URL): URL {
  const url = URL.parse(raw, base);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password ||
      url.href.length > 2048 || isIP(url.hostname) || !hosts.includes(url.hostname)) {
    throw new InputError('Destination outside the HTTPS allowlist');
  }
  url.hash = '';
  return url;
}

export function publicAddress(address: string): boolean {
  // Azure's platform virtual IP has a public-looking address.
  if (!isIP(address) || address === '168.63.129.16') return false;
  const ip = ipaddr.parse(address);
  if (ip.kind() === 'ipv6' && !ip.match(ipaddr.parse('2000::') as ipaddr.IPv6, 3)) return false;
  return ip.range() === 'unicast';
}

async function resolve(host: string, signal: AbortSignal) {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    const addresses = answers.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    if (!addresses.length || !addresses.every(publicAddress)) throw new InputError('Network destination rejected');
    return addresses[0];
  } finally { signal.removeEventListener('abort', cancel); }
}

async function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const address = await resolve(url.hostname, signal);
  // Connect to the checked address directly. Keep the original DNS name for
  // TLS verification, SNI and the HTTP Host header. Never reuse a pooled socket.
  return new Promise((accept, reject) => {
    const req = get({
      hostname: address, servername: url.hostname, path: url.pathname + url.search,
      agent: false, signal, headers: { host: url.hostname, 'user-agent': 'Rei2/0.1', 'accept-encoding': 'identity' },
    }, response => {
      const actual = response.socket.remoteAddress;
      if (!actual || !publicAddress(actual) || ipaddr.parse(actual).toString() !== ipaddr.parse(address).toString()) {
        response.destroy();
        reject(new InputError('Connection did not match the approved address'));
      } else accept(response);
    });
    req.on('error', reject);
  });
}

export async function fetchPage(raw: string, hosts: readonly string[], signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  let url = allowedUrl(raw, hosts);
  for (let hop = 0; hop <= 3; hop++) {
    const response = await request(url, deadline);
    const { statusCode, headers } = response;
    if (headers.location && [301, 302, 303, 307, 308].includes(statusCode ?? 0)) {
      response.destroy();
      url = allowedUrl(headers.location, hosts, url);
      continue;
    }
    const mime = headers['content-type']?.split(';')[0].trim() ?? '';
    if (statusCode !== 200 || !/^(text\/[-+.\w]+|application\/(json|xml))$/i.test(mime)) {
      response.destroy();
      throw new InputError('Expected a successful text response');
    }
    const data = await readBytes(response, 256_000);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return { kind: 'fetch', source: { url: url.href, requested: raw, mime }, title: url.href, content };
  }
  throw new InputError('Redirect limit exceeded');
}

export function fetchTool(ctx: Context, hosts: readonly string[]) {
  return tool(ctx, 'fetch_url', 'Read UTF-8 text over HTTPS. Allowed hosts: ' + hosts.join(', '),
    z.strictObject({ url: z.string().min(1).max(2048) }), async ({ url }, signal) => {
      try {
        const artifact = await fetchPage(url, hosts, signal);
        return { output: artifact.content, evidence: artifact };
      } catch (error) {
        if (error instanceof InputError) throw error;
        throw new InputError('Fetch failed or exceeded size or time limits');
      }
    });
}
