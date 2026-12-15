import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

test.describe('native dialogs', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/dialogs');
  });

  test('handles alert, confirm, and prompt with custom handlers and defaultValue', async ({ screen, context }) => {
    const seen: { type: string; message: string; defaultValue: string }[] = [];
    const stop = await context.onDialog(async (dialog) => {
      seen.push({ type: dialog.type, message: dialog.message, defaultValue: dialog.defaultValue });
      if (dialog.type === 'prompt') {
        await dialog.accept('neon-release');
      } else {
        await dialog.accept();
      }
    });

    try {
      const result = screen.getByRole('status', 'Dialog result');

      await screen.getByRole('button', 'Open alert').tap();
      await expect(result).toHaveText('alert:closed');

      await screen.getByRole('button', 'Open confirm').tap();
      await expect(result).toHaveText('confirm:true');

      await screen.getByRole('button', 'Open prompt').tap();
      await expect(result).toHaveText('prompt:neon-release');

      await screen.getByRole('button', 'Open chained dialogs').tap();
      await expect(result).toHaveText('chain:true:neon-release');

      expect(seen[0]).toEqual({ type: 'alert', message: 'BiDi alert message', defaultValue: '' });
      expect(seen[1]).toEqual({ type: 'confirm', message: 'Proceed with BiDi action?', defaultValue: '' });
      expect(seen[2]).toEqual({ type: 'prompt', message: 'Enter release codename:', defaultValue: 'aurora' });
    } finally {
      await stop();
    }
  });

  test('supports shorthand handlers, newest-handler precedence, and unsubscribe', async ({ screen, context }) => {
    const result = screen.getByRole('status', 'Dialog result');

    const stopAccept = await context.onDialog('accept');
    const stopDismiss = await context.onDialog('dismiss');
    try {
      // Newest handler ('dismiss') takes precedence.
      await screen.getByRole('button', 'Open confirm').tap();
      await expect(result).toHaveText('confirm:false');

      await stopDismiss();

      // Previous handler ('accept') resumes once newer handler unsubscribes.
      await screen.getByRole('button', 'Open confirm').tap();
      await expect(result).toHaveText('confirm:true');

      await screen.getByRole('button', 'Open delayed alert (120ms)').tap();
      await expect(result).toHaveText('delayed:closed');
    } finally {
      await stopAccept();
    }
  });

  test('handles beforeunload when armed: dismiss stays, accept navigates', async ({ screen, context }) => {
    const seenTypes: string[] = [];
    let shouldAccept = false;
    const stop = await context.onDialog(async (dialog) => {
      seenTypes.push(dialog.type);
      if (shouldAccept) {
        await dialog.accept();
      } else {
        await dialog.dismiss();
      }
    });

    try {
      await screen.getByRole('button', 'Arm beforeunload').tap();
      await expect(screen.getByRole('status', 'Dialog result')).toHaveText('beforeunload:armed');

      await screen.getByRole('link', 'Leave page').tap();
      await expect.poll(() => seenTypes.length).toBe(1);
      expect(seenTypes[0]).toBe('beforeunload');
      await expect(screen).toHaveURL('/dialogs');

      shouldAccept = true;
      await screen.getByRole('link', 'Leave page').tap();
      await expect(screen).toHaveURL('/navigation');
      expect(seenTypes).toEqual(['beforeunload', 'beforeunload']);
    } finally {
      await stop();
    }
  });

  test('reports an unhandled dialog on the following step', async ({ screen }) => {
    await screen.getByRole('button', 'Open alert').tap();
    await expect(screen.getByRole('status', 'Dialog result').textContent()).rejects.toMatchObject({
      message: expect.stringContaining('unhandled alert dialog'),
    });
  });
});
