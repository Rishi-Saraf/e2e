import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { PAYLOAD_PLACEHOLDER } from './src/payload.ts';

/**
 * 1x1 transparent GIF used to boot the inlined script when the page is
 * injected via `document.body.innerHTML` (GitHub's `embedded_html` pull
 * request artifact sandbox), where HTML5 leaves `<script>` elements inert but
 * still runs `onload` handlers under `script-src 'unsafe-inline'`.
 */
const PIXEL_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const INNER_HTML_BOOT =
  "var r=document.getElementById('root'),a=document.getElementById('e2e-app');" +
  "if(r&&!r.hasChildNodes()&&a){var s=document.createElement('script');s.textContent=a.textContent;document.body.appendChild(s);}";

/**
 * Rewrites the inlined module script into a single classic `<script id="e2e-app">`
 * at the end of `<body>`, carrying the payload placeholder right before the
 * IIFE app, followed by a hidden `<img>` bootstrapper for `innerHTML`-injected
 * sandboxes.
 *
 * GitHub's `embedded_html` PR artifact viewer (`viewscreen.githubusercontent.com`)
 * inserts the raw HTML via `document.body.innerHTML = content`, which applies
 * `<style>` tags but does not execute `<script>` elements. When opened directly
 * from disk (`file://`), `<script id="e2e-app">` runs synchronously and mounts
 * `#root` before the image loads, so the `onload` guard is a no-op; inside
 * `viewscreen`, `#root` is still empty so `onload` appends a live classic
 * `<script>` that mounts the app under `script-src 'unsafe-inline'`.
 */
function classicSingleFile(): Plugin {
  return {
    name: 'e2e-classic-singlefile',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const asset of Object.values(bundle)) {
          if (asset.type !== 'asset' || !asset.fileName.endsWith('.html') || typeof asset.source !== 'string') continue;
          let scriptBody = '';
          const withoutScripts = asset.source.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gu, (_match, body: string) => {
            if (body.trim() !== '') scriptBody += `${body};\n`;
            return '';
          });
          if (scriptBody === '') throw new Error('expected vite-plugin-singlefile to inline the app script before rewriting');
          const cleanedStyles = withoutScripts.replace(/<style\b[^>]*>/gu, '<style>');
          const inlineScript = `<script id="e2e-app">window.e2eReportPayload=${PAYLOAD_PLACEHOLDER};\n${scriptBody}</script>`;
          const bootImg = `<img src="${PIXEL_GIF}" alt="" style="display:none" onload="${INNER_HTML_BOOT}" />`;
          asset.source = cleanedStyles.replace('</body>', () => `${inlineScript}\n    ${bootImg}\n  </body>`);
        }
      },
    },
  };
}

/**
 * Builds the report page (`app/`) into one HTML file, scripts, styles, and
 * fonts inlined, at `dist/app/index.html`. The reporter fills its payload
 * placeholder per run, so the page needs no server and fetches nothing.
 */
export default defineConfig({
  root: 'app',
  plugins: [react(), tailwindcss(), viteSingleFile(), classicSingleFile()],
  build: {
    outDir: '../dist/app',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        format: 'iife',
      },
    },
  },
});
