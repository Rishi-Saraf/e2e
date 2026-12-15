/** Auth, dashboard, and cookies/localStorage inspection pages. */

import { escapeHtml } from '../layout.mjs';

export function renderLogin({ failed = false }) {
  return {
    title: 'Login · BiDi Testbed',
    body: `
      <h1>Sign in</h1>
      <p class="lead">Uses an <code>HttpOnly</code> cookie set by the server and a <code>localStorage</code> theme preference set on submit.</p>
      ${failed ? '<p role="alert" style="color: var(--danger); font-weight: 600;">Invalid username or password.</p>' : ''}
      <form class="card" method="post" action="/login" id="login-form">
        <div class="row">
          <label>Username <input type="text" name="username" autocomplete="username" required /></label>
        </div>
        <div class="row">
          <label>Password <input type="password" name="password" autocomplete="current-password" required /></label>
        </div>
        <div class="row">
          <label>Theme
            <select name="theme" id="login-theme">
              <option value="ocean">Ocean</option>
              <option value="forest">Forest</option>
              <option value="ember">Ember</option>
            </select>
          </label>
        </div>
        <button type="submit" class="primary">Sign in</button>
      </form>
      <script>
        document.getElementById('login-form').addEventListener('submit', () => {
          const theme = document.getElementById('login-theme').value;
          localStorage.setItem('bidi.theme', theme);
          localStorage.setItem('bidi.signedInAt', 'persisted');
        });
      </script>
    `,
  };
}

export function renderDashboard({ user }) {
  return {
    title: 'Dashboard · BiDi Testbed',
    body: `
      <h1>Dashboard</h1>
      <section class="card">
        <div class="row">
          <span>Greeting:</span>
          <output id="greeting" role="status" aria-label="Greeting">Welcome, ${escapeHtml(user)}</output>
        </div>
        <div class="row">
          <span>Saved theme:</span>
          <output id="saved-theme" role="status" aria-label="Saved theme"></output>
        </div>
        <div class="row">
          <a href="/cookies">Inspect cookies</a>
          <a href="/logout">Sign out</a>
        </div>
      </section>
      <script>
        document.getElementById('saved-theme').textContent = localStorage.getItem('bidi.theme') ?? 'none';
      </script>
    `,
  };
}

export function renderCookies({ cookies }) {
  const cookieJson = JSON.stringify(cookies);
  return {
    title: 'Cookies & Storage · BiDi Testbed',
    body: `
      <h1>Cookies &amp; Storage</h1>
      <p class="lead">Inspects both server-received cookies (including <code>HttpOnly</code>) and client-side cookies / <code>localStorage</code>.</p>

      <section class="card">
        <h2>Server-received cookies</h2>
        <pre id="server-cookies" data-testid="server-cookies">${escapeHtml(cookieJson)}</pre>
        <h2>document.cookie</h2>
        <pre id="client-cookies" data-testid="client-cookies"></pre>
        <div class="row">
          <button type="button" id="set-client-cookie">Set client cookie</button>
          <button type="button" id="refresh-cookie-view">Refresh view</button>
        </div>
      </section>

      <section class="card">
        <h2>localStorage</h2>
        <div class="row">
          <label>Key <input type="text" id="storage-key" value="bidi.note" /></label>
          <label>Value <input type="text" id="storage-value" value="hello" /></label>
          <button type="button" id="save-storage">Save storage</button>
          <button type="button" id="clear-storage">Clear storage</button>
        </div>
        <pre id="storage-dump" data-testid="storage-dump"></pre>
      </section>

      <script>
        function refreshClientState() {
          document.getElementById('client-cookies').textContent = document.cookie || '(empty)';
          const entries = {};
          for (let i = 0; i < localStorage.length; i += 1) {
            const k = localStorage.key(i);
            if (k !== null) entries[k] = localStorage.getItem(k);
          }
          document.getElementById('storage-dump').textContent = JSON.stringify(entries);
        }

        document.getElementById('set-client-cookie').addEventListener('click', () => {
          document.cookie = 'client_flag=active; Path=/';
          refreshClientState();
        });

        document.getElementById('refresh-cookie-view').addEventListener('click', async () => {
          const response = await fetch('/api/cookies');
          const data = await response.json();
          document.getElementById('server-cookies').textContent = JSON.stringify(data);
          refreshClientState();
        });

        document.getElementById('save-storage').addEventListener('click', () => {
          const key = document.getElementById('storage-key').value;
          const value = document.getElementById('storage-value').value;
          if (key) localStorage.setItem(key, value);
          refreshClientState();
        });

        document.getElementById('clear-storage').addEventListener('click', () => {
          localStorage.clear();
          refreshClientState();
        });

        refreshClientState();
      </script>
    `,
  };
}
