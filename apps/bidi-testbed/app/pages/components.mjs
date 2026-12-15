/** Advanced Shadow DOM, slots, closed shadow roots, iframes (below fold, srcdoc, dynamic, iframe-in-shadow, shadow-in-iframe), and DnD edge cases. */

import { escapeHtml } from '../layout.mjs';

export function renderComponents({ crossOrigin }) {
  const crossBelowUrl = `${crossOrigin}/frames/cross`;
  const crossDndUrl = `${crossOrigin}/frames/cross-dnd`;
  return {
    title: 'Components & Frames · BiDi Testbed',
    head: `
      <style>
        .overlay-stage {
          position: relative;
          display: inline-block;
          padding: 0.75rem;
          border: 1px solid #cbd5e1;
          border-radius: 8px;
        }
        .light-overlay {
          position: absolute;
          inset: 0;
          background: rgba(15, 23, 42, 0.72);
          color: #ffffff;
          display: flex;
          align-items: center;
          justify-content: center;
          border-radius: 8px;
          z-index: 20;
        }
        .light-overlay[hidden] {
          display: none;
        }
        .sortable-card {
          display: inline-flex;
          align-items: center;
          gap: 0.5rem;
          padding: 0.6rem 0.9rem;
          border: 1px solid #93c5fd;
          background: #eff6ff;
          border-radius: 8px;
          cursor: grab;
          user-select: none;
        }
        .drop-target {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 180px;
          min-height: 64px;
          border: 2px dashed #64748b;
          border-radius: 8px;
          padding: 0.5rem 1rem;
        }
      </style>
    `,
    body: `
      <h1>Components, Shadow DOM &amp; Advanced Frames</h1>

      <section class="panel" id="shadow-occlusion-section">
        <h2>Light DOM Overlay Covering Shadow DOM Control</h2>
        <div class="overlay-stage">
          <div id="covered-shadow-host"></div>
          <div id="light-dom-shield" class="light-overlay">Light DOM Overlay</div>
        </div>
        <div class="row" style="margin-top: 0.5rem;">
          <button type="button" id="toggle-light-shield">Toggle light shield</button>
          <output id="covered-shadow-status" role="status" aria-label="Covered shadow status">untouched</output>
        </div>
      </section>

      <section class="panel" id="closed-nested-shadow-section">
        <h2>Closed Shadow DOM, Nested Shadow DOM &amp; delegatesFocus</h2>
        <div id="closed-shadow-host"></div>
        <div id="nested-shadow-host" style="margin-top: 0.75rem;"></div>
        <div id="delegates-focus-host" data-testid="delegates-focus-host" style="margin-top: 0.75rem;"></div>
        <div id="shadow-ce-host" style="margin-top: 0.75rem;"></div>
      </section>

      <section class="panel" id="slotted-scroll-section">
        <h2>Slotted Items Inside Shadow Scrollable Container</h2>
        <div id="slotted-scroll-host">
          <div id="slotted-items-list"></div>
        </div>
        <output id="slotted-scroll-status" role="status" aria-label="Slotted scroll status">idle</output>
      </section>

      <section class="panel" id="dnd-edge-section">
        <h2>Pointer Drag Card with Default-Draggable Link/Image &amp; HTML5 DnD in Iframe</h2>
        <div class="row">
          <div id="pointer-link-card" data-testid="pointer-link-card" class="sortable-card">
            <a href="#card-link" id="card-inner-link">Card with link</a>
          </div>
          <div id="pointer-img-card" data-testid="pointer-img-card" class="sortable-card">
            <img id="card-inner-img" alt="Card thumbnail" width="48" height="24" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="display:block;background:#93c5fd;" />
          </div>
          <a href="#direct-link" id="direct-pointer-link" data-testid="direct-pointer-link" class="sortable-card">Direct link card</a>
          <img id="direct-pointer-img" data-testid="direct-pointer-img" alt="Direct image card" width="72" height="32" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" style="display:inline-block;background:#86efac;border-radius:6px;" />
          <a href="#plain-nav" id="plain-nav-link" data-testid="plain-nav-link" style="display:inline-flex;align-items:center;gap:12px;padding:0 2px;"><span data-testid="plain-nav-link-target">Plain link</span><span data-testid="plain-nav-link-1px" style="margin-left:1px;">1px</span><span data-testid="plain-nav-link-far" style="margin-left:20px;">far</span></a>
          <div id="pointer-link-drop" aria-label="Pointer link drop zone" class="drop-target">Drop card here</div>
          <output id="pointer-link-status" role="status" aria-label="Pointer link drag status">idle</output>
        </div>
        <div class="row" style="margin-top: 0.75rem;">
          <div id="outer-draggable-card" draggable="true" style="padding: 0.4rem; border: 1px solid #94a3b8; border-radius: 6px;">
            <div id="nested-offscreen-wrap" data-testid="nested-offscreen-wrap" style="padding: 0.25rem;">
              <div id="inner-draggable-card" draggable="true" class="sortable-card">Inner explicit card</div>
            </div>
          </div>
          <output id="nested-offscreen-status" role="status" aria-label="Nested offscreen drag status">idle</output>
        </div>
        <div style="margin-top: 0.75rem;">
          <iframe id="iframe-dnd" title="Iframe HTML5 DnD" src="/frames/dnd" style="width: 100%; height: 150px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>
        </div>
        <div style="margin-top: 0.75rem;">
          <iframe id="cross-iframe-dnd" title="Cross-origin HTML5 DnD" src="${escapeHtml(crossDndUrl)}" style="width: 100%; height: 150px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>
        </div>
      </section>

      <section class="panel" id="dynamic-frames-section">
        <h2>srcdoc, Dynamic &amp; Shadow-Hosted Iframes</h2>
        <iframe
          id="srcdoc-frame"
          title="Srcdoc frame"
          srcdoc="<!doctype html><html><body><label>Srcdoc input <input id='sd-in' type='text' /></label><button type='button' id='sd-btn'>Srcdoc apply</button><output id='sd-out' role='status' aria-label='Srcdoc status'>idle</output><script>document.getElementById('sd-btn').addEventListener('click',()=>{document.getElementById('sd-out').textContent='sd:'+document.getElementById('sd-in').value;});</script></body></html>"
          style="width: 100%; height: 90px; border: 1px solid #cbd5e1; border-radius: 6px;"
        ></iframe>

        <div class="row" style="margin-top: 0.75rem;">
          <button type="button" id="mount-dynamic-frame">Mount dynamic iframe</button>
          <button type="button" id="navigate-dynamic-frame">Navigate dynamic iframe</button>
          <output id="dynamic-frame-status" role="status" aria-label="Dynamic frame status">idle</output>
        </div>
        <div id="dynamic-frame-slot" style="margin-top: 0.5rem;"></div>

        <div id="iframe-in-shadow-host" style="margin-top: 0.75rem;"></div>
        <iframe id="shadow-in-iframe" title="Shadow in iframe" src="/frames/shadow-inner" style="margin-top: 0.75rem; width: 100%; height: 100px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>
      </section>

      <div style="height: 1100px; display: flex; align-items: center; justify-content: center; border: 1px dashed #cbd5e1; border-radius: 8px; margin: 1rem 0; color: #64748b;">
        Spacer pushing cross-origin iframe far below the fold
      </div>
        <iframe
          id="tall-child-frame"
          title="Tall child frame"
          srcdoc="<!doctype html><html><body style='margin:0;overflow:hidden;'><button type='button' id='tall-frame-btn' style='display:block;width:100%;height:420px;'>Tall frame button</button><output id='tall-frame-out' role='status' aria-label='Tall frame status'>idle</output><script>document.getElementById('tall-frame-btn').addEventListener('click',()=>{document.getElementById('tall-frame-out').textContent='tall-clicked';});</script></body></html>"
          style="margin-top: 0.75rem; width: 100%; height: 110px; border: 1px solid #cbd5e1; border-radius: 6px;"
        ></iframe>

      <section class="panel" id="below-fold-cross-section">
        <h2>Below-the-Fold Cross-Origin Iframe</h2>
        <div id="offscreen-html-drop" data-testid="offscreen-html-drop" class="drop-target" style="margin-bottom: 0.75rem;">Offscreen HTML drop zone</div>
        <div id="offscreen-pointer-drop" data-testid="offscreen-pointer-drop" class="drop-target" style="margin-bottom: 0.75rem;">Offscreen pointer drop zone</div>
        <iframe
          id="cross-below-fold"
          title="Below fold cross-origin frame"
          src="${escapeHtml(crossBelowUrl)}"
          style="width: 100%; height: 140px; border: 1px solid #cbd5e1; border-radius: 6px;"
        ></iframe>
      </section>

      <script>
        // 1. Light DOM overlay covering Shadow DOM button
        const coveredHost = document.getElementById('covered-shadow-host');
        const coveredShadow = coveredHost.attachShadow({ mode: 'open' });
        coveredShadow.innerHTML = '<button type="button" id="shadow-covered-btn">Covered shadow button</button>';
        coveredShadow.getElementById('shadow-covered-btn').addEventListener('click', () => {
          document.getElementById('covered-shadow-status').textContent = 'shadow-clicked';
        });
        const shield = document.getElementById('light-dom-shield');
        shield.addEventListener('click', () => {
          document.getElementById('covered-shadow-status').textContent = 'shield-clicked';
        });
        document.getElementById('toggle-light-shield').addEventListener('click', () => {
          shield.hidden = !shield.hidden;
        });

        // 2. Closed Shadow DOM
        const closedHost = document.getElementById('closed-shadow-host');
        const closedRoot = closedHost.attachShadow({ mode: 'closed' });
        closedRoot.innerHTML = '<label>Closed shadow input <input id="closed-in" type="text" /></label> <button type="button" id="closed-btn">Closed save</button> <output id="closed-out" role="status" aria-label="Closed shadow status">idle</output>';
        closedRoot.getElementById('closed-btn').addEventListener('click', () => {
          closedRoot.getElementById('closed-out').textContent = 'closed:' + closedRoot.getElementById('closed-in').value;
        });

        // 3. Nested Shadow DOM
        const nestedOuterHost = document.getElementById('nested-shadow-host');
        const outerShadow = nestedOuterHost.attachShadow({ mode: 'open' });
        outerShadow.innerHTML = '<div id="inner-host"></div>';
        const innerShadow = outerShadow.getElementById('inner-host').attachShadow({ mode: 'open' });
        innerShadow.innerHTML = '<button type="button" id="deep-shadow-btn">Nested shadow button</button> <output id="deep-shadow-out" role="status" aria-label="Nested shadow status">idle</output>';
        innerShadow.getElementById('deep-shadow-btn').addEventListener('click', () => {
          innerShadow.getElementById('deep-shadow-out').textContent = 'nested-clicked';
        });

        // 4. delegatesFocus Shadow DOM
        const dfHost = document.getElementById('delegates-focus-host');
        const dfShadow = dfHost.attachShadow({ mode: 'open', delegatesFocus: true });
        dfShadow.innerHTML = '<label>Delegated input <input id="df-in" type="text" /></label>';

        // 5. Shadow DOM contenteditable
        const sceHost = document.getElementById('shadow-ce-host');
        const sceShadow = sceHost.attachShadow({ mode: 'open' });
        sceShadow.innerHTML = '<div id="shadow-ce" contenteditable="true" role="textbox" aria-label="Shadow editor" style="border: 1px solid #cbd5e1; padding: 0.4rem; min-height: 2rem;">initial shadow text</div>';

        // 6. Slotted items inside Shadow scrollable container
        const slottedList = document.getElementById('slotted-items-list');
        for (let i = 1; i <= 25; i += 1) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.id = 'slotted-btn-' + i;
          btn.textContent = 'Slotted item ' + i;
          btn.style.display = 'block';
          btn.style.margin = '0.35rem 0';
          btn.addEventListener('click', () => {
            document.getElementById('slotted-scroll-status').textContent = 'slotted-' + i;
          });
          slottedList.appendChild(btn);
        }
        const scrollHost = document.getElementById('slotted-scroll-host');
        const scrollShadow = scrollHost.attachShadow({ mode: 'open' });
        scrollShadow.innerHTML = '<div id="shadow-scroller" style="height: 140px; overflow-y: auto; border: 1px solid #94a3b8; padding: 0.5rem; border-radius: 6px;"><slot></slot></div>';

        // 7. Pointer-driven sortable cards containing/being default-draggable <a href> and <img>
        let activePointerCard = null;
        const linkDrop = document.getElementById('pointer-link-drop');
        const linkStatus = document.getElementById('pointer-link-status');
        document.getElementById('card-inner-link').addEventListener('click', (e) => e.preventDefault());
        document.getElementById('direct-pointer-link').addEventListener('click', (e) => e.preventDefault());
        const wirePointerCard = (id, label) => {
          const el = document.getElementById(id);
          el.addEventListener('mousedown', (e) => e.preventDefault());
          el.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            activePointerCard = label;
            linkStatus.textContent = 'dragging:' + label;
          });
        };
        wirePointerCard('pointer-link-card', 'pointer-link-card');
        wirePointerCard('pointer-img-card', 'pointer-img-card');
        wirePointerCard('direct-pointer-link', 'direct-pointer-link');
        wirePointerCard('direct-pointer-img', 'direct-pointer-img');
        window.addEventListener('pointercancel', () => {
          if (activePointerCard !== null) {
            activePointerCard = null;
            linkStatus.textContent = 'cancelled';
          }
        });
        window.addEventListener('pointerup', (e) => {
          if (activePointerCard === null) return;
          const label = activePointerCard;
          activePointerCard = null;
          const r = linkDrop.getBoundingClientRect();
          const offR = document.getElementById('offscreen-pointer-drop').getBoundingClientRect();
          if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
            linkStatus.textContent = 'dropped-' + label;
          } else if (e.clientX >= offR.left && e.clientX <= offR.right && e.clientY >= offR.top && e.clientY <= offR.bottom) {
            linkStatus.textContent = 'dropped-offscreen-' + label;
          } else {
            linkStatus.textContent = 'missed-' + label;
          }
        });

        // 7b. Nested explicit draggable="true" child inside wrapper inside outer draggable card, dropped offscreen
        const nestedStatus = document.getElementById('nested-offscreen-status');
        document.getElementById('outer-draggable-card').addEventListener('dragstart', (e) => {
          if (e.target === e.currentTarget) e.dataTransfer.setData('text/plain', 'outer-card');
        });
        document.getElementById('inner-draggable-card').addEventListener('dragstart', (e) => {
          e.stopPropagation();
          e.dataTransfer.setData('text/plain', 'inner-card');
        });
        const offscreenDrop = document.getElementById('offscreen-html-drop');
        offscreenDrop.addEventListener('dragover', (e) => e.preventDefault());
        offscreenDrop.addEventListener('drop', (e) => {
          e.preventDefault();
          nestedStatus.textContent = 'dropped:' + e.dataTransfer.getData('text/plain');
        });

        // 8. Dynamic iframe mount & navigate
        const dynamicFrameStatus = document.getElementById('dynamic-frame-status');
        document.getElementById('mount-dynamic-frame').addEventListener('click', () => {
          const slot = document.getElementById('dynamic-frame-slot');
          slot.textContent = '';
          const frame = document.createElement('iframe');
          frame.id = 'dynamic-frame';
          frame.title = 'Dynamic frame';
          frame.style.cssText = 'width: 100%; height: 95px; border: 1px solid #cbd5e1; border-radius: 6px;';
          frame.addEventListener('load', () => {
            dynamicFrameStatus.textContent = 'loaded:' + (frame.getAttribute('src')?.split('/').pop() ?? 'unknown');
          });
          frame.src = '/frames/nested';
          slot.appendChild(frame);
        });
        document.getElementById('navigate-dynamic-frame').addEventListener('click', () => {
          const frame = document.getElementById('dynamic-frame');
          if (frame) frame.src = '/frames/inner';
        });

        // 9. Iframe inside Shadow DOM
        const iisHost = document.getElementById('iframe-in-shadow-host');
        const iisShadow = iisHost.attachShadow({ mode: 'open' });
        iisShadow.innerHTML = '<iframe id="shadow-hosted-frame" title="Shadow hosted frame" src="/frames/nested" style="width: 100%; height: 95px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>';
      </script>
    `,
  };
}

export function renderDndFrame(label = 'Same-origin') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(label)} DnD Frame</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0.75rem; display: flex; gap: 1rem; align-items: center; }
    .drag-chip { padding: 0.5rem 0.9rem; background: #dbeafe; border: 1px solid #2563eb; border-radius: 6px; cursor: grab; }
    .drop-box { padding: 0.75rem 1.25rem; border: 2px dashed #64748b; border-radius: 6px; }
  </style>
</head>
<body>
  <div id="frame-drag-card" class="drag-chip" draggable="true" data-testid="frame-drag-card">${escapeHtml(label)} card</div>
  <div id="frame-drop-zone" class="drop-box" aria-label="Frame drop zone">Drop here</div>
  <output id="frame-dnd-status" role="status" aria-label="Frame DnD status">idle</output>
  <script>
    const card = document.getElementById('frame-drag-card');
    const zone = document.getElementById('frame-drop-zone');
    const out = document.getElementById('frame-dnd-status');
    card.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData('text/plain', 'frame-item');
    });
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      out.textContent = 'dropped:' + (e.dataTransfer?.getData('text/plain') || 'unknown');
    });
  </script>
</body>
</html>`;
}

export function renderShadowInIframe() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Shadow in Iframe</title>
  <style>body { font-family: system-ui, sans-serif; margin: 0.5rem; }</style>
</head>
<body>
  <div id="inner-shadow-host"></div>
  <script>
    const root = document.getElementById('inner-shadow-host').attachShadow({ mode: 'open' });
    root.innerHTML = '<button type="button" id="sii-btn">Shadow inside iframe</button> <output id="sii-out" role="status" aria-label="Shadow in iframe status">idle</output>';
    root.getElementById('sii-btn').addEventListener('click', () => {
      root.getElementById('sii-out').textContent = 'sii-clicked';
    });
  </script>
</body>
</html>`;
}
