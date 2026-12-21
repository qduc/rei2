import assert from 'node:assert/strict';
import test from 'node:test';
import { readBytes, utf8Prefix } from '../src/bytes.ts';

test('utf8Prefix keeps the longest fitting code point prefix', () => {
  assert.equal(utf8Prefix('hello', 3), 'hel');
  assert.equal(utf8Prefix('a😀b', 5), 'a😀');
  assert.equal(utf8Prefix('a😀b', 4), 'a');
  assert.equal(utf8Prefix('😀', 4), '😀');
  assert.equal(utf8Prefix('hello', 0), '');
  assert.equal(utf8Prefix('', 0), '');
});

test('byte helpers reject invalid limits', async () => {
  for (const limit of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    assert.throws(() => utf8Prefix('x', limit), RangeError);
    await assert.rejects(readBytes((async function* () {})(), limit), RangeError);
  }
});

test('readBytes handles empty streams and exact limits', async () => {
  assert.deepEqual(await readBytes((async function* () {})(), 0), Buffer.alloc(0));
  assert.deepEqual(await readBytes((async function* () {
    yield Buffer.from([1, 2]);
    yield Buffer.from([3]);
  })(), 3), Buffer.from([1, 2, 3]));
});

test('readBytes stops and closes the iterator as soon as the limit is exceeded', async () => {
  let closed = false;
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      yield Buffer.from([1, 2]);
      yield Buffer.from([3]);
      assert.fail('iterator should have been closed after overflow');
    } finally {
      closed = true;
    }
  }
  await assert.rejects(readBytes(chunks(), 2), { name: 'RangeError', message: 'Byte limit exceeded' });
  assert.equal(closed, true);
});
