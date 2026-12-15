import { existsSync, readFileSync, statSync } from 'node:fs';
import { decodeSync } from '@swc/anyfiles-image';
import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

type MaskProbe = {
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly mainInput: { readonly x: number; readonly y: number };
  readonly mainBackdrop: { readonly x: number; readonly y: number };
  readonly frameInput: { readonly x: number; readonly y: number };
  readonly frameBackdrop: { readonly x: number; readonly y: number };
};

function readPng(filePath: string): Rgba {
  const { width, height, data, info } = decodeSync(readFileSync(filePath), { formats: ['png'] });
  if (info.format !== 'png' || (info.colorType !== 'rgb' && info.colorType !== 'rgba')) {
    throw new Error(`${filePath} is not an RGB or RGBA PNG`);
  }
  return { width, height, data };
}

function rgbAt(png: Rgba, x: number, y: number): [number, number, number] {
  const px = Math.min(png.width - 1, Math.max(0, Math.round(x)));
  const py = Math.min(png.height - 1, Math.max(0, Math.round(y)));
  const offset = (py * png.width + px) * 4;
  return [png.data[offset]!, png.data[offset + 1]!, png.data[offset + 2]!];
}

test.describe('viewport, screenshots, password masking, and semantic tree', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/visual');
  });

  test('resizes viewport with setViewport and updates responsive breakpoints', async ({ screen, context }) => {
    await context.setViewport({ width: 1000, height: 700 });
    await expect(screen.locator('#viewport-label')).toHaveText('desktop');
    await expect(screen.locator('#viewport-size')).toHaveText('1000x700');

    await context.setViewport({ width: 520, height: 640 });
    await expect(screen.locator('#viewport-label')).toHaveText('compact');
    await expect(screen.locator('#viewport-size')).toHaveText('520x640');
  });

  test('captures viewport, full-page, clipped, and locator screenshots and masks password fields', async ({ screen, context }) => {
    await context.setViewport({ width: 960, height: 600 });

    const viewportShot = await screen.screenshot('visual-viewport');
    expect(existsSync(viewportShot)).toBe(true);
    expect(statSync(viewportShot).size).toBeGreaterThan(100);
    const viewportPng = readPng(viewportShot);

    const fullPageShot = await screen.screenshot('visual-full', { fullPage: true });
    expect(existsSync(fullPageShot)).toBe(true);
    const fullPng = readPng(fullPageShot);
    expect(fullPng.height).toBeGreaterThan(viewportPng.height);

    // Verify password masking in both main document and iframe pixels against their #ff0000 fill and #00ff00 surround.
    const probe = await screen.evaluate<MaskProbe>(`() => {
      const scrollX = window.scrollX;
      const scrollY = window.scrollY;
      const mainInput = document.getElementById('visual-password').getBoundingClientRect();
      const stage = document.querySelector('.mask-stage').getBoundingClientRect();
      const frame = document.getElementById('mask-frame');
      const frameRect = frame.getBoundingClientRect();
      const frameInput = frame.contentDocument.getElementById('frame-password').getBoundingClientRect();
      return {
        pageWidth: Math.max(document.documentElement.scrollWidth, window.innerWidth),
        pageHeight: Math.max(document.documentElement.scrollHeight, window.innerHeight),
        mainInput: { x: mainInput.left + scrollX + mainInput.width / 2, y: mainInput.top + scrollY + mainInput.height / 2 },
        mainBackdrop: { x: stage.left + scrollX + 6, y: stage.top + scrollY + 6 },
        frameInput: { x: frameRect.left + scrollX + frameInput.left + frameInput.width / 2, y: frameRect.top + scrollY + frameInput.top + frameInput.height / 2 },
        frameBackdrop: { x: frameRect.left + scrollX + 6, y: frameRect.top + scrollY + frameRect.height - 10 },
      };
    }`);
    const scaleX = fullPng.width / probe.pageWidth;
    const scaleY = fullPng.height / probe.pageHeight;

    const mainMasked = rgbAt(fullPng, probe.mainInput.x * scaleX, probe.mainInput.y * scaleY);
    const mainSurround = rgbAt(fullPng, probe.mainBackdrop.x * scaleX, probe.mainBackdrop.y * scaleY);
    expect(mainMasked[0]).toBeLessThan(50);
    expect(mainSurround[1]).toBeGreaterThan(200);
    expect(mainSurround[0]).toBeLessThan(50);

    const frameMasked = rgbAt(fullPng, probe.frameInput.x * scaleX, probe.frameInput.y * scaleY);
    const frameSurround = rgbAt(fullPng, probe.frameBackdrop.x * scaleX, probe.frameBackdrop.y * scaleY);
    expect(frameMasked[0]).toBeLessThan(50);
    expect(frameSurround[1]).toBeGreaterThan(200);
    expect(frameSurround[0]).toBeLessThan(50);

    const clippedShot = await screen.screenshot('visual-clip', { clip: { x: 0, y: 0, width: 200, height: 120 } });
    expect(existsSync(clippedShot)).toBe(true);
    const clipPng = readPng(clippedShot);
    expect(clipPng.width).toBeGreaterThan(0);
    expect(clipPng.height).toBeGreaterThan(0);
    expect(clipPng.width).toBeLessThan(viewportPng.width);

    const bandBox = await screen.evaluate<{ width: number; height: number; dpr: number }>(
      "() => { const r = document.querySelector('[data-testid=\"band-red\"]').getBoundingClientRect(); return { width: r.width, height: r.height, dpr: window.devicePixelRatio }; }",
    );
    const bandShot = await screen.getByTestId('band-red').screenshot('band-red');
    expect(existsSync(bandShot)).toBe(true);
    const bandPng = readPng(bandShot);
    expect(Math.abs(bandPng.width - bandBox.width * bandBox.dpr)).toBeLessThanOrEqual(4);
    expect(Math.abs(bandPng.height - bandBox.height * bandBox.dpr)).toBeLessThanOrEqual(4);
    expect(bandPng.height).toBeLessThan(viewportPng.height);
    const bandPixel = rgbAt(bandPng, bandPng.width / 4, bandPng.height / 4);
    expect(bandPixel[0]).toBeGreaterThan(180);
    expect(bandPixel[1]).toBeLessThan(80);
    expect(bandPixel[2]).toBeLessThan(80);
  });

  test('redacts password values in screen.tree and stays responsive after console and 500 fetch triggers', async ({ screen }) => {
    const tree = await screen.tree();
    expect(tree).toContain('Viewport, Screenshots & Masking');
    expect(tree).toContain('textbox "Top secret" value=<secure>');
    expect(tree).toContain('textbox "Frame secret" value=<secure>');
    expect(tree).not.toContain('never-show-this');
    expect(tree).not.toContain('iframe-secret');

    await screen.getByRole('button', 'Emit console error').tap();
    await expect(screen.getByRole('status', 'Diagnostic status')).toHaveText('logged');

    await screen.getByRole('button', 'Trigger 500 fetch').tap();
    await expect(screen.getByRole('status', 'Diagnostic status')).toHaveText('status:500');
  });
});
