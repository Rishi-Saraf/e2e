import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { countColor, onCanvas, pixelAt } from './canvas.ts';

const CANVAS = { width: 480, height: 360 };
const SQUARE = { x: 90, y: 210 };
const CIRCLE = { x: 240, y: 210 };
const DIAMOND = { x: 390, y: 210 };
const FIRST_DOT = { x: 210, y: 100 };
const SECOND_DOT = { x: 240, y: 100 };
const THIRD_DOT = { x: 270, y: 100 };
const STATUS_BAND = { x: 0, y: 296, width: 480, height: 36 };
const GREEN = [0, 170, 0];
const RED = [204, 0, 0];
const GREY = [204, 204, 204];

test.describe('canvas only', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/e/canvas-only');
  });

  test('taps square, circle, then diamond at their pixel coordinates', async ({ screen }) => {
    await expect.poll(() => pixelAt(screen, FIRST_DOT)).toEqual(GREY);
    expect(await pixelAt(screen, SECOND_DOT)).toEqual(GREY);
    expect(await pixelAt(screen, THIRD_DOT)).toEqual(GREY);

    await screen.tapAt(await onCanvas(screen, CANVAS, SQUARE));
    await expect.poll(() => pixelAt(screen, FIRST_DOT)).toEqual(GREEN);
    await screen.tapAt(await onCanvas(screen, CANVAS, CIRCLE));
    await expect.poll(() => pixelAt(screen, SECOND_DOT)).toEqual(GREEN);
    await screen.tapAt(await onCanvas(screen, CANVAS, DIAMOND));
    await expect.poll(() => pixelAt(screen, THIRD_DOT)).toEqual(GREEN);
    await expect.poll(() => countColor(screen, STATUS_BAND, GREEN)).toBeGreaterThan(0);
  });

  test('a shape out of order paints the error and resets progress', async ({ screen }) => {
    await screen.tapAt(await onCanvas(screen, CANVAS, SQUARE));
    await expect.poll(() => pixelAt(screen, FIRST_DOT)).toEqual(GREEN);

    await screen.tapAt(await onCanvas(screen, CANVAS, DIAMOND));
    await expect.poll(() => countColor(screen, STATUS_BAND, RED)).toBeGreaterThan(0);
    await expect.poll(() => pixelAt(screen, FIRST_DOT)).toEqual(GREY);
  });
});
