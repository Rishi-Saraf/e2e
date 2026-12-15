import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';
import type { LogEntry, LogStream } from 'e2e';

/** The text of each entry `logs` holds now. */
async function texts(logs: LogStream<LogEntry>): Promise<string[]> {
  return (await logs.snapshot()).map((entry) => entry.text);
}

test.describe('app and screen logs and errors', () => {
  test.beforeEach(async ({ screen }) => {
    await screen.navigate('/tabs');
  });

  test('app.logs and app.errors read the console and uncaught errors, and watch() what arrives after it', async ({ app, screen }) => {
    await screen.evaluate(() => {
      console.log('ready');
      console.warn('slow');
      setTimeout(() => { throw new TypeError('thrown'); });
      return null;
    });

    await expect.poll(async () => (await app.errors.snapshot()).map(({ name, message }) => `${name}: ${message}`)).toEqual(['TypeError: thrown']);
    expect((await app.logs.snapshot()).map(({ level, text }) => `${level} ${text}`)).toEqual(['info ready', 'warning slow']);
    expect(await texts(screen.logs)).toEqual(['ready', 'slow']);

    const later = app.logs.watch();
    await screen.evaluate(() => {
      console.log('later');
      return null;
    });

    await expect.poll(() => texts(later)).toEqual(['later']);
    expect(await texts(app.logs)).toEqual(['ready', 'slow', 'later']);
  });

  test('a popup keeps its own screen.logs, which app.logs also holds and its opener does not', async ({ app, screen, context }) => {
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Open popup').tap());
    await popup.evaluate(() => {
      console.warn('from popup');
      return null;
    });

    await expect.poll(() => texts(popup.logs)).toEqual(['from popup']);
    expect(await texts(app.logs)).toEqual(['from popup']);
    expect(await screen.logs.snapshot()).toEqual([]);

    await popup.close();

    expect(await texts(popup.logs)).toEqual(['from popup']);
  });
});
