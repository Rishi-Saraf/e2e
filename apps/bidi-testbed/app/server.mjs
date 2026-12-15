/**
 * Zero-dependency HTTP server for `@e2e-dev/bidi-testbed`.
 * Starts the primary app on `PORT` (default 4281) and a cross-origin helper
 * server on `CROSS_PORT` (default 4282) for cross-origin iframe tests.
 */

import { createServer } from 'node:http';
import { layout } from './layout.mjs';
import { renderCrossOriginFrame, renderInnerFrame, renderNestedFrame } from './pages/frames.mjs';
import { pages } from './pages/index.mjs';
import { renderPasswordFrame } from './pages/visual.mjs';
import { renderDndFrame, renderShadowInIframe } from './pages/components.mjs';
import { renderDialogFrame, renderOnloadDialogPage, renderPopupDialogPage } from './pages/spa-and-session.mjs';

const PORT = Number(process.env.PORT ?? 4281);
const CROSS_PORT = Number(process.env.CROSS_PORT ?? 4282);
const CROSS_ORIGIN = `http://127.0.0.1:${CROSS_PORT}`;

const USERS = new Map([
  ['ada', 'ada-password-9421'],
  ['grace', 'grace-password-3817'],
]);

function parseCookies(request) {
  const header = request.headers.cookie ?? '';
  const entries = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    entries.push([trimmed.slice(0, eq), trimmed.slice(eq + 1)]);
  }
  return Object.fromEntries(entries);
}

async function readBody(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body;
}

function parseRequestUrl(request, origin) {
  try {
    return new URL(request.url ?? '/', origin);
  } catch {
    return undefined;
  }
}

const mainServer = createServer(async (request, response) => {
  const url = parseRequestUrl(request, `http://127.0.0.1:${PORT}`);
  const send = (status, headers, body) => {
    response.writeHead(status, headers);
    response.end(body);
  };
  if (url === undefined) {
    send(400, { 'content-type': 'text/plain; charset=utf-8' }, 'Bad Request');
    return;
  }
  const cookies = parseCookies(request);
  if (url.pathname === '/favicon.ico') {
    send(204, {}, '');
    return;
  }
  const html = (body, status = 200) => send(status, { 'content-type': 'text/html; charset=utf-8' }, body);

  if (url.pathname === '/api/health') {
    send(200, { 'content-type': 'application/json' }, JSON.stringify({ ok: true, port: PORT, crossOrigin: CROSS_ORIGIN }));
    return;
  }

  if (url.pathname === '/api/cookies') {
    send(200, { 'content-type': 'application/json' }, JSON.stringify(cookies));
    return;
  }

  if (url.pathname === '/api/error-500') {
    send(500, { 'content-type': 'application/json' }, JSON.stringify({ error: 'simulated server failure' }));
    return;
  }

  if (url.pathname === '/redirect') {
    send(302, { location: '/navigation?step=redirected&from=server' }, '');
    return;
  }

  if (url.pathname === '/slow') {
    html(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Slow Page · BiDi Testbed</title>
  <script>
    window.__slowLoadDone = false;
    window.addEventListener('load', () => {
      window.__slowLoadDone = true;
      const out = document.getElementById('load-state');
      if (out) out.textContent = 'loaded';
    });
  </script>
</head>
<body>
  <h1>Slow Page</h1>
  <p id="slow-head">DOM ready early</p>
  <output id="load-state" role="status" aria-label="Load state">loading</output>
  <img id="slow-asset" src="/slow-asset.svg" alt="Slow subresource" width="10" height="10" />
</body>
</html>`);
    return;
  }

  if (url.pathname === '/slow-asset.svg') {
    const SLOW_ASSET_DELAY_MS = 400;
    setTimeout(() => {
      if (!response.writableEnded) {
        send(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' }, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#2563eb"/></svg>');
      }
    }, SLOW_ASSET_DELAY_MS);
    return;
  }

  if (url.pathname === '/frames/inner') {
    html(renderInnerFrame());
    return;
  }
  if (url.pathname === '/frames/nested') {
    html(renderNestedFrame());
    return;
  }
  if (url.pathname === '/visual/password-frame') {
    html(renderPasswordFrame());
    return;
  }
  if (url.pathname === '/frames/dnd') {
    html(renderDndFrame('Same-origin'));
    return;
  }
  if (url.pathname === '/frames/shadow-inner') {
    html(renderShadowInIframe());
    return;
  }
  if (url.pathname === '/frames/dialog') {
    html(renderDialogFrame('Same-origin'));
    return;
  }
  if (url.pathname === '/dialogs/onload') {
    html(renderOnloadDialogPage());
    return;
  }
  if (url.pathname === '/tabs/popup-dialog') {
    html(renderPopupDialogPage());
    return;
  }

  if (url.pathname === '/login' && request.method === 'POST') {
    let body;
    try {
      body = await readBody(request);
    } catch {
      if (!response.writableEnded) response.destroy();
      return;
    }
    const params = new URLSearchParams(body);
    const username = params.get('username') ?? '';
    const password = params.get('password') ?? '';
    if (USERS.get(username) === password) {
      send(
        303,
        {
          'set-cookie': `bidi_session=${username}; Path=/; HttpOnly; SameSite=Lax`,
          location: '/dashboard',
        },
        '',
      );
      return;
    }
    const page = pages['/login']({ failed: true });
    html(layout({ ...page, activePath: '/login' }), 401);
    return;
  }

  if (url.pathname === '/logout') {
    send(303, { 'set-cookie': 'bidi_session=; Path=/; Max-Age=0', location: '/login' }, '');
    return;
  }

  if (url.pathname === '/dashboard') {
    const user = cookies.bidi_session;
    if (!user || !USERS.has(user)) {
      send(303, { location: '/login' }, '');
      return;
    }
    const page = pages['/dashboard']({ user });
    html(layout({ ...page, activePath: '/login' }));
    return;
  }

  // Handle SPA pushState subroutes under /navigation/*
  const routePath = url.pathname.startsWith('/navigation/')
    ? '/navigation'
    : url.pathname.startsWith('/spa-and-session/')
      ? '/spa-and-session'
      : url.pathname;
  const renderer = pages[routePath];
  if (renderer) {
    const page = renderer({ url, cookies, crossOrigin: CROSS_ORIGIN });
    html(layout({ ...page, activePath: routePath === '/tabs/popup' ? '/tabs' : routePath }));
    return;
  }

  html(layout({ title: 'Not Found · BiDi Testbed', body: '<h1>404 Not Found</h1><p>Unknown route.</p>' }), 404);
});

const crossServer = createServer((request, response) => {
  const url = parseRequestUrl(request, CROSS_ORIGIN);
  if (url === undefined) {
    response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    response.end('Bad Request');
    return;
  }
  if (url.pathname === '/frames/cross') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(renderCrossOriginFrame());
    return;
  }
  if (url.pathname === '/frames/cross-dnd') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(renderDndFrame('Cross-origin'));
    return;
  }
  if (url.pathname === '/frames/cross-dialog') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(renderDialogFrame('Cross-origin'));
    return;
  }
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
});

crossServer.listen(CROSS_PORT, '127.0.0.1', () => {
  mainServer.listen(PORT, '127.0.0.1', () => {
    console.log(`bidi-testbed listening on http://127.0.0.1:${PORT} (cross-origin: ${CROSS_ORIGIN})`);
  });
});

function shutdown() {
  mainServer.close();
  crossServer.close();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
