import { test } from '@e2e-dev/electron';
import { expect } from 'e2e';
import type { AppError, LogEntry } from 'e2e';

const lines = (entries: readonly LogEntry[]) => entries.map(({ level, text }) => ({ level, text }));
const errors = (entries: readonly AppError[]) => entries.map(({ name, message }) => ({ name, message }));

test.describe('app logs', () => {
  test('keeps each window\'s console and uncaught errors apart, and the main process\'s console in app.logs', async ({ app, screen, context }) => {
    await app.open();
    await screen.evaluate(() => {
      console.info('sign-in info');
      console.debug('sign-in debug');
      setTimeout(() => {
        throw new TypeError('sign-in broke');
      });
      return null;
    });
    await app.evaluate(() => console.warn('main warned'));
    const settings = await context.waitForScreen(() => screen.getByRole('button', 'Open settings').tap());
    await settings.evaluate(() => {
      console.error('settings failed');
      void Promise.reject(new Error('settings refused'));
      return null;
    });

    await expect.poll(async () => errors(await app.errors.snapshot()).toSorted((a, b) => a.message.localeCompare(b.message))).toEqual([
      { name: 'Error', message: 'settings refused' },
      { name: 'TypeError', message: 'sign-in broke' },
    ]);
    expect(errors(await screen.errors.snapshot())).toEqual([{ name: 'TypeError', message: 'sign-in broke' }]);
    expect((await screen.errors.snapshot())[0]?.stack).toMatch(/^TypeError: sign-in broke\n {4}at /);
    expect(errors(await settings.errors.snapshot())).toEqual([{ name: 'Error', message: 'settings refused' }]);

    await expect.poll(async () => lines(await app.logs.snapshot())).toEqual(
      expect.arrayContaining([
        { level: 'info', text: 'sign-in info' },
        { level: 'debug', text: 'sign-in debug' },
        // The main process is no window: only app.logs holds its lines, which say where they came from.
        { level: 'warning', text: '[main] main warned' },
        { level: 'error', text: 'settings failed' },
      ]),
    );
    expect(lines(await screen.logs.snapshot())).toEqual([
      { level: 'info', text: 'sign-in info' },
      { level: 'debug', text: 'sign-in debug' },
    ]);
    expect(lines(await settings.logs.snapshot())).toEqual([{ level: 'error', text: 'settings failed' }]);

    // A closed window keeps what it logged.
    await settings.close();
    expect(lines(await settings.logs.snapshot())).toEqual([{ level: 'error', text: 'settings failed' }]);
  });

  test('watches only what arrives after it was asked for', async ({ app, screen }) => {
    await app.open();
    await screen.evaluate(() => {
      console.log('before');
      return null;
    });
    await expect.poll(async () => lines(await screen.logs.snapshot())).toEqual([{ level: 'info', text: 'before' }]);

    const later = screen.logs.watch();
    const laterInApp = app.logs.watch();
    await screen.evaluate(() => {
      console.log('after');
      return null;
    });

    await expect.poll(async () => lines(await later.snapshot())).toEqual([{ level: 'info', text: 'after' }]);
    expect(lines(await laterInApp.snapshot())).toEqual([{ level: 'info', text: 'after' }]);
  });
});
