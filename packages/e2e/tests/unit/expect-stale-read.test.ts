/**
 * A lookup another one superseded still answers the node it matched: a
 * matcher or `waitFor` that accepts absence never passes on a node that is
 * still there.
 */

import { describe, expect, it } from 'vitest';
import { resolveExpression, type SemanticNode } from '@e2e-dev/core/lib/engine/index';
import { expect as expectFixture } from '../../src/expect/index.ts';
import { screenOver } from '../helpers/screen-over.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { useFakeTime } from '../helpers/fake-time.ts';

useFakeTime();

const banner: SemanticNode = { ref: { id: 'banner', revision: '' }, role: 'alert', name: 'Saved', testId: 'banner' };

/**
 * A screen that always shows the banner, with lookups answered together in
 * pairs: the second supersedes the first one's ref. Only the first
 * `racedPairs` pairs race.
 */
async function racedScreen(racedPairs = 1) {
  let lookups = 0;
  let release: () => void = () => {};
  let together: Promise<void> | undefined;
  const { screen } = await screenOver({
    locate: async (expression) => {
      lookups += 1;
      if (lookups <= racedPairs * 2) {
        if (lookups % 2 === 1) {
          together = new Promise<void>((resolve) => {
            release = resolve;
          });
        } else {
          release();
        }
        await together;
      }
      return resolveExpression(expression, [banner]);
    },
    observe: () => snapshot([banner]),
    timeoutMs: 300,
  });
  return screen.getByTestId('banner');
}

const outcome = (promise: Promise<void>) => promise.then(() => 'passed', (error: { code?: string }) => error.code);

describe('a read superseded by a concurrent lookup', () => {
  it.each([
    ['not.toBeVisible', (locator: Awaited<ReturnType<typeof racedScreen>>) => expectFixture(locator).not.toBeVisible()],
    ['not.toBeAttached', (locator: Awaited<ReturnType<typeof racedScreen>>) => expectFixture(locator).not.toBeAttached()],
    ['toBeHidden', (locator: Awaited<ReturnType<typeof racedScreen>>) => expectFixture(locator).toBeHidden()],
  ])('does not pass %s on a node that is still there', async (_name, assert) => {
    const locator = await racedScreen();
    const [first, second] = await Promise.all([outcome(assert(locator)), outcome(assert(locator))]);
    expect([first, second]).toEqual(['ASSERTION_FAILED', 'ASSERTION_FAILED']);
  });

  it('reports the node its own lookup answered, whatever a concurrent lookup minted since', async () => {
    const locator = await racedScreen(Number.POSITIVE_INFINITY);
    const message = (promise: Promise<void>) => promise.then(() => 'passed', (error: Error) => error.message);
    const [first, second] = await Promise.all([
      message(expectFixture(locator).toBeHidden()),
      message(expectFixture(locator).toBeHidden()),
    ]);
    expect(first).toContain('observed: visible (match count 1)');
    expect(second).toContain('observed: visible (match count 1)');
  });

  it('does not end waitFor hidden or detached on a node that is still there', async () => {
    for (const state of ['hidden', 'detached'] as const) {
      const locator = await racedScreen();
      const wait = () => outcome(locator.waitFor({ state }));
      expect(await Promise.all([wait(), wait()])).toEqual(['LOCATOR_NOT_FOUND', 'LOCATOR_NOT_FOUND']);
    }
  });
});
