import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';

const absolute = z.string().max(4096).refine(p => isAbsolute(p) && !p.includes('\0'), 'Expected an absolute path');
const small = (max: number) => z.int().positive().max(max);
const allowance = z.int().min(0).max(1_000_000_000_000);
const model = z.strictObject({
  url: z.url(),
  name: z.string().min(1).max(200),
  contextTokens: z.int().min(1024).max(2_000_000),
  maxOutputTokens: small(100_000).default(1024),
  maxRequestBytes: small(8_000_000).default(128_000),
  tokenField: z.enum(['max_tokens', 'max_completion_tokens']).default('max_tokens'),
  pricing: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('local') }),
    z.strictObject({
      kind: z.literal('metered'),
      inputUsdPerMillion: z.number().positive().max(10_000),
      outputUsdPerMillion: z.number().positive().max(10_000),
    }),
  ]),
}).superRefine((value, ctx) => {
  const url = URL.parse(value.url);
  if (!url) return;
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (value.pricing.kind === 'local' ? !loopback || !['http:', 'https:'].includes(url.protocol) : url.protocol !== 'https:')) {
    ctx.addIssue({ code: 'custom', message: 'Expected a loopback local endpoint or metered HTTPS endpoint, without credentials or query' });
  }
  if (value.maxOutputTokens >= value.contextTokens) {
    ctx.addIssue({ code: 'custom', message: 'Output limit must fit the context' });
  }
});

const limits = z.strictObject({
  maxModelCalls: small(64).default(8),
  maxToolCalls: small(96).default(12),
  turnMs: small(3_600_000).default(180_000),
  requestMs: small(900_000).default(90_000),
  toolBytes: z.int().min(256).max(64_000).default(16_384),
  dailyTokens: small(1_000_000_000).default(250_000),
  trialTokens: small(1_000_000_000).default(1_000_000),
  runMicros: allowance.default(0),
  dayMicros: allowance.default(0),
  trialMicros: allowance.default(0),
  storageMiB: z.int().min(4).max(32_768).default(256),
  minWakeSeconds: z.int().min(1).max(86_400).default(60),
  maxConsecutiveWakes: small(1000).default(12),
  maxAttempts: small(5).default(3),
}).prefault({});

const keyPath = absolute.refine(path => /^\/[a-zA-Z0-9_./-]+$/.test(path));
export const executionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('docker'), socket: absolute }),
  z.strictObject({
    kind: z.literal('ssh'), host: z.hostname(), user: z.string().regex(/^[a-z_][a-z0-9_-]{0,30}$/),
    port: small(65535).default(22), identity: keyPath, knownHosts: keyPath,
  }),
]);
export type Execution = z.infer<typeof executionSchema>;

const origin = z.url().refine(raw => {
  const url = URL.parse(raw);
  return url && url.origin === raw && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)));
}, 'Expected a bare HTTPS origin or HTTP loopback origin');

const http = z.strictObject({
  origin,
  port: z.int().min(1024).max(65535).default(3021),
  frameOrigin: origin.optional(),
  canvasFiles: z.array(z.string().min(1).max(512)).max(100).default([]),
}).refine(value => !value.frameOrigin || new URL(value.origin).hostname !== new URL(value.frameOrigin).hostname,
  'Frames require a separate host');

export const configSchema = z.strictObject({
  stateDir: absolute,
  http: http.optional(),
  model,
  limits,
  readRoot: absolute.optional(),
  execution: executionSchema.optional(),
  fetchHosts: z.array(z.hostname().max(253).toLowerCase()).max(50).default([]),
  trialEndsAt: z.iso.datetime().optional(),
});

export type Config = z.infer<typeof configSchema>;
export type ModelConfig = Config['model'];
export type Limits = Config['limits'];

export function loadConfig(): Config {
  const path = process.env.REI_CONFIG;
  if (!path) throw new Error('Set REI_CONFIG to the JSON configuration file');
  const result = configSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!result.success) throw new Error('Invalid configuration fields: ' +
    result.error.issues.map(issue => issue.path.join('.') || 'root').join(', '));
  return result.data;
}

export function credential(name: 'model' | 'read' | 'control' | 'viewer'): string | undefined {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (dir) {
    try { return readFileSync(join(dir, name), 'utf8').trim() || undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return undefined;
  }
  return process.env['REI_' + name.toUpperCase() + '_KEY']?.trim() || undefined;
}
