/** Touchscreen emulation in real browsers through the public `launch(bidi({ touchscreen }))` API. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launch, type Context } from '@e2e-dev/core';
import { bidi } from '../../src/engine-entry.ts';
import { BROWSERS } from './browsers.ts';

const LISTEN = `<script>
  window.events = [];
  window.touchPoints = [];
  window.clickDetails = [];
  window.mouseMoves = 0;
  window.touchTimes = [];
  // FIXME: headless Chromium on Linux moves the mouse to (0, 0) as a page loads, a trusted move that no input sent, so
  // mouse moves count only from the first touch, or from when a test that sends no touch starts the count itself.
  window.countMoves = false;
  document.addEventListener('touchstart', () => {
    window.countMoves = true;
  }, { capture: true });
  // A touch makes Chromium send a mouse move too: only one from the mouse itself counts.
  document.addEventListener('mousemove', (event) => {
    if (window.countMoves && !event.sourceCapabilities?.firesTouchEvents) window.mouseMoves += 1;
  });
  for (const type of ['touchstart', 'touchmove', 'touchend', 'click', 'dblclick']) {
    document.addEventListener(type, (event) => {
      window.events.push(event.shiftKey ? type + '+shift' : type);
      if (type === 'click') window.clickDetails.push(event.detail);
      if (type === 'touchstart' || type === 'touchend') window.touchTimes.push(performance.now());
      if (type === 'touchstart' && event.touches[0]) {
        window.touchPoints.push([Math.round(event.touches[0].clientX), Math.round(event.touches[0].clientY)]);
      }
    });
  }
</script>`;

const ROUTES: Record<string, string> = {
  '/': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button>${LISTEN}`,
  '/tall': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:3000px">Tall</button>${LISTEN}`,
  '/tiny': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:10px">Tiny</button>${LISTEN}`,
  '/labelled': `<!doctype html><label><input type="checkbox" style="position:absolute;opacity:0;width:0;height:0;margin:0">Accept</label>${LISTEN}`,
  '/list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:300px"><button>Row</button><div style="height:2000px"></div></div><div style="height:3000px"></div>${LISTEN}`,
  '/footer-list': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:600px;overflow:auto"><div style="height:3000px">Row</div></div><footer style="position:fixed;left:0;right:0;top:450px;height:150px;background:#ccc">Footer</footer>${LISTEN}`,
  '/frame-list': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:300px" srcdoc="<style>body{margin:0}</style><div role='list' aria-label='Inner' style='height:500px;overflow:auto'><div style='height:3000px'>Row</div></div>"></iframe><div style="height:3000px"></div>${LISTEN}`,
  '/tall-frame-list': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:200px" srcdoc="<style>body{margin:0}</style><div style='height:200px;overflow:clip'><div role='list' aria-label='Inner' style='height:900px;overflow:auto'><div style='height:3000px'>Row</div></div></div>"></iframe><div style="height:3000px"></div>${LISTEN}`,
  '/blocked-list': `<!doctype html><div role="list" style="height:200px;overflow:auto;margin-top:50px"><div style="height:2000px">Row</div></div><div role="dialog" style="position:fixed;inset:0;background:rgba(0,0,0,0.5)">Modal</div>${LISTEN}`,
  '/rerender': `<!doctype html><div id="host"><button aria-label="Like" style="width:120px;height:60px">Like</button></div><script>
    window.clicks = 0;
    document.getElementById('host').addEventListener('click', () => {
      window.clicks += 1;
      document.getElementById('host').innerHTML = '<button aria-label="Like" style="width:120px;height:60px">Liked ' + window.clicks + '</button>';
    });
  </script>`,
  '/moving': `<!doctype html><style>body{margin:0}</style><button id="b" style="position:fixed;left:0;top:0;width:80px;height:40px">Move</button>${LISTEN}<script>
    document.getElementById('b').addEventListener('touchstart', () => {
      document.getElementById('b').style.left = '300px';
    });
  </script>`,
  '/drag': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.drag = [];
      for (const type of ['touchstart', 'touchmove', 'touchend']) {
        document.addEventListener(type, (event) => {
          const touch = event.touches[0] ?? event.changedTouches[0];
          window.drag.push([type, Math.round(touch.clientX), Math.round(touch.clientY)]);
        });
      }
    </script>`,
  '/drag-covered': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div role="dialog" style="position:fixed;left:200px;top:0;width:120px;height:120px;background:rgba(0,0,0,0.5)">Cover</div>
    <script>
      window.drag = [];
      for (const type of ['touchstart', 'touchmove', 'touchend']) document.addEventListener(type, (event) => window.drag.push([type]));
    </script>`,
  '/drag-timed': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.drag = [];
      for (const type of ['touchstart', 'touchmove', 'touchend']) {
        document.addEventListener(type, (event) => {
          const touch = event.touches[0] ?? event.changedTouches[0];
          window.drag.push([type, touch.clientX, touch.clientY, event.timeStamp]);
        });
      }
    </script>`,
  '/shift-moves': `<!doctype html><style>body{margin:0}</style><button id="other" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Other</button><button id="go" style="position:fixed;left:20px;top:20px;width:120px;height:60px">Go</button><script>
    window.hits = [];
    document.addEventListener('keydown', (e) => { if (e.key === 'Shift') document.getElementById('go').style.left = '220px'; });
    for (const id of ['go', 'other']) document.getElementById(id).addEventListener('click', (e) => window.hits.push(id + (e.shiftKey ? '+shift' : '')));
  </script>`,
  '/distances': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:150px;overflow:auto"><div style="height:3000px">Row</div></div><script>
    document.querySelector('[role=list]').addEventListener('touchstart', () => undefined, { passive: false });
    window.fingerAt = [];
    for (const type of ['touchstart', 'touchmove']) {
      document.addEventListener(type, (event) => {
        if (event.touches[0]) window.fingerAt.push(event.touches[0].clientY);
      }, { capture: true, passive: true });
    }
  </script>`,
  '/clipped': `<!doctype html><style>body{margin:0}</style><div style="margin-top:100px;height:100px;overflow:clip"><div role="list" style="height:300px;overflow:auto"><div style="height:3000px">Row</div></div></div><div style="height:2000px"></div>`,
  '/wrapped-inline': `<!doctype html><style>body{margin:0}</style><span style="overflow:hidden"><div role="list" style="height:150px;overflow:auto"><div style="height:2000px">Row</div></div></span>`,
  '/wrapped-contents': `<!doctype html><style>body{margin:0}</style><div style="display:contents;overflow:hidden"><div role="list" style="height:150px;overflow:auto"><div style="height:2000px">Row</div></div></div>`,
  '/wrapped-scaled': `<!doctype html><style>body{margin:0}</style><div style="transform:scale(2);transform-origin:0 0;overflow:clip;width:200px;height:200px"><div style="height:120px"></div><div role="list" style="height:150px;overflow:auto"><div style="height:2000px">Row</div></div></div>`,
  '/scaled-frame': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:250px;transform:scale(2);transform-origin:0 0" srcdoc="<style>body{margin:0}</style><div style='height:50px'></div><button style='display:block;margin-left:100px;width:100px;height:30px'>Top</button><div role='list' aria-label='Inner' style='height:150px;overflow:auto'><div style='height:3000px'>Row</div></div><script>window.heard=[];for(const type of ['touchstart','click'])document.addEventListener(type,(event)=>heard.push(type+':'+event.target.tagName),true)</script>"></iframe>${LISTEN}`,
  '/footer-centre': `<!doctype html><style>body{margin:0}</style><div role="list" style="margin-top:540px;height:150px;overflow:auto"><div style="height:2000px">Row</div></div><div style="height:1000px"></div><footer style="position:fixed;left:0;right:0;bottom:0;height:100px;background:#ccc">Footer</footer>`,
  '/sliding': `<!doctype html><style>body{margin:0}#strip{position:fixed;left:0;top:0;width:100%;height:60px}#panel{position:fixed;left:0;top:0;width:20px;height:60px;z-index:1;border:0;transition:transform 450ms linear}#panel.open{transform:translateX(450px)}</style><div id="strip" role="button" aria-label="Strip">Strip</div><button id="panel" aria-label="Toggle"></button><script>
    window.taps = [];
    for (const type of ['touchstart', 'click']) document.addEventListener(type, (event) => window.taps.push(type + ':' + event.target.id), { capture: true, passive: true });
  </script>`,
  '/held-keys': `<!doctype html><style>body{margin:0}</style><button style="border:0;width:200px;height:100px">Go</button><script>
    window.seen = [];
    for (const type of ['keydown', 'keyup', 'touchstart', 'touchend', 'pointerdown', 'click']) {
      document.addEventListener(type, (event) => {
        window.seen.push(type + (type.startsWith('key') ? ':' + event.key : '') + (event.shiftKey ? '+shift' : '') + (event.altKey ? '+alt' : ''));
      }, true);
    }
  </script>`,
  '/scroll-passive': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Passive</p><script>
    for (const type of ['touchstart', 'touchmove']) document.addEventListener(type, () => {}, { passive: true });
  </script>`,
  '/scroll-blocking': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Blocking</p><script>
    for (const type of ['touchstart', 'touchmove']) document.addEventListener(type, () => {}, { passive: false });
  </script>`,
  '/scroll-cancelled': `<!doctype html><style>body{margin:0;height:5000px}</style><p>Cancelled</p><script>
    window.cancelled = 0;
    document.addEventListener('touchmove', (event) => {
      event.preventDefault();
      window.cancelled += 1;
    }, { passive: false });
  </script>`,
  '/mirrored-frame': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:300px;transform:scaleY(-1)" srcdoc="<style>body{margin:0}</style><div style='height:50px'></div><div role='list' aria-label='Inner' style='height:150px;overflow:auto'><div style='height:3000px'>Row</div></div>"></iframe>`,
  '/turned-frame': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:300px;height:300px;margin:50px;transform:rotate(10deg)" srcdoc="<style>body{margin:0}</style><div role='list' aria-label='Inner' style='height:150px;overflow:auto'><div style='height:3000px'>Row</div></div>"></iframe>`,
  '/nav': '<a href="/next">Next</a>',
  '/next': '<h1>Next</h1>',
  '/draggable': `<!doctype html><style>body{margin:0}</style><div draggable="true" role="button" aria-label="Card" style="width:80px;height:40px">Card</div><div role="region" aria-label="Drop" style="width:80px;height:40px;margin-top:40px">Drop</div><script>
    window.seen = [];
    document.querySelector('[role=region]').addEventListener('dragover', (event) => event.preventDefault());
    for (const type of ['dragstart', 'drop', 'touchstart', 'touchend']) document.addEventListener(type, () => window.seen.push(type), true);
  </script>`,
  '/paragraph': '<!doctype html><p style="font-size:20px">The quick brown fox jumps over the lazy dog.</p>',
  '/popup-opener': `<!doctype html><button onclick="window.open('/popup-close', '_blank')">Open</button>`,
  '/popup-close': `<!doctype html><style>body{margin:0}</style><button id="close-click" onclick="window.close()">CloseClick</button><button id="close-down" onpointerdown="window.close()">CloseDown</button><div role="region" aria-label="Drop" style="width:120px;height:60px">Drop</div><div role="list" ontouchstart="window.close()" style="height:200px;overflow:auto"><div style="height:2000px">Row</div></div><script>
    document.addEventListener('keydown', (event) => event.key === 'Shift' && window.close());
  </script>`,
  '/replaced': `<!doctype html><style>body{margin:0}button{border:0;width:200px;height:100px}</style><button id="go" disabled>Go</button><script>
    window.seen = [];
    document.addEventListener('touchstart', (event) => window.seen.push('touchstart' + (event.shiftKey ? '+shift' : '')), true);
  </script>`,
  '/frame-swap': `<!doctype html><style>body{margin:0}</style><iframe style="display:block;border:0;width:400px;height:100px" srcdoc="<style>body{margin:0}button{position:fixed;top:20px;width:120px;height:60px;border:0}</style><button id='go' style='left:20px'>Go</button><button id='other' style='left:220px'>Other</button><script>window.hits=[];for(const id of ['go','other'])document.getElementById(id).addEventListener('click',(event)=>hits.push(id+(event.shiftKey?'+shift':'')))</script>"></iframe><script>
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Shift') return;
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => {
        const inner = document.querySelector('iframe').contentDocument;
        inner.getElementById('go').style.left = '220px';
        inner.getElementById('other').style.left = '20px';
      })));
    });
  </script>`,
  '/frame-sliding': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}iframe{display:block;border:0;width:120px;height:60px;animation:slide 2s linear infinite}</style><script>window.heard = []</script><iframe srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe>`,
  '/frame-disabled-at-rest': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:120px;height:60px" srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe><script>
    // The first frame the top page draws after the button was found enabled: the app disables the button then.
    const draw = requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      document.querySelector('iframe').contentDocument.querySelector('button').disabled = true;
      return draw(callback);
    };
  </script>`,
  '/frame-aria-disabled-at-rest': `<!doctype html><style>body{margin:0}</style><script>window.heard = []</script><iframe style="display:block;border:0;width:120px;height:60px" srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe><script>
    // The first frame the top page draws after the button was found enabled: the app disables the button then.
    const draw = requestAnimationFrame;
    window.requestAnimationFrame = (callback) => {
      document.querySelector('iframe').contentDocument.querySelector('button').setAttribute('aria-disabled', 'true');
      return draw(callback);
    };
  </script>`,
  '/drag-source-disabled': `<!doctype html><style>body{margin:0}</style>
    <button aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</button>
    <div role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <div id="cover" style="position:fixed;left:200px;top:0;width:120px;height:80px"></div>
    <script>
      window.events = [];
      document.addEventListener('touchstart', () => events.push('touchstart'), true);
      setTimeout(() => { document.querySelector('button').disabled = true; }, 200);
      setTimeout(() => document.getElementById('cover').remove(), 600);
    </script>`,
  '/frame-slid': `<!doctype html><style>body{margin:0}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(400px)}}iframe{display:block;border:0;width:120px;height:60px;animation:slide 700ms linear forwards}</style><script>window.heard = []</script><iframe srcdoc="<style>body{margin:0}</style><button style='width:120px;height:60px;border:0' onclick='parent.heard.push(1)'>Inside</button>"></iframe>`,
  '/sliding-label': `<!doctype html><style>body{margin:0}input{position:absolute;width:0;height:0;margin:0;opacity:0}label{display:block;width:170px;height:60px;animation:slide 3s linear infinite alternate}@keyframes slide{from{transform:translateX(0)}to{transform:translateX(200px)}}</style><input id="agree" type="checkbox"><label for="agree">Agree</label><script>
    window.seen = [];
    document.addEventListener('touchstart', (event) => window.seen.push(event.target.tagName), { capture: true, passive: true });
  </script>`,
  '/far-drop': `<!doctype html><style>body{margin:0}#list{position:relative;height:100px;overflow:auto}input{position:absolute;width:0;height:0;margin:0;opacity:0}label{display:block;height:40px}</style><div role="button" aria-label="Card" style="width:120px;height:60px">Card</div><div id="list"><div style="height:400px"></div><input id="far" type="checkbox"><label for="far">Far</label></div>${LISTEN}`,
  '/clipped-frame': `<!doctype html><style>body{margin:0}</style><div style="margin-top:100px;height:65px;overflow:clip"><iframe style="display:block;border:0;width:300px;height:300px" srcdoc="<style>body{margin:0}</style><div role='list' aria-label='Inner' style='height:300px;overflow:auto'><div style='height:3000px'>Row</div></div>"></iframe></div><div style="height:2000px"></div>`,
  '/drag-lifting': `<!doctype html><style>body{margin:0}</style>
    <div role="button" aria-label="Card" style="position:fixed;left:20px;top:20px;width:80px;height:40px">Card</div>
    <div id="drop" role="region" aria-label="Drop" style="position:fixed;left:220px;top:20px;width:80px;height:40px">Drop</div>
    <script>
      window.drag = [];
      document.addEventListener('pointerdown', () => { document.getElementById('drop').style.left = '400px'; });
      for (const type of ['touchstart', 'touchmove', 'touchend']) {
        document.addEventListener(type, (event) => {
          const touch = event.touches[0] ?? event.changedTouches[0];
          window.drag.push([type, Math.round(touch.clientX), Math.round(touch.clientY)]);
        });
      }
    </script>`,
  '/drag-source-animates': `<!doctype html><style>body{margin:0}@keyframes sway{from{transform:translateX(0)}to{transform:translateX(90px)}}.sway{animation:sway 400ms linear infinite alternate}</style>
    <button id="card" aria-label="Card" style="position:fixed;left:20px;top:20px;width:220px;height:40px">Card</button>
    <div role="region" aria-label="Drop" style="position:fixed;left:400px;top:20px;width:80px;height:40px">Drop</div>
    <div id="cover" style="position:fixed;left:380px;top:0;width:120px;height:80px"></div>
    <script>
      window.events = [];
      document.addEventListener('touchstart', () => events.push('touchstart'), true);
      setTimeout(() => document.getElementById('card').classList.add('sway'), 300);
      setTimeout(() => document.getElementById('cover').remove(), 800);
    </script>`,
  '/frame-list-below': `<!doctype html><style>body{margin:0}</style><div style="height:1800px"></div><iframe style="display:block;border:0;width:300px;height:250px" srcdoc="<style>body{margin:0}</style><div role='list' aria-label='Inner' style='height:180px;overflow:auto'><div style='height:3000px'>Row</div></div>"></iframe><div style="height:600px"></div>`,
  '/inverted-feed': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:180px;overflow:auto;transform:scaleY(-1)"><div style="height:3000px"><div style="transform:scaleY(-1);margin-top:310px;height:160px">Message</div></div></div><div style="height:2000px"></div>`,
  '/slotted-inverted-feed': `<!doctype html><style>body{margin:0}</style><div id="host"><div style="transform:scaleY(-1);margin-top:310px;height:160px">Message</div></div><div style="height:2000px"></div><script>const root = document.getElementById('host').attachShadow({ mode: 'open' }); root.innerHTML = '<div role="list" style="height:180px;overflow:auto;transform:scaleY(-1)"><div style="height:3000px"><slot></slot></div></div>'; window.list = root.querySelector('[role="list"]')</script>`,
  '/closed-slotted-inverted-feed': `<!doctype html><style>body{margin:0}</style><div id="host"><div style="transform:scaleY(-1);margin-top:310px;height:160px">Message</div></div><div style="height:2000px"></div><script>const root = document.getElementById('host').attachShadow({ mode: 'closed' }); root.innerHTML = '<div role="list" style="height:180px;overflow:auto;transform:scaleY(-1)"><div style="height:3000px"><slot></slot></div></div>'; window.list = root.querySelector('[role="list"]')</script>`,
  '/flipped-row': `<!doctype html><style>body{margin:0}</style><div role="list" style="height:180px;overflow:auto"><div style="height:3000px"><div style="transform:rotate(180deg);margin-top:310px;height:160px">Row</div></div></div><div style="height:2000px"></div>`,
  '/mirrored-list': `<!doctype html><style>body{margin:0}</style><div style="transform:scaleY(-1)"><div role="list" style="height:180px;overflow:auto"><div style="height:3000px">Row</div></div></div><div style="height:2000px"></div>`,
  '/wrapped-link': `<!doctype html><style>body{margin:0;font:20px/30px monospace}p{width:240px;margin:0}</style><p>xxxxxxxxxx <a href="#">FIRST LAST</a> yyyyyyyy</p><div style="height:3000px"></div>`,
  '/upload': `<!doctype html><button id="pick">Upload</button><input id="file" type="file" style="display:none">${LISTEN}<script>
    window.uploaded = '';
    document.getElementById('pick').addEventListener('click', () => document.getElementById('file').click());
    document.getElementById('file').addEventListener('change', (e) => { window.uploaded = e.target.files[0]?.name ?? ''; });
  </script>`,
};

const TOUCH_PROBE = '[navigator.maxTouchPoints, "ontouchstart" in window, matchMedia("(pointer: coarse)").matches]';

// Firefox cannot emulate a touchscreen: the suite runs whenever Chromium does.
describe.skipIf(!BROWSERS.includes('chromium'))('bidi({ touchscreen })', () => {
  const server = createServer((request, response) => {
    const html = ROUTES[request.url ?? '/'];
    response.writeHead(html === undefined ? 404 : 200, { 'content-type': 'text/html' });
    response.end(html ?? 'not found');
  });

  let url = '';
  let touchHost: Context<ReturnType<typeof bidi>>;
  let defaultHost: Context<ReturnType<typeof bidi>>;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test server has no port');
    url = `http://127.0.0.1:${address.port}`;
    touchHost = await launch(bidi({ touchscreen: true }), { app: { url } });
    defaultHost = await launch(bidi(), { app: { url } });
  });

  afterAll(async () => {
    await touchHost?.close();
    await defaultHost?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  type Session = Context<ReturnType<typeof bidi>>;

  /** The list's scroll offset once two frames in a row read the same: a fling has stopped. */
  async function settledListTop(session: Session, list = 'document.querySelector(\'[role="list"]\')'): Promise<number> {
    const read = (): Promise<number> => session.screen.evaluate<number>(`${list}.scrollTop`);
    let last = await read();
    for (let frames = 0; frames < 300; frames += 1) {
      await session.screen.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const now = await read();
      if (now === last) return now;
      last = now;
    }
    throw new Error('the list never stopped scrolling');
  }

  /** How far the last swipe's finger travelled up the screen, from where it touched down to its last move, and forgets it. */
  async function fingerTravel(session: Session): Promise<number> {
    return await session.screen.evaluate<number>('(() => { const travel = window.fingerAt[0] - window.fingerAt.at(-1); window.fingerAt = []; return travel; })()');
  }

  async function runTouch(route: string, act: (session: Session) => Promise<void>): Promise<string[]> {
    await using session = await touchHost.create();
    await session.screen.navigate(route);
    await act(session);
    return await session.screen.evaluate<string[]>('window.events');
  }

  it('reports a touchscreen to the page, after context.storage.clear() too', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/');
    expect(await session.screen.evaluate(TOUCH_PROBE)).toEqual([1, true, true]);

    await session.storage.clear();
    await session.screen.navigate('/');
    expect(await session.screen.evaluate(TOUCH_PROBE)).toEqual([1, true, true]);
    await session.screen.getByRole('button', 'Go').tap();
    expect(await session.screen.evaluate('window.events')).toEqual(['touchstart', 'touchend', 'click']);
  });

  it('taps, checks, and unchecks a label-backed checkbox with touch events', async () => {
    const events = await runTouch('/labelled', async ({ screen }) => {
      const checkbox = screen.getByRole('checkbox', 'Accept');
      await checkbox.check();
      expect(await checkbox.isChecked()).toBe(true);
      await checkbox.uncheck();
      expect(await checkbox.isChecked()).toBe(false);
    });
    expect(events.filter((e) => e === 'touchstart')).toHaveLength(2);
    expect(events.filter((e) => e === 'touchend')).toHaveLength(2);
  });

  it('holds modifiers for a touch tap', async () => {
    const events = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    });
    expect(events).toEqual(['touchstart+shift', 'touchend+shift', 'click+shift']);
  });

  it('taps a viewport point and a locator position at the requested coordinates', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/');
    await session.screen.tapAt({ x: 50, y: 30 });
    await session.screen.getByRole('button', 'Go').tap({ position: { x: 12, y: 18 } });
    expect(await session.screen.evaluate('window.events')).toEqual(['touchstart', 'touchend', 'click', 'touchstart', 'touchend', 'click']);
    expect(await session.screen.evaluate('window.touchPoints')).toEqual([[50, 30], [12, 18]]);
  });

  it('sends repeated touch taps for doubleTap(), tap({ count }), and screen.doubleTapAt()', async () => {
    {
      await using session = await touchHost.create();
      await session.screen.navigate('/');
      await session.screen.getByRole('button', 'Go').doubleTap();
      const events = await session.screen.evaluate<string[]>('window.events');
      expect(events).toContain('dblclick');
      expect(events.filter((e) => e === 'touchstart')).toHaveLength(2);
      expect(await session.screen.evaluate('window.clickDetails')).toEqual([1, 2]);
    }

    const triple = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').tap({ count: 3 });
    });
    expect(triple.filter((e) => e === 'touchstart')).toHaveLength(3);

    const point = await runTouch('/', async ({ screen }) => {
      await screen.doubleTapAt({ x: 50, y: 30 });
    });
    expect(point).toContain('dblclick');
    expect(point.filter((e) => e === 'touchstart')).toHaveLength(2);
  });

  it('taps the visible part of a tall element', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/tall');
    await session.screen.getByRole('button', 'Tall').doubleTap();
    expect(await session.screen.evaluate('window.touchPoints')).toEqual([[100, 360], [100, 360]]);
  });

  it('taps one point once for a control that re-renders or moves on the first tap', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/rerender');
    await session.screen.getByLabel('Like').doubleTap();
    expect(await session.screen.evaluate('window.clicks')).toBe(2);

    await session.screen.navigate('/moving');
    await session.screen.getByRole('button', 'Move').tap({ count: 3 });
    expect(await session.screen.evaluate('window.touchPoints')).toEqual([[40, 20], [40, 20], [40, 20]]);
  });

  it('holds a touch for longPress()', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/');
    await session.screen.getByRole('button', 'Go').longPress({ duration: 250 });
    expect((await session.screen.evaluate<string[]>('window.events')).slice(0, 2)).toEqual(['touchstart', 'touchend']);
    const [down, up] = await session.screen.evaluate<[number, number]>('window.touchTimes');
    expect(up - down).toBeGreaterThanOrEqual(180);
  });

  it('scrolls an element and the page with touch swipes, without moving the mouse', async () => {
    const events = await runTouch('/list', async ({ screen }) => {
      await screen.getByRole('list').swipe({ direction: 'down' });
      const [listTop, pageTop, mouseMoves] = await screen.evaluate<[number, number, number]>('[document.querySelector(\'[role="list"]\').scrollTop, scrollY, window.mouseMoves]');
      expect(listTop).toBeGreaterThan(0);
      expect(pageTop).toBe(0);
      expect(mouseMoves).toBe(0);

      await screen.swipe({ direction: 'down' });
      const scrolled = await screen.evaluate<number>('scrollY');
      expect(scrolled).toBeGreaterThan(0);
      await sleep(150);
      expect(await screen.evaluate('scrollY')).toBe(scrolled);
      expect(await screen.evaluate('window.mouseMoves')).toBe(0);
    });
    expect(events).toContain('touchmove');
  });

  it('refuses a touch swipe on a covered element or one with no room to pan, before any input', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/blocked-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 500 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });

    await session.screen.navigate('/tiny');
    await expect(session.screen.getByRole('button', 'Tiny').swipe({ direction: 'down', timeout: 500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too little room on screen to swipe down'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);

    await session.screen.navigate('/');
    await expect(session.screen.swipe({ from: { x: 50, y: 50 }, to: { x: 64, y: 50 } })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('too short for the browser to read as a pan'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('refuses a touch swipe that would start where something covers the element, though its centre is clear', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/footer-list');
    await expect(session.screen.getByRole('list').swipe({ direction: 'down', timeout: 500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('the swipe cannot start on it'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);
    expect(await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop')).toBe(0);
  });

  it('swipes an element in a frame within the frame, though the element extends past it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/frame-list');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'iframe\').contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('[scrollY, window.events]')).toEqual([0, []]);
  });

  it('swipes a list taller than the frame it is in, within the part the frame shows', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/tall-frame-list');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'iframe\').contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('[scrollY, window.events]')).toEqual([0, []]);
  });

  it('drags a finger for dragTo() and a path swipe()', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    const dragLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(dragLog[0]).toEqual(['touchstart', 60, 40]);
    expect(dragLog.some(([type]) => type === 'touchmove')).toBe(true);
    expect(dragLog.at(-1)).toEqual(['touchend', 260, 40]);

    await session.screen.evaluate('window.drag = []');
    await session.screen.swipe({ from: { x: 40, y: 120 }, to: { x: 240, y: 120 }, duration: 100 });
    const swipeLog = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(swipeLog[0]).toEqual(['touchstart', 40, 120]);
    expect(swipeLog.some(([type]) => type === 'touchmove')).toBe(true);
    expect(swipeLog.at(-1)).toEqual(['touchend', 240, 120]);
  });

  it('swipes a list as far as a wheel swipe scrolls it: half its height, or three quarters with slow momentum', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/distances');
    const list = session.screen.getByRole('list');
    const shares: ['none' | 'slow', number][] = [['none', 0.5], ['slow', 0.75]];
    for (const [momentum, share] of shares) {
      await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop = 0');
      await list.swipe({ direction: 'down', momentum });
      // The finger travels as far as the content is to scroll, and further by the few pixels Chromium waits before a touch pans.
      const travel = await fingerTravel(session);
      expect(travel, momentum).toBeGreaterThanOrEqual(150 * share);
      expect(travel, momentum).toBeLessThanOrEqual(150 * share + 20);
      expect(Math.abs((await settledListTop(session)) - 150 * share), momentum).toBeLessThanOrEqual(4);
    }
  });

  it('flings a list on a fast swipe, past where its finger took it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/distances');
    await session.screen.getByRole('list').swipe({ direction: 'down', momentum: 'fast' });
    // The finger stops a pixel inside the top of the viewport, since the list starts there.
    const travel = await fingerTravel(session);
    expect(travel).toBeGreaterThan(140);
    expect(travel).toBeLessThanOrEqual(150);
    expect(await settledListTop(session)).toBeGreaterThan(travel + 20);
  });

  it('swipes a list in a frame from the part of it a wrapper around the frame leaves in view', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/clipped-frame');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'iframe\').contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('scrollY')).toBe(0);
  });

  it('swipes a page as far as a wheel swipe scrolls, whether or not its touch listeners are passive', async () => {
    for (const route of ['/scroll-passive', '/scroll-blocking']) {
      for (const momentum of ['none', 'slow'] satisfies ('none' | 'slow')[]) {
        const scrolled: number[] = [];
        for (const host of [touchHost, defaultHost]) {
          await using session = await host.create();
          await session.screen.navigate(route);
          await session.screen.swipe({ direction: 'down', momentum });
          scrolled.push(await session.screen.evaluate<number>('window.scrollY'));
        }
        const [touch = 0, wheel = 0] = scrolled;
        expect(wheel, `${route} ${momentum}`).toBeGreaterThan(0);
        expect(Math.abs(touch - wheel), `${route} ${momentum}`).toBeLessThanOrEqual(4);
      }
    }
  });

  it('scrolls nothing with a touch swipe whose moves the page cancels, as a device does, where a wheel swipe scrolls', async () => {
    const scrolled: number[] = [];
    for (const host of [touchHost, defaultHost]) {
      await using session = await host.create();
      await session.screen.navigate('/scroll-cancelled');
      await session.screen.swipe({ direction: 'down' });
      scrolled.push(await session.screen.evaluate<number>('window.scrollY'));
      if (host === touchHost) expect(await session.screen.evaluate<number>('window.cancelled')).toBeGreaterThan(0);
    }
    const [touch, wheel = 0] = scrolled;
    expect(touch).toBe(0);
    expect(wheel).toBeGreaterThan(0);
  });

  it('starts a swipe on the part of a list its wrapper leaves in view', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/clipped');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('scrollY')).toBe(0);
    expect(await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(100);
  });

  it.each([
    ['an inline wrapper', '/wrapped-inline'],
    ['a display: contents wrapper', '/wrapped-contents'],
    ['a wrapper scaled up past where it would clip unscaled', '/wrapped-scaled'],
  ])('swipes a list inside %s from the part of it in view', async (_name, route) => {
    await using session = await touchHost.create();
    await session.screen.navigate(route);
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
  });

  it('taps and swipes in a frame a transform scales, where the frame draws them', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/scaled-frame');
    const frame = session.screen.frameLocator('iframe');
    await frame.getByRole('button', 'Top').tap();
    await frame.getByRole('list', 'Inner').swipe({ direction: 'down' });
    const inner = 'document.querySelector(\'iframe\').contentWindow';
    expect(await session.screen.evaluate(`${inner}.heard`)).toEqual(['touchstart:BUTTON', 'click:BUTTON', 'touchstart:DIV']);
    expect(await session.screen.evaluate(`${inner}.document.querySelector('[role="list"]').scrollTop`)).toBeGreaterThan(0);
    expect(await session.screen.evaluate('[scrollY, window.events]')).toEqual([0, []]);
  });

  it('swipes a list in a mirrored frame the way it scrolls, and refuses a swipe in a frame a transform turns', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/mirrored-frame');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    const top = await session.screen.evaluate<number>('document.querySelector("iframe").contentDocument.querySelector(\'[role="list"]\').scrollTop');
    expect(Math.abs(top - 75)).toBeLessThanOrEqual(4);

    await session.screen.navigate('/turned-frame');
    await expect(session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down', timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('rotates, skews, or tilts'),
    });
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBe(0);
  });

  it('scrolls a list whose swipe start a fixed footer covers to the centre, then swipes it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/footer-centre');
    await session.screen.getByRole('list').swipe({ direction: 'down' });
    expect(await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
  });

  it('reports the keys the test holds on every touch, pointer, and click event, as a real device does', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/held-keys');
    await session.screen.keyboard.down('Shift');
    await session.screen.getByRole('button', 'Go').tap();
    await session.screen.getByRole('button', 'Go').longPress({ duration: 100 });
    await session.screen.tapAt({ x: 50, y: 30 });
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keyup:Shift']);
    const pointing = seen.filter((event) => !event.startsWith('key'));
    expect(pointing.filter((event) => event.startsWith('touchstart'))).toHaveLength(3);
    expect(pointing).toContain('pointerdown+shift');
    expect(pointing).toContain('click+shift');
    expect(pointing.filter((event) => !event.endsWith('+shift'))).toEqual([]);
  });

  it('leaves a key the test holds down when a tap asks for it too, and adds the keys it does not hold', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/held-keys');
    await session.screen.keyboard.down('Shift');
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift', 'Alt'] });
    await session.screen.getByRole('button', 'Go').click();
    await session.screen.keyboard.up('Shift');
    const seen = await session.screen.evaluate<string[]>('window.seen');
    expect(seen.filter((event) => event.startsWith('key'))).toEqual(['keydown:Shift+shift', 'keydown:Alt+shift+alt', 'keyup:Alt+shift', 'keyup:Shift']);
    expect(seen.filter((event) => event.startsWith('click'))).toEqual(['click+shift', 'click+shift+alt', 'click+shift']);
  });

  it('holds the modifiers before it reads where to tap', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/shift-moves');
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    expect(await session.screen.evaluate('window.hits')).toEqual(['go+shift']);
  });

  it('taps the element it asked for in a frame whose app swaps it with another three frames after the modifier goes down', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/frame-swap');
    await session.screen.frameLocator('iframe').getByRole('button', 'Go').tap({ modifiers: ['Shift'] });
    expect(await session.screen.evaluate('document.querySelector("iframe").contentWindow.hits')).toEqual(['go+shift']);
  });

  it('drags with a finger: holds the source, moves into the target, and lifts there', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag-timed');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    const log = await session.screen.evaluate<[string, number, number, number][]>('window.drag');
    const inDrop = ([, x, y]: [string, number, number, number]): boolean => x >= 220 && x <= 300 && y >= 20 && y <= 60;
    const [start] = log;
    const moves = log.filter(([type]) => type === 'touchmove');
    expect(start?.[0]).toBe('touchstart');
    expect(moves.some(inDrop)).toBe(true);
    expect((moves[0]?.[3] ?? Number.NaN) - (start?.[3] ?? Number.NaN)).toBeGreaterThanOrEqual(50);
    expect(log.at(-1)?.[0]).toBe('touchend');
  });

  it('fails a drag onto a checkbox whose label is out of view, and scrolls nothing to measure it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/far-drop');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('checkbox', 'Far'), { timeout: 1_500 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate('document.getElementById("list").scrollTop')).toBe(0);
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('fails a drag onto a covered target before the finger goes down', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag-covered');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 1_500 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate('window.drag')).toEqual([]);
  });

  it('taps an element that slides into place where it comes to rest, not what was under it on the way', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/sliding');
    await session.screen.evaluate(`document.getElementById('panel').classList.add('open')`);
    await session.screen.getByRole('button', 'Toggle').tap();
    expect(await session.screen.evaluate<string[]>('window.taps')).toEqual(['touchstart:panel', 'click:panel']);
  });

  it.each(['/frame-disabled-at-rest', '/frame-aria-disabled-at-rest'])('refuses a button in a frame the app disables while the frame is checked to hold still (%s)', async (route) => {
    await using session = await touchHost.create();
    await session.screen.navigate(route);
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ timeout: 1_500 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('it is disabled'),
    });
    expect(await session.screen.evaluate('window.heard')).toEqual([]);
  });

  it('refuses a drag whose source the page disables while the drag waits for its covered target', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag-source-disabled');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 3_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('it is disabled'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('waits for a frame to stop moving before it taps an element in it, and refuses one that never stops', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/frame-slid');
    await session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap();
    expect(await session.screen.evaluate('window.heard')).toEqual([1]);

    await session.screen.navigate('/frame-sliding');
    await expect(session.screen.frameLocator('iframe').getByRole('button', 'Inside').tap({ timeout: 800 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('still moving'),
    });
    expect(await session.screen.evaluate('window.heard')).toEqual([]);
  });

  it('checks a box whose label draws it only once the label stops moving, and refuses one that never stops', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/sliding-label');
    const box = session.screen.getByRole('checkbox', 'Agree');
    await expect(box.check({ timeout: 1_100 })).rejects.toMatchObject({ code: 'ACTION_FAILED', message: expect.stringContaining('still moving') });
    expect(await session.screen.evaluate('window.seen')).toEqual([]);
    await session.screen.evaluate('document.querySelector("label").style.animation = "none"');
    await box.check();
    expect(await session.screen.evaluate('window.seen')).toEqual(['LABEL']);
    expect(await box.isChecked()).toBe(true);
  });

  it('locates a tap again when the page replaces its button while the tap waits for it, the modifier it asks for already held', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/replaced');
    await session.screen.keyboard.down('Shift');
    await session.screen.evaluate(`setTimeout(() => {
      const next = document.createElement('button');
      next.textContent = 'Go';
      document.getElementById('go').replaceWith(next);
    }, 150)`);
    await session.screen.getByRole('button', 'Go').tap({ modifiers: ['Shift'], timeout: 2_000 });
    await session.screen.keyboard.up('Shift');
    expect(await session.screen.evaluate('window.seen')).toEqual(['touchstart+shift']);
  });

  it('follows a link a touch tap opens, so the next step reads the new page', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/nav');
    await session.screen.getByRole('link', 'Next').tap();
    expect(await session.screen.getByRole('heading', 'Next').textContent()).toBe('Next');
    expect(await session.screen.evaluate<string>('location.pathname')).toBe('/next');
  });

  it('drags a draggable element with touch events and starts no HTML drag and drop', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/draggable');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    expect(await session.screen.evaluate<string[]>('window.seen')).toEqual(['touchstart', 'touchend']);
  });

  it('selects no text with a triple tap, where a triple click selects the paragraph', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/paragraph');
    const paragraph = session.screen.getByText('The quick brown fox jumps over the lazy dog.');
    await paragraph.tap({ count: 3 });
    expect(await session.screen.evaluate<string>('getSelection().toString()')).toBe('');
    await paragraph.click({ count: 3 });
    expect((await session.screen.evaluate<string>('getSelection().toString()')).trim()).toBe('The quick brown fox jumps over the lazy dog.');
  });

  it('treats touch gestures that close their own popup tab once the finger is down as succeeded', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/popup-opener');
    const gestures: ((popup: Awaited<ReturnType<typeof session.waitForScreen>>) => Promise<void>)[] = [
      (popup) => popup.getByRole('button', 'CloseClick').tap(),
      (popup) => popup.getByRole('button', 'CloseClick').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').doubleTap(),
      (popup) => popup.getByRole('button', 'CloseDown').tap({ count: 3 }),
      (popup) => popup.getByRole('button', 'CloseDown').longPress({ duration: 200 }),
      (popup) => popup.getByRole('button', 'CloseDown').dragTo(popup.getByRole('region', 'Drop')),
      (popup) => popup.getByRole('list').swipe({ direction: 'down' }),
      (popup) => popup.tapAt({ x: 20, y: 10 }),
      async (popup) => popup.tapAt(await popup.evaluate<{ x: number; y: number }>('(() => { const box = document.getElementById("close-down").getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()')),
      async (popup) => {
        await popup.evaluate('document.addEventListener("touchstart", () => window.close())');
        await popup.swipe({ direction: 'down' });
      },
      (popup) => popup.doubleTapAt({ x: 20, y: 10 }),
      (popup) => popup.swipe({ from: { x: 20, y: 10 }, to: { x: 20, y: 200 } }),
    ];
    for (const gesture of gestures) {
      const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
      await gesture(popup);
    }
  });

  it('fails a touch tap whose popup tab closes on its modifier, before the finger goes down', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/popup-opener');
    const popup = await session.waitForScreen(() => session.screen.getByRole('button', 'Open').tap());
    await expect(popup.getByRole('region', 'Drop').tap({ modifiers: ['Shift'] })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screens()).toHaveLength(1);
  });

  it('drops a touch drag where the target is once the finger holds the source, as a list that rearranges on the press moves it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag-lifting');
    await session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'));
    const log = await session.screen.evaluate<[string, number, number][]>('window.drag');
    expect(log.at(-1)).toEqual(['touchend', 440, 40]);
  });

  it('fails a touch drag whose hold does not fit in the time left, before the finger goes down', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 170 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(await session.screen.evaluate('window.drag')).toEqual([]);
  });

  it('refuses a touch drag whose source starts to move while the drag waits for its covered target', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/drag-source-animates');
    await expect(session.screen.getByRole('button', 'Card').dragTo(session.screen.getByRole('region', 'Drop'), { timeout: 2_000 })).rejects.toMatchObject({
      code: 'ACTION_FAILED',
      message: expect.stringContaining('still moving'),
    });
    expect(await session.screen.evaluate('window.events')).toEqual([]);
  });

  it('keeps a paced touch swipe to its duration on a page that scrolls under it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/scroll-passive');
    const started = performance.now();
    await session.screen.swipe({ from: { x: 100, y: 400 }, to: { x: 100, y: 200 }, duration: 800 });
    expect(performance.now() - started).toBeLessThan(1_200);
    expect(await session.screen.evaluate<number>('window.scrollY')).toBeGreaterThan(0);
  });

  it('scrolls a list in a frame below the viewport into view, then swipes it', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/frame-list-below');
    await session.screen.frameLocator('iframe').getByRole('list', 'Inner').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>('document.querySelector("iframe").contentDocument.querySelector(\'[role="list"]\').scrollTop')).toBeGreaterThan(0);
  });

  it('swipes a list a mirrored wrapper draws upside down the way a wheel swipe scrolls it', async () => {
    const scrolled: number[] = [];
    for (const host of [touchHost, defaultHost]) {
      await using session = await host.create();
      await session.screen.navigate('/mirrored-list');
      await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop = 300');
      await session.screen.getByRole('list').swipe({ direction: 'down' });
      scrolled.push(await settledListTop(session));
    }
    const [touch = 0, wheel = 0] = scrolled;
    expect(wheel).toBeGreaterThan(300);
    expect(touch).toBeGreaterThan(300);
  });

  it('swipes a message in an inverted feed, and an upside-down row in a list, the way a wheel swipe scrolls them', async () => {
    for (const [route, text] of [['/inverted-feed', 'Message'], ['/flipped-row', 'Row']] as const) {
      const scrolled: number[] = [];
      for (const host of [touchHost, defaultHost]) {
        await using session = await host.create();
        await session.screen.navigate(route);
        await session.screen.evaluate('document.querySelector(\'[role="list"]\').scrollTop = 300');
        await session.screen.getByText(text).swipe({ direction: 'down' });
        scrolled.push(await settledListTop(session));
      }
      const [touch = 0, wheel = 0] = scrolled;
      expect(wheel, route).toBeGreaterThan(300);
      expect(touch, route).toBeGreaterThan(300);
    }
  });

  it.each(['/slotted-inverted-feed', '/closed-slotted-inverted-feed'])('swipes a message slotted into an inverted feed in a shadow root (%s) the way a wheel swipe scrolls it', async (route) => {
    const scrolled: number[] = [];
    for (const host of [touchHost, defaultHost]) {
      await using session = await host.create();
      await session.screen.navigate(route);
      await session.screen.evaluate('window.list.scrollTop = 300');
      await session.screen.getByText('Message').swipe({ direction: 'down' });
      scrolled.push(await settledListTop(session, 'window.list'));
    }
    const [touch = 0, wheel = 0] = scrolled;
    expect(wheel).toBeGreaterThan(300);
    expect(touch).toBeGreaterThan(300);
  });

  it('swipes from a wrapped link, whose box centre is between its lines', async () => {
    await using session = await touchHost.create();
    await session.screen.navigate('/wrapped-link');
    await session.screen.getByRole('link', 'FIRST LAST').swipe({ direction: 'down' });
    expect(await session.screen.evaluate<number>('window.scrollY')).toBeGreaterThan(0);
  });

  it('taps a custom file-chooser button with touch events during setInputFiles()', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-touch-'));
    try {
      const file = path.join(dir, 'note.txt');
      writeFileSync(file, 'hello');
      const events = await runTouch('/upload', async ({ screen }) => {
        await screen.getByRole('button', 'Upload').setInputFiles(file);
        expect(await screen.evaluate('window.uploaded')).toBe('note.txt');
      });
      expect(events.slice(0, 3)).toEqual(['touchstart', 'touchend', 'click']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps click(), click({ position }), dblclick(), click({ count }), hover(), and secondaryTap() on the mouse', async () => {
    const click = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click();
    });
    expect(click).toEqual(['click']);

    const position = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ position: { x: 10, y: 10 } });
    });
    expect(position).toEqual(['click']);

    const dblclick = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').dblclick();
    });
    expect(dblclick).toEqual(['click', 'click', 'dblclick']);

    const count = await runTouch('/', async ({ screen }) => {
      await screen.getByRole('button', 'Go').click({ count: 3 });
    });
    expect(count).toEqual(['click', 'click', 'dblclick', 'click']);

    await using session = await touchHost.create();
    await session.screen.navigate('/');
    await session.screen.evaluate('window.countMoves = true');
    await session.screen.getByRole('button', 'Go').hover();
    expect(await session.screen.evaluate('window.mouseMoves')).toBeGreaterThan(0);
    expect(await session.screen.evaluate('window.events')).toEqual([]);

    await session.screen.evaluate('document.addEventListener("contextmenu", (event) => window.events.push("contextmenu:" + event.pointerType))');
    await session.screen.getByRole('button', 'Go').secondaryTap();
    expect(await session.screen.evaluate('window.events')).toEqual(['contextmenu:mouse']);
  });

  it('clicks without touch events when touchscreen is not enabled', async () => {
    await using session = await defaultHost.create();
    await session.screen.navigate('/');
    expect(await session.screen.evaluate(TOUCH_PROBE)).toEqual([0, false, false]);
    await session.screen.getByRole('button', 'Go').tap();
    expect(await session.screen.evaluate('window.events')).toEqual(['click']);
  });

  it('refuses touchscreen: true on Firefox, which cannot emulate a touchscreen, before it starts a browser', () => {
    expect(() => bidi({ browser: 'firefox', touchscreen: true })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining("Use browser: 'chromium'") }));
  });
});
