import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '../src/state/db.ts';
import { fetchPage } from '../src/tools/fetch.ts';

test('retrieve a known public source through the pinned HTTPS reader', async () => {
  const url = 'https://raw.githubusercontent.com/qduc/rei2/74e3654a2e900a2b8b99bfc51040aeb75092c58d/README.md';
  const page = await fetchPage(url, ['raw.githubusercontent.com'], AbortSignal.timeout(20_000));
  assert.equal(page.source.url, url);
  assert.equal(digest(page.content), '67cb5126cffec99fdf7453dcece3a0c75533d97b47def17567363d533233737e');
});
