import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkPaths, configSchema } from '../src/config.ts';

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
