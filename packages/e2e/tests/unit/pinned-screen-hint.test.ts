/**
 * The hint on a locator or an assertion that found nothing on the pinned
 * `screen` while another screen is the active one: `screen` stays on the
 * first, and the element the test looks for is likely on the one the app
 * opened.
 */

import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/index';
import type { TestWindowContext as WindowContext } from '../../src/types/context.ts';
import { expect as expectFixture } from '../../src/expect/index.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { engineFailure } from '../helpers/engine-runtime.ts';
import { createFakeEngine, type FakeEngineBehavior } from '../helpers/fake-engine.ts';

const SUBMIT: SemanticNode = { ref: { id: 'node-1', revision: '' }, role: 'button', name: 'Submit', states: { hidden: false } };

/** One Submit button matches every locator but the Download button's, which is on no screen. */
const locate: NonNullable<FakeEngineBehavior['locate']> = (expression) => (JSON.stringify(expression).includes('Download') ? [] : [SUBMIT]);

const HINT = 'screen stays on the first screen, and "Receipt" is active: take it with context.waitForScreen() or context.screens({ title: \'Receipt\' })';

/** An attempt whose app opened a second screen titled `title`, active when `activate` says so. */
async function withSecondScreen(title: string, activate: boolean, behavior: FakeEngineBehavior = { screens: {} }, signal?: AbortSignal) {
  const fake = createFakeEngine({ locate, ...behavior });
  const { fixtures } = await attemptFixtures(fake.engine, signal === undefined ? {} : { signal });
  const context = fixtures.context as WindowContext;
  if (fake.screens !== undefined) {
    fake.screens.add(title);
    if (activate) await (await context.screens())[1]!.activate();
  }
  fake.operations.length = 0;
  const listings = (): number => fake.operations.filter((operation) => operation.method === 'screens.list').length;
  return { fake, fixtures, context, listings };
}

const messageOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (cause) {
    return (cause as Error).message;
  }
  throw new Error('expected the call to fail');
};

describe('a locator that finds nothing on the pinned screen', () => {
  it('names the active screen and how to take it, after one listing', async () => {
    const { fixtures, listings } = await withSecondScreen('Receipt', true);
    const message = await messageOf(fixtures.screen.getByRole('button', 'Download').tap({ timeout: 50 }));
    expect(message).toContain('locator matched no nodes');
    expect(message.endsWith(HINT)).toBe(true);
    expect(listings()).toBe(1);
  });

  it('says the same for an assertion and for waitFor', async () => {
    const { fixtures } = await withSecondScreen('Receipt', true);
    const missing = fixtures.screen.getByRole('button', 'Download');
    const asserted = await messageOf(expectFixture(missing).toBeVisible({ timeout: 50 }));
    expect(asserted.split('\n').slice(-2)).toEqual(['observed: no node (match count 0)', HINT]);
    expect((await messageOf(missing.waitFor({ timeout: 50 }))).endsWith(`; ${HINT}`)).toBe(true);
  });

  it('writes a title with a quote in it as a string a test file takes, and leaves out one that is blank', async () => {
    const quoted = await withSecondScreen("Ada's receipt", true);
    expect(await messageOf(quoted.fixtures.screen.getByRole('button', 'Download').tap({ timeout: 50 }))).toContain(
      'and "Ada\'s receipt" is active: take it with context.waitForScreen() or context.screens({ title: "Ada\'s receipt" })',
    );
    const blank = await withSecondScreen('', true);
    expect((await messageOf(blank.fixtures.screen.getByRole('button', 'Download').tap({ timeout: 50 }))).endsWith(
      'screen stays on the first screen, and another is active: take it with context.waitForScreen() or context.screens()',
    )).toBe(true);
  });

  it('says nothing while the first screen is the active one', async () => {
    const { fixtures } = await withSecondScreen('Receipt', false);
    const missing = fixtures.screen.getByRole('button', 'Download');
    expect(await messageOf(missing.tap({ timeout: 50 }))).not.toContain('screen stays');
    expect(await messageOf(expectFixture(missing).toBeVisible({ timeout: 50 }))).not.toContain('screen stays');
  });

  it('says nothing on a screen the test took, on an engine with no screens, or when the locator matched', async () => {
    const { fixtures, context, listings } = await withSecondScreen('Receipt', true);
    const receipt = (await context.screens())[1]!;
    expect(await messageOf(receipt.getByRole('button', 'Download').tap({ timeout: 50 }))).not.toContain('screen stays');

    const single = await withSecondScreen('Receipt', false, {});
    expect(await messageOf(single.fixtures.screen.getByRole('button', 'Download').tap({ timeout: 50 }))).not.toContain('screen stays');
    expect(single.listings()).toBe(0);

    // A node that is there and fails the assertion is no element looked for on the wrong screen.
    const before = listings();
    const mismatch = await messageOf(expectFixture(fixtures.screen.getByRole('button', 'Submit')).toHaveAccessibleName('Sent', { timeout: 50 }));
    expect(mismatch).toContain('(match count 1)');
    expect(mismatch).not.toContain('screen stays');
    expect(listings()).toBe(before);
  });

  it('lists no screens for a locator that finds its element', async () => {
    const { fixtures, listings } = await withSecondScreen('Receipt', true);
    await fixtures.screen.getByRole('button', 'Submit').tap();
    await expectFixture(fixtures.screen.getByRole('button', 'Submit')).toBeVisible();
    expect(listings()).toBe(0);
  });

  it('keeps the error as it was when the listing fails', async () => {
    const { fake, fixtures } = await withSecondScreen('Receipt', true);
    fake.screens!.relist(() => {
      throw engineFailure('ENGINE_FAILURE', 'the window server went away');
    });
    const message = await messageOf(fixtures.screen.getByRole('button', 'Download').tap({ timeout: 50 }));
    expect(message).toContain('locator matched no nodes');
    expect(message).not.toContain('screen stays');
    expect(message).not.toContain('window server');
  });

  it('ends cancelled, not on the miss, when the attempt ends under the listing', async () => {
    const attempt = new AbortController();
    const { fake, fixtures } = await withSecondScreen('Receipt', true, { screens: {} }, attempt.signal);
    fake.screens!.relist((open) => {
      attempt.abort();
      return open;
    });
    const missing = fixtures.screen.getByRole('button', 'Download');
    await expect(missing.waitFor({ timeout: 50 })).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
