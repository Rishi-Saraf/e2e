/** Detached browser spawn error handling. */

import { describe, expect, it } from 'vitest';
import { spawnBrowserCommand } from '../../src/internal/open-browser.ts';

describe('open-browser', () => {
  it('reports launcher spawn failures through onError instead of throwing', async () => {
    const cause = await new Promise<unknown>((resolve) => {
      spawnBrowserCommand(
        { command: 'nonexistent-e2e-browser-opener-binary', args: ['file:///tmp/report.html'] },
        resolve,
      );
    });
    expect(cause).toBeInstanceOf(Error);
  });
});
