/**
 * Taps sent right after a native stack push, on controls that did not move:
 * the second step's Continue button, where the first step's was, with and
 * without a header, and the tab bar outside the stack. Without a header both
 * steps have the same bounds everywhere, so only their test ids tell the
 * pushed step from the old one. No test waits on its own; the runner has to
 * hold each tap until the push has landed. The iOS tree lists a step's
 * button beside its step, not inside it, so the pushed step's button is the
 * last Continue: while Android keeps the old step in the tree, the pushed
 * one comes after it.
 */

import { expect, openScenario, test } from './fixtures.ts';

test('a tap right after a push reaches the pushed step, whose button sits where the old one was', async ({ context, screen }) => {
  await openScenario(context, 'Stack Transitions');
  await screen.getByTestId('stack-continue').tap();
  await screen.getByTestId('stack-continue').last().tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Step two complete');
});

test('a tap right after a push without a header reaches the pushed step, whose bounds match the old one', async ({ context, screen }) => {
  await openScenario(context, 'Stack Transitions');
  await screen.getByTestId('tab-plain').tap();
  await screen.getByTestId('plain-continue').tap();
  await screen.getByTestId('plain-continue').last().tap();
  await expect(screen.getByTestId('success-message')).toHaveText('Step two complete');
});

test('a tab tap right after a push in the other tab switches tabs', async ({ context, screen }) => {
  await openScenario(context, 'Stack Transitions');
  await screen.getByTestId('stack-continue').tap();
  await screen.getByTestId('tab-inbox').tap();
  await expect(screen.getByTestId('inbox-tab-content')).toBeVisible();
  await screen.getByTestId('tab-steps').tap();
  await expect(screen.getByTestId('stack-step-two')).toBeVisible();
});
