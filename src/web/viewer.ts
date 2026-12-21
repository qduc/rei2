import { randomBytes } from 'node:crypto';
import type { Store } from '../state/db.ts';
import { interact, page, pages, type Page } from '../state/surfaces.ts';
import { matches, type RateLimits } from './auth.ts';

const secret = () => randomBytes(32).toString('base64url');
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
// Even a closing script tag or HTML comment is inert in serialized page data.
const js = (data: unknown) => JSON.stringify(data).replaceAll('<', '\\u003c');

// This document is identical for every visitor. It receives no cookies,
// session tokens, model context or research capabilities.
export function frame(origin: string) {
  return new Response(`<!doctype html><meta charset="utf-8"><script>
  const host = ${js(origin)};
  addEventListener('message', function mount(event) {
    if (event.origin !== host || event.source !== parent || !event.ports[0]) return;
    removeEventListener('message', mount);
    const port = event.ports[0];
    const send = port.postMessage.bind(port);
    document.open();
    const names = new Set(event.data.names);
    // A timer or page load alone is not a visitor interaction. This is a
    // noise filter, never proof of the visitor's intent or authority.
    const now = performance.now.bind(performance);
    let until = -1;
    for (const type of ['click','input','change','keydown','pointerup']) {
      addEventListener(type, e => { if (e.isTrusted) until = now() + 1000; }, true);
    }
    const emit = (name, value) => {
      if (now() > until) return;
      until = -1;
      if (names.has(name) && (typeof value === 'boolean' ||
          (Number.isFinite(value) && Math.abs(value) <= 1e12))) send({ name, value });
      else send({name:'_InvalidEvent', value:0});
    };
    // Send a fixed class and a line number. Raw exception messages, stack
    // traces and arbitrary strings never cross this boundary.
    addEventListener('error', e => {
      const kind = ['TypeError','SyntaxError','ReferenceError'].includes(e.error?.name) ? e.error.name : 'ScriptError';
      send({ name:'_' + kind, value:e.lineno || 0 });
    }, { once:true });
    Object.defineProperty(window, 'rei2', {value: Object.freeze({emit})});
    addEventListener('pagehide', () => port.close(), {once:true});
    document.write(event.data.html);
    document.close();
    // Percent heights in an auto-sized parent can silently collapse to zero.
    // Report only a count, with bounded layout reads and no DOM contents.
    setTimeout(() => {
      let count = 0;
      const elements = document.querySelectorAll('[style]');
      for (let i = 0; i < Math.min(elements.length, 1000); i++) {
        const el = elements[i];
        const height = el.style?.height;
        if (!height?.endsWith('%') || !(parseFloat(height) > 0)) continue;
        const box = el.getBoundingClientRect();
        if (box.width > 0 && box.height === 0) count++;
      }
      const excess = document.documentElement.scrollWidth - innerWidth;
      if (count) send({ name: '_CollapsedHeight', value: count });
      if (excess > 0) send({ name: '_HorizontalOverflow', value: Math.min(excess, 100000) });
    }, 750);
  });
  parent.postMessage('ready', host);
  </script>`, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors ${origin}`,
  } });
}

const style = `
:root{font:16px/1.5 system-ui,sans-serif;color:#202724;background:#f6f6f0}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh}
main{max-width:38rem;margin:0 auto;padding:clamp(4rem,15vh,10rem) 1.5rem 3rem}
h1{font:normal clamp(2.6rem,7vw,4rem)/1.1 Georgia,serif;letter-spacing:-.045em;margin:1rem 0 2rem}
a{color:inherit;text-decoration-thickness:1px;text-underline-offset:.22em}
small,.brand{font:600 .76rem/1.5 ui-monospace,monospace;letter-spacing:.09em;text-transform:uppercase}
.brand{display:inline-flex;align-items:center;gap:.65rem;text-decoration:none}
.brand:before{content:'';width:.8rem;height:.8rem;border-radius:50%;background:#e24f25;box-shadow:inset -.3rem -.1rem 0 #fc9870}
input,button{font:inherit;border:1px solid #b8bcb6;border-radius:.4rem;padding:.7rem 1rem}
label{display:block;font-size:.9rem;margin-bottom:.5rem}
input{background:#fff;min-width:0;width:100%}
button{cursor:pointer;background:#20352d;color:#fff;border-color:#20352d}
.entry{display:flex;gap:.6rem;max-width:29rem}
header{height:3.2rem;padding:0 1.25rem;display:flex;align-items:center;justify-content:space-between;gap:1rem;border-bottom:1px solid #dbddd6}
header span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.82rem}
ul{padding:0;list-style:none}
li a{display:flex;justify-content:space-between;align-items:center;gap:1rem;overflow-wrap:anywhere;border-top:1px solid #d7dbd2;padding:1.1rem 0;text-decoration:none}
li a:hover{text-decoration:underline}
.logout{background:none;border:0;color:inherit;padding:0;font-size:.8rem;white-space:nowrap}
iframe{border:0;width:100%;height:calc(100dvh - 3.2rem);display:block;background:white}
:focus-visible{outline:3px solid #cf502c;outline-offset:3px}
`;
const brand = '<a class="brand" href="/">Rei2</a>';
const logout = '<form method="post" action="/logout"><button class="logout">Sign out</button></form>';

function shell(title: string, body: string, frameOrigin: string, script = '') {
  const nonce = secret();
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${escape(title)} · Rei2</title><style nonce="${nonce}">${style}</style>
    <body>${body}<script nonce="${nonce}">${script}</script></body></html>`, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-src ${frameOrigin}`,
  } });
}

function view(current: Page, frameOrigin: string, preview: boolean) {
  const title = escape(current.title);
  return shell(current.title, `<header>${brand}<span>${preview ? 'Preview · ' : ''}${title}</span>${logout}</header>
    <iframe title="${title}" referrerpolicy="no-referrer" sandbox="allow-scripts"></iframe>`, frameOrigin, `
    const frame = document.querySelector('iframe');
    window.addEventListener('message', function receive(event) {
      if (event.source !== frame.contentWindow || event.origin !== 'null' || event.data !== 'ready') return;
      window.removeEventListener('message', receive);
      const channel = new MessageChannel();
      let last = 0;
      const reported = new Set();
      channel.port1.onmessage = async ({ data }) => {
        if (${preview}) return;
        // A script failure can coexist with a layout problem or a click.
        if (data.name.startsWith('_')) {
          if (reported.has(data.name)) return;
          reported.add(data.name);
        } else {
          if (Date.now() - last < 250) return;
          last = Date.now();
        }
        const body = JSON.stringify({id:crypto.randomUUID(), version:${current.id}, name:data.name, value:data.value});
        const delivered = await fetch('/s/${current.surface}/events', {
          method:'POST', headers:{'content-type':'application/json'}, body
        }).then(async response => {
          const receipt = await response.json();
          return response.ok && typeof receipt.accepted === 'boolean';
        }).catch(() => false);
        if (!delivered) document.querySelector('header span').textContent = 'Feedback unavailable. Reload this page.';
      };
      frame.contentWindow.postMessage({html:${js(current.html)},names:${js(JSON.parse(current.events))}}, '*', [channel.port2]);
    });
    frame.src = ${js(frameOrigin + '/frame')};
  `);
}

export function viewer(store: Store, frameOrigin: string, key: string, limits: RateLimits) {
  const origin = store.config.http!.origin;
  const sessions = new Map<string, number>();
  const secure = origin.startsWith('https:');
  const cookie = secure ? '__Host-rei2' : 'rei2-local';
  function redirect(session: string) {
    const ttl = session ? 43_200 : 0;
    return new Response(null, { status: 303, headers: {
      location: '/', 'set-cookie': `${cookie}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ttl}${secure ? '; Secure' : ''}`,
    } });
  }
  return async function handle(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const session = request.headers.get('cookie')?.split(/;\s*/).find(s => s.startsWith(cookie + '='))?.slice(cookie.length + 1) ?? '';
    if (request.method === 'POST' && request.headers.get('origin') !== origin) return new Response(null, { status: 403 });
    if (pathname === '/login' && request.method === 'POST') {
      if (!limits.admit('login', 12)) return new Response(null, { status: 429 });
      const input = new URLSearchParams(await request.text());
      if (!matches(input.get('key'), key)) return new Response('Access denied', { status: 403 });
      const newSession = secret();
      if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
      sessions.set(newSession, Date.now() + 43_200_000);
      return redirect(newSession);
    }
    if (pathname === '/logout' && request.method === 'POST') {
      sessions.delete(session);
      return redirect('');
    }
    if ((sessions.get(session) ?? 0) <= Date.now()) {
      if (pathname !== '/' || request.method !== 'GET') return new Response(null, { status: 401 });
      return shell('Private access', `<main>${brand}<h1>Curiosity never sleeps.</h1>
        <form method="post" action="/login"><input hidden autocomplete="username" value="Rei2 viewer"><label for="key">Private access key</label>
        <div class="entry"><input id="key" name="key" type="password" autocomplete="current-password" required>
        <button>Enter</button></div></form></main>`, frameOrigin);
    }
    if (pathname === '/' && request.method === 'GET') {
      const list = pages(store).map(p => `<li><a href="/s/${p.surface}">${escape(p.title)}<span>↗</span></a></li>`).join('');
      return shell('Research', `<header>${brand}${logout}</header><main><small>Private collection</small><h1>Research</h1>
        ${list ? '<ul>' + list + '</ul>' : '<p>Rei2 has not published a page yet.</p>'}</main>`, frameOrigin);
    }
    const path = /^\/s\/(\d{1,12})(\/events)?$/.exec(pathname);
    if (path && request.method === 'POST' && path[2]) {
      if (!limits.admit('feedback', 60)) return new Response(null, { status: 429 });
      if (request.headers.get('content-type') !== 'application/json') return new Response(null, { status: 415 });
      try { return Response.json(interact(store, Number(path[1]), await request.json())); }
      catch { return new Response(null, { status: 400 }); }
    }
    if (path && !path[2] && request.method === 'GET') {
      const version = searchParams.get('version');
      const current = page(store, Number(path[1]), version === null ? undefined : Number(version));
      if (current) return view(current, frameOrigin, version !== null);
    }
    return new Response(null, { status: 404 });
  };
}
