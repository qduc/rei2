import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkPaths, configSchema } from '../src/config.ts';
import { cost } from '../src/state/ledger.ts';

test('the Terra profile selects Responses without granting a trial or funds', () => {
  const base = JSON.parse(readFileSync(new URL('../deploy/config.example.json', import.meta.url), 'utf8'));
  const model = JSON.parse(readFileSync(new URL('../deploy/terra.model.json', import.meta.url), 'utf8'));
  const cfg = configSchema.parse({ ...base, model });
  assert.equal(cfg.model.name, 'gpt-6.1-terra');
  assert.equal(cfg.model.api, 'responses');
  assert.equal(cfg.model.url, 'https://api.openai.com/v1/responses');
  assert.equal(cfg.model.reasoningEffort, 'medium');
  assert.equal(cost(cfg.model, cfg.model.contextTokens, cfg.model.maxOutputTokens), 102400);
  assert.equal(cfg.trialEndsAt, undefined);
  assert.equal(cfg.limits.runMicros + cfg.limits.dayMicros + cfg.limits.trialMicros, 0);
});

test('reasoning effort defaults to omission and rejects arbitrary values', () => {
  const base = {
    stateDir: '/tmp/example',
    model: { name: 'fixture', contextTokens: 8192, pricing: { kind: 'local' }, url: 'http://localhost:1234/' },
  };
  const parsed = configSchema.parse(base);
  assert.equal(Object.hasOwn(parsed.model, 'reasoningEffort'), false);
  assert.throws(() => configSchema.parse({
    ...base, model: { ...base.model, reasoningEffort: 'bogus' },
  }));
});

test('file grants cannot include state, credentials, the config or runner identity', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rei2-config-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const readRoot = join(dir, 'input');
  const file = join(dir, 'config.json');
  const credentials = join(dir, 'keys');
  mkdirSync(readRoot);
  symlinkSync(readRoot, join(dir, 'alias'));
  const config = configSchema.parse({
    readRoot, stateDir: join(dir, 'state'),
    model: { name: 'local', contextTokens: 4096, pricing: { kind: 'local' }, url: 'http://localhost:1234/' },
  });
  checkPaths(config, file, credentials);
  for (const stateDir of [readRoot, join(readRoot, 'future'), dir, join(dir, 'alias', 'future')]) {
    assert.throws(() => checkPaths({ ...config, stateDir }, file), /overlaps/);
  }
  assert.throws(() => checkPaths({ ...config, readRoot: join(dir, 'alias') }, file), /symlink/);
  assert.throws(() => checkPaths(config, join(readRoot, 'config')), /overlaps/);
  assert.throws(() => checkPaths(config, file, join(readRoot, 'keys')), /overlaps/);
  assert.throws(() => checkPaths({ ...config, execution: {
    kind: 'ssh', host: 'runner.test', user: 'runner', port: 22,
    identity: join(readRoot, 'identity'), knownHosts: join(dir, 'known_hosts'),
  } }, file), /overlaps/);
});
