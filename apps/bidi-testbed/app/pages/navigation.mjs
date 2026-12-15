/** Navigation, history, URL/title/class matchers, and evaluate surface. */

import { escapeHtml } from '../layout.mjs';

export function renderNavigation({ url }) {
  const step = url.searchParams.get('step') ?? 'start';
  const from = url.searchParams.get('from') ?? 'direct';

  return {
    title: `Navigation · ${step}`,
    body: `
      <h1>Navigation &amp; History</h1>
      <p class="lead">Exercises <code>goto</code>, <code>reload</code>, <code>back</code>, <code>forward</code>, <code>waitForURL</code>, <code>evaluate</code>, and browser matchers.</p>

      <section class="card">
        <h2>Current state</h2>
        <div class="row">
          <span>Step:</span>
          <output id="nav-step" role="status" aria-label="Navigation step">${escapeHtml(step)}</output>
          <span>Source:</span>
          <output id="nav-source" role="status" aria-label="Navigation source">${escapeHtml(from)}</output>
          <span>Load token:</span>
          <output id="load-token" role="status" aria-label="Load token"></output>
        </div>
        <div class="row">
          <a href="/navigation?step=alpha">Go to Alpha</a>
          <a href="/navigation?step=beta">Go to Beta</a>
          <a href="/redirect">Server redirect</a>
          <a href="/slow">Slow page</a>
        </div>
      </section>

      <section class="card">
        <h2>SPA pushState &amp; delayed navigation</h2>
        <div class="row">
          <button type="button" id="push-route">Push /navigation/spa/42</button>
          <button type="button" id="delayed-nav">Delayed redirect (200ms)</button>
          <button type="button" id="change-title">Update title</button>
        </div>
      </section>

      <section class="card">
        <h2>Class matcher target</h2>
        <div class="row">
          <div id="status-badge" data-testid="status-badge" class="badge idle">Idle state</div>
          <button type="button" id="activate-badge">Activate badge</button>
          <button type="button" id="clear-badge-class">Remove class attribute</button>
        </div>
      </section>

      <script>
        const token = Math.random().toString(36).slice(2, 10);
        document.getElementById('load-token').textContent = token;
        window.__bidiTest = {
          token,
          add(a, b) { return a + b; },
          async delayedDouble(n) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            return n * 2;
          },
        };

        document.getElementById('push-route').addEventListener('click', () => {
          history.pushState({ step: 'spa-42' }, '', '/navigation/spa/42?mode=Preview');
          document.title = 'Navigation · SPA 42';
          document.getElementById('nav-step').textContent = 'spa-42';
        });

        document.getElementById('delayed-nav').addEventListener('click', () => {
          setTimeout(() => {
            location.assign('/navigation?step=arrived&from=timer');
          }, 200);
        });

        document.getElementById('change-title').addEventListener('click', () => {
          setTimeout(() => {
            document.title = 'Updated BiDi Title';
          }, 80);
        });

        document.getElementById('activate-badge').addEventListener('click', () => {
          setTimeout(() => {
            const badge = document.getElementById('status-badge');
            badge.className = 'badge active ready';
            badge.textContent = 'Active state';
          }, 80);
        });

        document.getElementById('clear-badge-class').addEventListener('click', () => {
          document.getElementById('status-badge').removeAttribute('class');
        });
      </script>
    `,
  };
}
