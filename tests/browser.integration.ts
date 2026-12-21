import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { configSchema } from '../src/config.ts';
import { Store } from '../src/state/db.ts';
import { saveEvidence } from '../src/state/evidence.ts';
import { publish, recentFeedback, requestSurface, setActive } from '../src/state/surfaces.ts';
import { command, finishWork, startWork } from '../src/state/work.ts';
import { startHttp } from '../src/web/http.ts';

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  server.close();
  await once(server, 'close');
  return address.port;
}

test('only the viewer can reach private work and only declared observations cross the sandbox', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rei2-browser-'));
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const frameOrigin = 'http://localhost:' + port;
  const store = new Store(configSchema.parse({
    stateDir, model: { name: 'test', url: origin, contextTokens: 8192, pricing: { kind: 'local' } },
    trialEndsAt: '2099-01-01T00:00:00Z', http: { port, origin, frameOrigin },
  }));
  store.acquireWorker();
  t.after(() => { store.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const marker = randomBytes(16).toString('hex');
  command(store, 'local', { type: 'mission', text: marker });
  const research = startWork(store)!;
  const source = saveEvidence(store, research.id, { title: 'Example', kind: 'file', source: {}, content: '7' });
  finishWork(store, research, 'completed', null, marker);
  requestSurface(store, source);
  const design = startWork(store)!;
  const title = 'A'.repeat(65) + ' Chart </title><script>top.pwned=1</script>';
  const version = publish(store, design, {
    title, events: ['change'],
    html: `<!doctype html><button id="act">Toggle</button><p id="result"></p>
      <script>
        const blocked = [];
        try { top.document.title='modified' } catch { blocked.push('parent') }
        try { document.cookie } catch { blocked.push('cookie') }
        try { localStorage.getItem('a') } catch { blocked.push('storage') }
        fetch('${origin}/should-not-arrive').catch(() => {
          blocked.push('network');
          document.querySelector('#result').textContent=blocked.join(',');
        });
        window.rei2.emit('change', 99);
        document.querySelector('#act').onclick = e => window.rei2.emit('change', e.isTrusted ? 7 : 98);
        document.querySelector('#act').click();
      </script>`,
  });
  finishWork(store, design, 'completed', null, 'ready');
  const key = randomBytes(32).toString('hex');
  delete process.env.CREDENTIALS_DIRECTORY;
  process.env.REI_VIEWER_KEY = key;
  const close = await startHttp(store);
  assert.ok(close);
  t.after(close);
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? '/usr/bin/chromium', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7000);
  const network: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => network.push(response.url()));
  const unauthorized = await page.request.get(origin + '/s/' + source);
  assert.equal(unauthorized?.status(), 401);
  await page.goto(origin);
  await page.getByLabel('Private access key').fill(key);
  await page.getByRole('button', { name: 'Enter' }).click();
  await page.setViewportSize({ width: 360, height: 844 });
  async function checkPhoneLayout() {
    const signOut = page.getByRole('button', { name: 'Sign out' });
    assert.equal(await signOut.evaluate(button => {
      const range = document.createRange();
      range.selectNodeContents(button);
      return range.getClientRects().length;
    }), 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await checkPhoneLayout();
  await page.getByRole('link', { name: /Chart/ }).click();
  const frame = page.frameLocator('iframe');
  await frame.getByText('parent,cookie,storage,network').waitFor();
  assert.equal(await page.title(), title + ' · Rei2');
  assert.equal(await page.evaluate(() => 'pwned' in window), false);
  const html = await page.content();
  assert.ok(!html.includes(marker) && !html.includes(key));
  assert.ok(!network.includes(origin + '/should-not-arrive'));
  assert.deepEqual(recentFeedback(store, source), []);
  const sent = page.waitForResponse(response => response.url().endsWith('/events'));
  await frame.locator('#act').click();
  assert.equal((await sent).status(), 200);
  assert.equal(recentFeedback(store, source)[0].value, 7);
  await checkPhoneLayout();

  // The site permits no sensitive data in executable pages. When a page
  // navigates its own frame, the new document does not inherit its port.
  const inner = page.frames().find(f => f.url().includes('/frame'));
  assert.ok(inner);
  const navigation = inner.waitForURL('about:blank');
  await inner.evaluate(() => { location.href = 'about:blank'; });
  await navigation;
  assert.equal(await inner.evaluate(() => 'rei2' in window), false);
  assert.equal(recentFeedback(store, source).length, 1);
  setActive(store, source, null);
  const withdrawn = await page.request.get(origin + '/s/' + source);
  assert.equal(withdrawn?.status(), 404);
  setActive(store, source, version);
  assert.equal(errors.length, 0);
  requestSurface(store, source);
  const broken = startWork(store)!;
  publish(store, broken, {
    title: 'Broken example',
    html: `<button onclick="window.rei2.emit('sent',1); throw new TypeError('sensitive marker')">Send</button>`,
    events: ['sent'],
  });
  finishWork(store, broken, 'completed', null, 'ready');
  const deliveries = ['sent', '_TypeError'].map(name => page.waitForResponse(response =>
    response.url().endsWith('/events') && response.request().postDataJSON()?.name === name));
  await page.goto(origin + '/s/' + source);
  await frame.getByRole('button', { name: 'Send' }).press('Enter');
  assert.deepEqual((await Promise.all(deliveries)).map(r => r.status()), [200, 200]);
  const observation = recentFeedback(store, source).find(item => item.name === '_TypeError')!;
  assert.equal(observation.name, '_TypeError');
  assert.equal(typeof observation.value, 'number');
  assert.equal(JSON.stringify(observation).includes('sensitive marker'), false);
  assert.ok(errors.some(message => message.includes('sensitive marker')));
  errors.length = 0;
  requestSurface(store, source);
  const collapsed = startWork(store)!;
  publish(store, collapsed, {
    title: 'Collapsed height example',
    html: '<!doctype html><div><div style="width:10px;height:50%"></div></div>',
    events: [],
  });
  finishWork(store, collapsed, 'completed', null, 'ready');
  const layout = page.waitForResponse(response => response.url().endsWith('/events'));
  await page.goto(origin + '/s/' + source);
  assert.equal((await layout).status(), 200);
  const warning = recentFeedback(store, source).at(-1)!;
  assert.equal(warning.name, '_CollapsedHeight');
  assert.equal(warning.value, 1);
  requestSurface(store, source);
  const overflow = startWork(store)!;
  publish(store, overflow, {
    title: 'Viewport overflow example',
    html: '<!doctype html><body style="margin:0"><div style="width:calc(100vw + 27px)">Wide</div>',
    events: [],
  });
  finishWork(store, overflow, 'completed', null, 'ready');
  const over = page.waitForResponse(response => response.url().endsWith('/events'));
  await page.goto(origin + '/s/' + source);
  assert.equal((await over).status(), 200);
  const width = recentFeedback(store, source).at(-1)!;
  assert.equal(width.name, '_HorizontalOverflow');
  assert.equal(width.value, 27);
  requestSurface(store, source);
  const combined = startWork(store)!;
  const combinedVersion = publish(store, combined, {
    title: 'Combined mobile diagnostics',
    html: `<!doctype html><body style="margin:0">
      <div style="height:50%"></div>
      <div style="width:calc(100vw + 31px)">Wide</div>
      <script>throw new ReferenceError('private combined marker')</script>`,
    events: [],
  });
  finishWork(store, combined, 'completed', null, 'ready');
  const diagnosticNames = ['_ReferenceError', '_CollapsedHeight', '_HorizontalOverflow'];
  for (const firstLoad of [true, false]) {
    const reports = diagnosticNames.map(name => page.waitForResponse(response =>
      response.url().endsWith('/events') && response.request().postDataJSON()?.name === name));
    if (firstLoad) await page.goto(origin + '/s/' + source);
    else await page.reload();
    for (const response of await Promise.all(reports)) {
      assert.equal(response.status(), 200);
      assert.equal(response.request().postData()!.includes('private combined marker'), false);
      assert.deepEqual(await response.json(), { accepted: firstLoad });
    }
  }
  const diagnosticFeedback = recentFeedback(store, source).filter(item =>
    item.version === combinedVersion && diagnosticNames.includes(item.name));
  assert.deepEqual(diagnosticFeedback.map(item => item.name).sort(), [...diagnosticNames].sort());
  assert.equal(typeof diagnosticFeedback.find(item => item.name === '_ReferenceError')?.value, 'number');
  assert.equal(diagnosticFeedback.find(item => item.name === '_CollapsedHeight')?.value, 1);
  assert.equal(diagnosticFeedback.find(item => item.name === '_HorizontalOverflow')?.value, 31);
  assert.equal(JSON.stringify(diagnosticFeedback).includes('private combined marker'), false);
  assert.deepEqual(errors, ['private combined marker', 'private combined marker']);
  errors.length = 0;
  await page.goto(origin);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Private access key').waitFor();
  assert.equal((await page.request.get(origin + '/s/' + source))?.status(), 401);
  assert.equal(errors.length, 0);
});
