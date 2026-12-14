import { escapeHtml } from '../layout.mjs';

/** Tabs, popups, window.opener communication, and multi-screen surface. */

export function renderTabs() {
  return {
    title: 'Tabs · BiDi Testbed',
    body: `
      <h1>Tabs &amp; Popups</h1>
      <p class="lead">Exercises <code>context.screens()</code>, <code>newScreen()</code>, <code>waitForScreen()</code>, popup activation, and background-tab actions.</p>

      <section class="card">
        <h2>Open tabs</h2>
        <div class="row">
          <button type="button" id="open-popup">Open popup</button>
          <button type="button" id="open-delayed-popup">Open delayed popup (180ms)</button>
          <a href="/tabs/popup?via=link" target="_blank" rel="opener">Open link in new tab</a>
        </div>
        <div class="row">
          <span>Opener status:</span>
          <output id="opener-status" role="status" aria-label="Opener status">unconfirmed</output>
        </div>
        <div class="row">
          <button type="button" id="main-tab-action">Main tab ping</button>
          <output id="main-tab-ping" role="status" aria-label="Main tab ping">0</output>
        </div>
      </section>

      <script>
        let pings = 0;
        document.getElementById('main-tab-action').addEventListener('click', () => {
          pings += 1;
          document.getElementById('main-tab-ping').textContent = String(pings);
        });

        document.getElementById('open-popup').addEventListener('click', () => {
          window.open('/tabs/popup?via=button', 'bidi-popup');
        });

        document.getElementById('open-delayed-popup').addEventListener('click', () => {
          setTimeout(() => {
            window.open('/tabs/popup?via=delayed', 'bidi-delayed-popup');
          }, 180);
        });

        window.addEventListener('storage', (event) => {
          if (event.key === 'bidi.popupMessage' && event.newValue) {
            document.getElementById('opener-status').textContent = 'storage:' + event.newValue;
          }
        });
      </script>
    `,
  };
}

export function renderPopup({ url }) {
  const via = url.searchParams.get('via') ?? 'direct';
  return {
    title: 'Popup Receipt · BiDi Testbed',
    body: `
      <h1>Popup Receipt</h1>
      <section class="card">
        <div class="row">
          <span>Opened via:</span>
          <output id="popup-via" role="status" aria-label="Popup source">${escapeHtml(via)}</output>
        </div>
        <div class="row">
          <label>Receipt note <input id="receipt-note" type="text" /></label>
          <button type="button" id="confirm-receipt">Confirm receipt</button>
          <button type="button" id="broadcast-storage">Broadcast via storage</button>
          <button type="button" id="self-close">Close popup</button>
        </div>
      </section>
      <script>
        document.getElementById('confirm-receipt').addEventListener('click', () => {
          const note = document.getElementById('receipt-note').value;
          if (window.opener && !window.opener.closed) {
            const target = window.opener.document.getElementById('opener-status');
            if (target) target.textContent = 'confirmed:' + note;
          }
        });

        document.getElementById('broadcast-storage').addEventListener('click', () => {
          const note = document.getElementById('receipt-note').value;
          localStorage.setItem('bidi.popupMessage', note + '-' + Date.now());
        });

        document.getElementById('self-close').addEventListener('click', () => {
          window.close();
        });
      </script>
    `,
  };
}
