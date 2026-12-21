import assert from 'node:assert/strict';
import test from 'node:test';
import { hasEventHook } from '../src/tools/hooks.ts';

test('finds rei2 event calls in executable inline JavaScript and event attributes', () => {
  assert.equal(hasEventHook('<script>const endpoint = "https://example.test/a//b"; window /* gap */ . rei2 /* gap */ . emit("x");</script>'), true);
  assert.equal(hasEventHook('<script type="module">rei2.emit("x")</script>'), true);
  assert.equal(hasEventHook('<button onclick="window.rei2.emit(&quot;x&quot;)">go</button>'), true);
  assert.equal(hasEventHook('<div onload="rei2.emit(&#39;x&#39;)"></div>'), true);
});

test('ignores rei2 emit text outside executable JavaScript', () => {
  assert.equal(hasEventHook('<script>// chart(); rei2.emit("x")</script>'), false);
  assert.equal(hasEventHook('<script>draw(); // chart tail: rei2.emit("x")</script>'), false);
  assert.equal(hasEventHook('<script>/* rei2.emit("x") */</script>'), false);
  assert.equal(hasEventHook('<script>const note = "rei2.emit(\\"x\\")";</script>'), false);
  assert.equal(hasEventHook('<p>rei2.emit("x")</p>'), false);
  assert.equal(hasEventHook('<!-- <script>rei2.emit("x")</script> -->'), false);
  assert.equal(hasEventHook('<script type="application/json">{"hook":"rei2.emit(\\"x\\")"}</script>'), false);
  assert.equal(hasEventHook('<script>chart.emit("x")</script>'), false);
  assert.equal(hasEventHook('<script>const x = ; rei2.emit("x", 2)</script>'), false);
  assert.equal(hasEventHook('<script src="x.js">rei2.emit("x", 2)</script>'), false);
  assert.equal(hasEventHook('<script>const example = /rei2.emit\\(/;</script>'), false);
});

test('scans source without evaluating it', () => {
  const key = '__rei2HookScannerExecuted__';
  delete (globalThis as Record<string, unknown>)[key];
  assert.equal(hasEventHook(`<script>globalThis["${key}"] = true; rei2.emit("x")</script>`), true);
  assert.equal((globalThis as Record<string, unknown>)[key], undefined);
});
