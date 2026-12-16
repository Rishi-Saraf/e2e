/** Compile-time assertions for `context` and `screen` on a web target: each screen is a tab with its own page calls. */
import { expect, type Locator } from 'e2e';
import { surfaceOf, test, type PlaywrightLiveSurface, type WebContext, type WebScreen } from '../../src/index.ts';

test('a web test reads its tabs as screens', async ({ app, context, screen }) => {
  void (screen satisfies WebScreen);
  void (context satisfies WebContext);
  void (context.screen satisfies WebScreen);
  void ((await screen.url()) satisfies string);
  await screen.navigate('/settings', { timeout: 5_000 });
  await screen.navigate('/settings', { waitUntil: 'domcontentloaded', timeout: 5_000 });
  // @ts-expect-error unsupported navigation event
  await screen.navigate('/settings', { waitUntil: 'commit' });
  // @ts-expect-error use screen.navigate
  void screen.goto;
  await screen.back();
  await screen.forward({ timeout: 1_000 });
  await screen.reload();
  await screen.keyboard.press('Enter');
  await screen.keyboard.down('Shift');
  await screen.keyboard.up('Shift');
  await screen.mouse.move(1, 2);
  void ((await screen.screenshot('home')) satisfies string);
  void (app.baseUrl satisfies string);
  void (context.app.baseUrl satisfies string);
  // @ts-expect-error the base URL is the app's
  void context.baseUrl;
  void ((await context.storage.get()) satisfies Blob);
  await app.close();
  await app.open({ timeout: 1_000 });
  await app.open({ restart: true });
  // @ts-expect-error a web app opens with no options of its own
  void app.open({ bogus: 1 });
  // @ts-expect-error the app is opened and closed on app
  void context.launch();
  // @ts-expect-error restart is app.open({ restart: true })
  void context.restart();
  await expect(screen).toHaveURL('/done');
  await expect(screen).not.toHaveTitle('Gone');
  const frame = screen.frameLocator('iframe');
  await expect(frame.locator('.card')).toHaveClass('card');
  // @ts-expect-error tree reads the entire screen
  void frame.tree();
  // @ts-expect-error toHaveClass moved to expect(locator)
  await expect(screen).toHaveClass(screen.locator('.card'), 'card');
  // @ts-expect-error URL assertions require a specific screen
  await expect(context).toHaveURL('/done');
  // @ts-expect-error reads are on the screen
  void context.url();
  // @ts-expect-error reads are on the screen
  void context.title();
  // @ts-expect-error evaluate is on the screen
  void context.evaluate('1');
  // @ts-expect-error waitForURL is on the screen
  void context.waitForURL('/');
  await screen.waitForURL('/done', { timeout: 1_000 });
  void ((await screen.title()) satisfies string);
  // @ts-expect-error navigation is on the screen
  void context.goto('/');
  // @ts-expect-error the keyboard is on the screen
  void context.keyboard;
  // @ts-expect-error the mouse is on the screen
  void context.mouse;
  void (screen.locator('#save', { within: screen.getByRole('form') }) satisfies Locator);
  void ((await screen.evaluate(() => document.title)) satisfies string);
  void ((await screen.evaluate((suffix: string) => document.title + suffix, '!')) satisfies string);

  const popup = await context.waitForScreen(() => screen.getByRole('link', 'Help').tap());
  void (popup satisfies WebScreen);
  void (surfaceOf(context) satisfies PlaywrightLiveSurface | undefined);
  void (await popup.webMcp.listTools());
  void ((await context.waitForScreen({ title: 'Receipt', url: /\/receipt/ })) satisfies WebScreen);
  void (popup.isActive() satisfies Promise<boolean>);
  await popup.reload();
  void ((await popup.title()) satisfies string);
  await popup.close();
  const [first] = await context.screens({ title: /Help/ });
  void (first satisfies WebScreen | undefined);
  const blank = await context.newScreen();
  await blank.navigate('/');
  void ((await context.newScreen('/help')) satisfies WebScreen);
  await blank.activate();
});

test('a context a web test makes is a web context', { session: 'author', sessions: ['reviewer'] }, async ({ launch }) => {
  const reviewer = await launch({ name: 'reviewer', session: 'reviewer' });
  void (reviewer satisfies WebContext);
  void (surfaceOf(reviewer) satisfies PlaywrightLiveSurface | undefined);
  void (reviewer.screen satisfies WebScreen);
  void ((await reviewer.newScreen()) satisfies WebScreen);
  // @ts-expect-error only the launch fixture can open another context
  await reviewer.create({ name: 'third' });
  await reviewer.dispose();
  // @ts-expect-error close belongs to apps and screens
  await reviewer.close();
  // @ts-expect-error each launch needs a name
  await launch({ session: 'reviewer' });
  // @ts-expect-error sessions lists session names.
  test('lists sessions', { sessions: 'reviewer' }, async () => undefined);
});
