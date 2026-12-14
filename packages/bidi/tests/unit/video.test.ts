import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';
import { resolveOptions } from '../../src/options.ts';
import { BidiWorker } from '../../src/worker.ts';
import { cleanup, fakeBrowser, listening, operation } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', () => ({ launchBrowser: vi.fn() }));

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-video-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('video recording and screencast options', () => {
  it('validates bidi({ screencast }) options', () => {
    expect(resolveOptions({ screencast: { size: { width: 640, height: 360 }, quality: 75 } }).screencast).toEqual({
      size: { width: 640, height: 360 },
      quality: 75,
    });
    expect(() => resolveOptions({ screencast: { quality: 101 } })).toThrow(/0 through 100/);
    expect(() => resolveOptions({ screencast: { size: { width: 0, height: 100 } } })).toThrow(/whole pixels/);
    expect(() => resolveOptions({ screencast: { fps: 30 } as never })).toThrow(/unknown key/);
  });

  it('declares startVideo/stopVideo on the handle and encodes frames to a video/webm Blob', async () => {
    // Fake ffmpeg script that consumes stdin and writes a non-empty file to the last argument (output path).
    const fakeFfmpeg = path.join(root, 'fake-ffmpeg.sh');
    writeFileSync(fakeFfmpeg, '#!/bin/sh\nout=""\nfor arg in "$@"; do out="$arg"; done\ncat > /dev/null\nprintf "WEBM" > "$out"\n');
    chmodSync(fakeFfmpeg, 0o755);
    vi.stubEnv('E2E_FFMPEG_PATH', fakeFfmpeg);

    try {
      const fake = fakeBrowser('firefox');
      fake.answers.set('browsingContext.captureScreenshot', () => ({ result: { data: Buffer.from('jpeg-frame').toString('base64') } }));
      vi.mocked(launchBrowser).mockResolvedValueOnce(fake.browser);
      const worker = await BidiWorker.start(resolveOptions({ browser: 'firefox', executablePath: '/opt/firefox', screencast: { size: { width: 640, height: 360 }, quality: 70 } }), {
        app: { origin: 'http://localhost:3000', declared: { url: 'http://localhost:3000' } },
        projectRoot: root,
        headed: false,
        signal: new AbortController().signal,
        onEvent: () => undefined,
      });
      const handle = await worker.open(listening());
      expect(typeof handle.artifacts?.startVideo).toBe('function');
      expect(typeof handle.artifacts?.stopVideo).toBe('function');

      await handle.navigate!({ url: 'http://localhost:3000/' }, operation());
      await handle.artifacts!.startVideo!(operation());
      await new Promise((r) => setTimeout(r, 150));
      const segments = await handle.artifacts!.stopVideo!(operation());
      expect(segments).toHaveLength(1);
      const first = segments[0]!;
      expect('data' in first).toBe(true);
      if ('data' in first) {
        expect(first.data.type).toBe('video/webm');
        expect(await first.data.text()).toBe('WEBM');
      }

      await handle.dispose(cleanup);
      await worker.dispose(cleanup);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
