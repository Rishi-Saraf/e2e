/** Same-origin iframes, nested iframes, cross-origin iframe, and Shadow DOM surface. */

import { escapeHtml } from '../layout.mjs';

export function renderFrames({ crossOrigin }) {
  return {
    title: 'Frames & Shadow DOM · BiDi Testbed',
    body: `
      <h1>Frames &amp; Shadow DOM</h1>
      <p class="lead">Exercises <code>screen.frameLocator</code>, nested frames, cross-origin iframes, and Open Shadow DOM controls.</p>

      <section class="card">
        <h2>Same-origin iframe (with nested child)</h2>
        <iframe id="inner-frame" title="Inner frame" src="/frames/inner" style="width: 100%; height: 260px; border: 1px solid var(--border); border-radius: 8px; background: #fff;"></iframe>
      </section>

      <section class="card">
        <h2>Cross-origin iframe (${escapeHtml(crossOrigin)})</h2>
        <iframe id="cross-frame" title="Cross-origin frame" src="${escapeHtml(crossOrigin)}/frames/cross" style="width: 100%; height: 150px; border: 1px solid var(--border); border-radius: 8px; background: #fff;"></iframe>
      </section>

      <section class="card">
        <h2>Open Shadow DOM</h2>
        <div class="row">
          <bidi-shadow-card id="shadow-card"></bidi-shadow-card>
          <bidi-disabled-host id="disabled-shadow-host" aria-disabled="true"></bidi-disabled-host>
        </div>
      </section>

      <script>
        class BidiShadowCard extends HTMLElement {
          constructor() {
            super();
            const root = this.attachShadow({ mode: 'open' });
            root.innerHTML = \`
              <style>
                .box { display: flex; gap: 0.5rem; align-items: center; padding: 0.65rem; border: 1px solid #94a3b8; border-radius: 8px; }
                button { padding: 0.35rem 0.7rem; }
              </style>
              <div class="box">
                <label>Shadow note <input id="shadow-input" type="text" /></label>
                <button type="button" id="shadow-btn">Save shadow</button>
                <output id="shadow-out" role="status" aria-label="Shadow output">empty</output>
              </div>
            \`;
            const input = root.getElementById('shadow-input');
            const out = root.getElementById('shadow-out');
            root.getElementById('shadow-btn').addEventListener('click', () => {
              out.textContent = input.value || 'saved';
            });
          }
        }

        class BidiDisabledHost extends HTMLElement {
          constructor() {
            super();
            const root = this.attachShadow({ mode: 'open' });
            root.innerHTML = '<button type="button" id="inner-disabled-btn">Shadow disabled action</button>';
          }
        }

        customElements.define('bidi-shadow-card', BidiShadowCard);
        customElements.define('bidi-disabled-host', BidiDisabledHost);
      </script>
    `,
  };
}

export function renderInnerFrame() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Inner Frame</title>
  <style>body { font-family: system-ui, sans-serif; margin: 0.75rem; }</style>
</head>
<body>
  <h2>Inner Frame Content</h2>
  <div>
    <label>Frame note <input id="frame-input" type="text" /></label>
    <button type="button" id="frame-submit">Apply inner</button>
    <output id="frame-status" role="status" aria-label="Inner frame status">ready</output>
  </div>
  <iframe id="nested-frame" title="Nested frame" src="/frames/nested" style="margin-top: 0.75rem; width: 100%; height: 110px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>
  <script>
    document.getElementById('frame-submit').addEventListener('click', () => {
      const value = document.getElementById('frame-input').value;
      document.getElementById('frame-status').textContent = 'inner:' + value;
    });
  </script>
</body>
</html>`;
}

export function renderNestedFrame() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Nested Frame</title>
  <style>body { font-family: system-ui, sans-serif; margin: 0.5rem; }</style>
</head>
<body>
  <button type="button" id="nested-btn">Deep action</button>
  <output id="nested-status" role="status" aria-label="Nested frame status">idle</output>
  <script>
    document.getElementById('nested-btn').addEventListener('click', () => {
      document.getElementById('nested-status').textContent = 'deep-clicked';
    });
  </script>
</body>
</html>`;
}

export function renderCrossOriginFrame() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Cross-Origin Frame</title>
  <style>body { font-family: system-ui, sans-serif; margin: 0.75rem; background: #fffbeb; }</style>
</head>
<body>
  <h2>Cross-Origin Document</h2>
  <label>Cross input <input id="cross-input" type="text" /></label>
  <button type="button" id="cross-btn">Cross submit</button>
  <output id="cross-status" role="status" aria-label="Cross-origin status">waiting</output>
  <script>
    document.getElementById('cross-btn').addEventListener('click', () => {
      const value = document.getElementById('cross-input').value;
      document.getElementById('cross-status').textContent = 'cross:' + value;
    });
  </script>
</body>
</html>`;
}
