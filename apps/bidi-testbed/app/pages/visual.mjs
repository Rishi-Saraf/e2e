/** Viewport resizing, full-page screenshots, password masking, and event streams. */

export function renderVisual() {
  return {
    title: 'Visual · BiDi Testbed',
    head: `
      <style>
        .viewport-banner {
          padding: 0.75rem 1rem;
          border-radius: 8px;
          font-weight: 600;
          color: #fff;
          background: #1d4ed8;
        }
        @media (max-width: 700px) {
          .viewport-banner { background: #b45309; }
        }
        .color-band {
          height: 280px;
          border-radius: 10px;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #fff;
          font-weight: 700;
          font-size: 1.2rem;
          margin-bottom: 1rem;
        }
        .mask-stage {
          background: #00ff00;
          padding: 20px;
          border-radius: 8px;
          display: inline-block;
        }
        .mask-stage input[type="password"] {
          width: 240px;
          height: 44px;
          background: #ff0000;
          color: #ffffff;
          border: none;
          font-size: 16px;
        }
      </style>
    `,
    body: `
      <h1>Viewport, Screenshots &amp; Masking</h1>
      <p class="lead">Exercises <code>setViewport</code>, viewport/full-page/clipped screenshots, password field pixel masking, and console/network events.</p>

      <section class="card">
        <h2>Responsive viewport</h2>
        <div class="viewport-banner" id="viewport-banner">
          Breakpoint: <span id="viewport-label">desktop</span>
          (<span id="viewport-size">0x0</span>)
        </div>
      </section>

      <section class="card">
        <h2>Console &amp; network diagnostics</h2>
        <div class="row">
          <button type="button" id="emit-console-error">Emit console error</button>
          <button type="button" id="emit-fetch-500">Trigger 500 fetch</button>
          <output id="diag-status" role="status" aria-label="Diagnostic status">idle</output>
        </div>
      </section>

      <section class="card">
        <h2>Password masking targets</h2>
        <div class="row">
          <div class="mask-stage">
            <label style="color: #000; font-weight: 600;">Top secret
              <input id="visual-password" type="password" value="never-show-this" />
            </label>
          </div>
        </div>
        <iframe id="mask-frame" title="Password iframe" src="/visual/password-frame" style="width: 360px; height: 110px; border: 1px solid var(--border); border-radius: 8px;"></iframe>
      </section>
      <section class="card">
        <h2>Full-page bands</h2>
        <div class="color-band" style="background: #dc2626;" data-testid="band-red">Band 1 · Red</div>
        <div class="color-band" style="background: #16a34a;" data-testid="band-green">Band 2 · Green</div>
        <div class="color-band" style="background: #2563eb;" data-testid="band-blue">Band 3 · Blue</div>
      </section>

      <script>
        function updateViewport() {
          const w = window.innerWidth;
          const h = window.innerHeight;
          document.getElementById('viewport-size').textContent = w + 'x' + h;
          document.getElementById('viewport-label').textContent = w <= 700 ? 'compact' : 'desktop';
        }
        window.addEventListener('resize', updateViewport);
        updateViewport();

        document.getElementById('emit-console-error').addEventListener('click', () => {
          console.error('bidi-testbed diagnostic error');
          document.getElementById('diag-status').textContent = 'logged';
        });

        document.getElementById('emit-fetch-500').addEventListener('click', async () => {
          const response = await fetch('/api/error-500');
          document.getElementById('diag-status').textContent = 'status:' + response.status;
        });
      </script>
    `,
  };
}

export function renderPasswordFrame() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Password Frame</title>
  <style>
    body { margin: 12px; font-family: system-ui, sans-serif; background: #00ff00; }
    input[type="password"] { width: 220px; height: 40px; background: #ff0000; color: #fff; border: none; }
  </style>
</head>
<body>
  <label>Frame secret <input id="frame-password" type="password" value="iframe-secret" /></label>
</body>
</html>`;
}
