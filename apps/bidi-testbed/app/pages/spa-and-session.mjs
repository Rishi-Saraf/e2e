/** SPA history traversal (pushState/replaceState/hashchange), dialogs in iframes/popups/onload, and Shadow password masking. */

import { escapeHtml } from '../layout.mjs';

export function renderSpaAndSession({ crossOrigin }) {
  const crossDialogUrl = `${crossOrigin}/frames/cross-dialog`;
  return {
    title: 'SPA, Dialogs & Sessions · BiDi Testbed',
    body: `
      <h1>SPA History, Dialogs &amp; Sessions</h1>

      <section class="panel" id="spa-history-section">
        <h2>SPA History (pushState, replaceState, hashchange)</h2>
        <div class="row">
          <button type="button" id="spa-push-1">Go view 1</button>
          <button type="button" id="spa-push-2">Go view 2</button>
          <button type="button" id="spa-replace">Replace view</button>
          <a href="#section-alpha" id="hash-alpha">Hash alpha</a>
          <a href="#section-beta" id="hash-beta">Hash beta</a>
        </div>
        <output id="spa-view" role="status" aria-label="SPA view">root</output>
        <output id="spa-popstate-count" role="status" aria-label="Popstate count">0</output>
      </section>

      <section class="panel" id="iframe-dialogs-section">
        <h2>Dialogs from Same-Origin Iframe, Cross-Origin Iframe &amp; Popup</h2>
        <div class="row">
          <button type="button" id="open-popup-dialog">Open dialog popup</button>
          <output id="popup-dialog-status" role="status" aria-label="Popup dialog status">idle</output>
        </div>
        <div class="row" style="margin-top: 0.75rem;">
          <iframe id="same-dialog-frame" title="Same-origin dialog frame" src="/frames/dialog" style="flex: 1; height: 90px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>
          <iframe id="cross-dialog-frame" title="Cross-origin dialog frame" src="${escapeHtml(crossDialogUrl)}" style="flex: 1; height: 90px; border: 1px solid #cbd5e1; border-radius: 6px;"></iframe>
        </div>
      </section>

      <section class="panel" id="shadow-password-section">
        <h2>Password Fields Inside Open &amp; Closed Shadow DOM</h2>
        <div id="open-pw-shadow"></div>
        <div id="closed-pw-shadow" style="margin-top: 0.5rem;"></div>
      </section>

      <div style="height: 1100px; display: flex; align-items: flex-end; padding: 1rem; border: 1px dashed #cbd5e1; border-radius: 8px; margin-top: 1rem;">
        <div id="bottom-marker" data-testid="bottom-marker" style="padding: 1rem; background: #16a34a; color: #ffffff; border-radius: 6px;">
          Bottom of SPA page
        </div>
      </div>

      <script>
        // --- SPA history ---
        let popCount = 0;
        const spaView = document.getElementById('spa-view');
        const popOut = document.getElementById('spa-popstate-count');
        const syncView = () => {
          const path = location.pathname;
          const hash = location.hash;
          spaView.textContent = (path.split('/').pop() || 'root') + (hash || '');
        };
        syncView();
        window.addEventListener('popstate', () => {
          popCount += 1;
          popOut.textContent = String(popCount);
          syncView();
        });
        window.addEventListener('hashchange', syncView);
        document.getElementById('spa-push-1').addEventListener('click', () => {
          history.pushState({ view: 'view-1' }, '', '/spa-and-session/view-1');
          syncView();
        });
        document.getElementById('spa-push-2').addEventListener('click', () => {
          history.pushState({ view: 'view-2' }, '', '/spa-and-session/view-2');
          syncView();
        });
        document.getElementById('spa-replace').addEventListener('click', () => {
          history.replaceState({ view: 'replaced' }, '', '/spa-and-session/replaced');
          syncView();
        });

        // --- Popup dialog trigger ---
        document.getElementById('open-popup-dialog').addEventListener('click', () => {
          window.open('/tabs/popup-dialog', '_blank');
        });
        window.__setPopupDialogResult = (msg) => {
          document.getElementById('popup-dialog-status').textContent = msg;
        };

        // --- Open & Closed Shadow DOM password fields ---
        const openPw = document.getElementById('open-pw-shadow').attachShadow({ mode: 'open' });
        openPw.innerHTML = '<label>Open shadow secret <input id="open-pw-in" type="password" value="open-secret-123" style="width: 240px; height: 34px; background: #ffffff; color: #ff0000;" /></label>';

        const closedPw = document.getElementById('closed-pw-shadow').attachShadow({ mode: 'closed' });
        closedPw.innerHTML = '<label>Closed shadow secret <input id="closed-pw-in" type="password" value="closed-secret-456" style="width: 240px; height: 34px; background: #ffffff; color: #ff0000;" /></label>';
      </script>
    `,
  };
}

export function renderDialogFrame(label = 'Same-origin') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(label)} Dialog Frame</title>
  <style>body { font-family: system-ui, sans-serif; margin: 0.5rem; display: flex; gap: 0.5rem; align-items: center; }</style>
</head>
<body>
  <button type="button" id="frame-confirm-btn">${escapeHtml(label)} confirm</button>
  <button type="button" id="frame-prompt-btn">${escapeHtml(label)} prompt</button>
  <output id="frame-dialog-out" role="status" aria-label="${escapeHtml(label)} dialog status">idle</output>
  <script>
    document.getElementById('frame-confirm-btn').addEventListener('click', () => {
      const ok = window.confirm('${escapeHtml(label)} confirm?');
      document.getElementById('frame-dialog-out').textContent = 'confirm:' + String(ok);
    });
    document.getElementById('frame-prompt-btn').addEventListener('click', () => {
      const val = window.prompt('${escapeHtml(label)} prompt?', 'def');
      document.getElementById('frame-dialog-out').textContent = 'prompt:' + (val === null ? 'null' : JSON.stringify(val));
    });
  </script>
</body>
</html>`;
}

export function renderOnloadDialogPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Onload Dialog · BiDi Testbed</title>
</head>
<body>
  <h1>Onload Dialog Page</h1>
  <output id="onload-dialog-result" role="status" aria-label="Onload dialog result">pending</output>
  <script>
    const answer = window.prompt('Enter token on load', 'boot');
    document.getElementById('onload-dialog-result').textContent = 'loaded:' + (answer === null ? 'null' : answer);
  </script>
</body>
</html>`;
}

export function renderPopupDialogPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Popup Dialog · BiDi Testbed</title>
</head>
<body>
  <h1>Popup Dialog</h1>
  <button type="button" id="popup-alert-btn">Popup confirm</button>
  <output id="popup-self-status" role="status" aria-label="Popup self status">idle</output>
  <script>
    document.getElementById('popup-alert-btn').addEventListener('click', () => {
      const ok = window.confirm('Confirm inside popup?');
      const res = 'popup-confirm:' + String(ok);
      document.getElementById('popup-self-status').textContent = res;
      if (window.opener && typeof window.opener.__setPopupDialogResult === 'function') {
        window.opener.__setPopupDialogResult(res);
      }
    });
  </script>
</body>
</html>`;
}
