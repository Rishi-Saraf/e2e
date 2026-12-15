import { describe, expect, it } from 'vitest';
import { regionOptions } from '../../src/screenshot-region.ts';

describe('regionOptions', () => {
  it('takes the viewport when the options ask for neither the whole page nor a clip', () => {
    expect(regionOptions({})).toEqual({});
    expect(regionOptions({ fullPage: false })).toEqual({});
  });

  it('takes the whole page with fullPage', () => {
    expect(regionOptions({ fullPage: true })).toEqual({ fullPage: true });
  });

  it('cuts the whole page to a clip, measured from the page', () => {
    const clip = { x: 1, y: 2, width: 3, height: 4 };
    expect(regionOptions({ clip })).toEqual({ fullPage: true, clip });
    expect(regionOptions({ fullPage: true, clip })).toEqual({ fullPage: true, clip });
  });
});
