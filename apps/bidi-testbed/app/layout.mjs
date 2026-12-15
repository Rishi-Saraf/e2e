/** Shared document shell for the BiDi testbed web app. */

/** Escape dynamic text before interpolating into HTML. */
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const NAV_LINKS = [
  { path: '/', label: 'Home' },
  { path: '/navigation', label: 'Navigation' },
  { path: '/login', label: 'Login' },
  { path: '/cookies', label: 'Cookies' },
  { path: '/controls', label: 'Controls' },
  { path: '/interactions', label: 'Interactions' },
  { path: '/keyboard', label: 'Keyboard' },
  { path: '/frames', label: 'Frames' },
  { path: '/tabs', label: 'Tabs' },
  { path: '/dialogs', label: 'Dialogs' },
  { path: '/visual', label: 'Visual' },
  { path: '/app-patterns', label: 'App Patterns' },
  { path: '/forms', label: 'Forms' },
  { path: '/components', label: 'Components' },
  { path: '/spa-and-session', label: 'SPA & Session' },
];

/** Render one page inside the shared layout. */
export function layout({ title, body, activePath = '/', head = '' }) {
  const nav = NAV_LINKS.map(({ path, label }) => {
    const current = path === activePath ? ' aria-current="page"' : '';
    return `<a href="${path}"${current}>${label}</a>`;
  }).join('\n      ');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #cbd5e1;
      --text: #0f172a;
      --muted: #475569;
      --accent: #2563eb;
      --accent-soft: #dbeafe;
      --ok: #15803d;
      --warn: #b45309;
      --danger: #b91c1c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header.site-header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 0.75rem 1.5rem;
    }
    nav[aria-label="Main"] {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem 0.5rem;
      align-items: center;
      max-width: 1200px;
      margin: 0 auto;
    }
    nav[aria-label="Main"] a {
      color: var(--muted);
      text-decoration: none;
      font-size: 0.85rem;
      padding: 0.2rem 0.4rem;
      border-radius: 6px;
      white-space: nowrap;
    }
    nav[aria-label="Main"] a:hover { background: var(--accent-soft); color: var(--accent); }
    nav[aria-label="Main"] a[aria-current="page"] {
      background: var(--accent);
      color: #ffffff;
      font-weight: 600;
    }
    main {
      max-width: 1040px;
      margin: 1.5rem auto 3rem;
      padding: 0 1.5rem;
    }
    h1 { margin: 0 0 0.5rem; font-size: 1.65rem; }
    h2 { margin: 0 0 0.75rem; font-size: 1.15rem; }
    p.lead { margin: 0 0 1.25rem; color: var(--muted); }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 1rem;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.15rem;
      margin-bottom: 1rem;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
      margin-bottom: 0.65rem;
    }
    label { display: inline-flex; align-items: center; gap: 0.4rem; }
    input[type="text"], input[type="password"], input[type="email"], select, textarea {
      font: inherit;
      padding: 0.4rem 0.55rem;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: #fff;
      color: var(--text);
    }
    button, .btn {
      font: inherit;
      padding: 0.42rem 0.85rem;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      cursor: pointer;
    }
    button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover:not(:disabled) { color: #fff; filter: brightness(0.95); }
    output, [role="status"] {
      display: inline-block;
      padding: 0.2rem 0.55rem;
      border-radius: 6px;
      background: #f1f5f9;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.85rem;
    }
    [hidden] { display: none !important; }
    pre {
      background: #0f172a;
      color: #e2e8f0;
      padding: 0.75rem;
      border-radius: 8px;
      overflow-x: auto;
      font-size: 0.82rem;
    }
  </style>
  ${head}
</head>
<body>
  <header class="site-header">
    <nav aria-label="Main">
      ${nav}
    </nav>
  </header>
  <main>
    ${body}
  </main>
</body>
</html>`;
}
