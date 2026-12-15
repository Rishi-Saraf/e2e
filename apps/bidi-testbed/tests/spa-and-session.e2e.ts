import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeSync } from '@swc/anyfiles-image';
import { test } from '@e2e-dev/bidi';
import { expect } from 'e2e';

function readMaskRedPixels(filePath: string): number {
  const { width, height, data } = decodeSync(readFileSync(filePath), { formats: ['png'] });
  let redCount = 0;
  for (let i = 0; i < width * height * 4; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    if (r > 200 && g < 80 && b < 80) redCount += 1;
  }
  return redCount;
}

test.describe('SPA history, reload state, dialogs, sessions, and Shadow password masking', () => {
  test('traverses SPA pushState, replaceState, and hashchange history with back and forward', async ({ screen }) => {
    await screen.navigate('/spa-and-session');
    const view = screen.getByRole('status', 'SPA view');
    const popCount = screen.getByRole('status', 'Popstate count');

    // Forward with no next history entry fails cleanly on both Chromium and Firefox.
    await expect(screen.forward({ timeout: 1000 })).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    await screen.getByRole('button', 'Go view 1').tap();
    await expect(screen).toHaveURL(/\/spa-and-session\/view-1$/);
    await expect(view).toHaveText('view-1');

    await screen.getByRole('button', 'Go view 2').tap();
    await expect(screen).toHaveURL(/\/spa-and-session\/view-2$/);
    await expect(view).toHaveText('view-2');

    await screen.back();
    await expect(screen).toHaveURL(/\/spa-and-session\/view-1$/);
    await expect(view).toHaveText('view-1');
    await expect(popCount).toHaveText('1');

    await screen.forward();
    await expect(screen).toHaveURL(/\/spa-and-session\/view-2$/);
    await expect(view).toHaveText('view-2');
    await expect(popCount).toHaveText('2');

    // replaceState replaces current entry; back goes to view-1.
    await screen.getByRole('button', 'Replace view').tap();
    await expect(screen).toHaveURL(/\/spa-and-session\/replaced$/);
    await screen.back();
    await expect(screen).toHaveURL(/\/spa-and-session\/view-1$/);

    // Hash-only navigation back & forward.
    await screen.getByRole('link', 'Hash alpha').tap();
    await expect(screen).toHaveURL(/#section-alpha$/);
    await screen.getByRole('link', 'Hash beta').tap();
    await expect(screen).toHaveURL(/#section-beta$/);
    await screen.back();
    await expect(screen).toHaveURL(/#section-alpha$/);
    await screen.forward();
    await expect(screen).toHaveURL(/#section-beta$/);
  });

  test('allows screen.scrollTo immediately after navigation without a prior read', async ({ screen }) => {
    await screen.navigate('/spa-and-session');
    await screen.scrollTo('bottom');
    await expect(screen.getByTestId('bottom-marker')).toBeInViewport();
  });

  test('handles dialogs from same-origin iframe, cross-origin iframe, popup tab, and inline onload', async ({ screen, context }) => {
    await screen.navigate('/spa-and-session');

    // Same-origin iframe confirm dismissed + prompt dismissed + prompt accepted empty string
    let off = await context.onDialog('dismiss');
    const sameFrame = screen.frameLocator('#same-dialog-frame');
    await sameFrame.getByRole('button', 'Same-origin confirm').tap();
    await expect(sameFrame.getByRole('status', 'Same-origin dialog status')).toHaveText('confirm:false');
    await sameFrame.getByRole('button', 'Same-origin prompt').tap();
    await expect(sameFrame.getByRole('status', 'Same-origin dialog status')).toHaveText('prompt:null');
    await off();

    off = await context.onDialog(async (dialog) => {
      await delay(30);
      await dialog.accept('');
    });
    await sameFrame.getByRole('button', 'Same-origin prompt').tap();
    await expect(sameFrame.getByRole('status', 'Same-origin dialog status')).toHaveText('prompt:""');
    await off();

    // Cross-origin iframe confirm accepted
    off = await context.onDialog('accept');
    const crossFrame = screen.frameLocator('#cross-dialog-frame');
    await crossFrame.getByRole('button', 'Cross-origin confirm').tap();
    await expect(crossFrame.getByRole('status', 'Cross-origin dialog status')).toHaveText('confirm:true');
    await off();

    // Popup tab dialog
    off = await context.onDialog('accept');
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Open dialog popup').tap());
    await popup.getByRole('button', 'Popup confirm').tap();
    await expect(popup.getByRole('status', 'Popup self status')).toHaveText('popup-confirm:true');
    await expect(screen.getByRole('status', 'Popup dialog status')).toHaveText('popup-confirm:true');
    await popup.close();
    await off();

    // Inline onload dialog during goto
    off = await context.onDialog(async (dialog) => {
      await dialog.accept('token-99');
    });
    await screen.navigate('/dialogs/onload');
    await expect(screen.getByRole('status', 'Onload dialog result')).toHaveText('loaded:token-99');
    await off();
  });

  test('covers full auth failure, logout, restart, storage clearing, and cookie attributes', async ({ app, screen, context }) => {
    // Unauthenticated /dashboard redirects to /login.
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL(/\/login$/);

    // Invalid password returns 401 and renders alert.
    await screen.getByLabel('Username').fill('ada');
    await screen.getByLabel('Password').fill('wrong-password');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen.getByRole('alert')).toHaveText(/Invalid username or password/);

    // Valid login succeeds.
    await screen.getByLabel('Username').fill('ada');
    await screen.getByLabel('Password').fill('ada-password-9421');
    await screen.getByRole('button', 'Sign in').tap();
    await expect(screen).toHaveURL(/\/dashboard$/);

    // Set scoped cookies with SameSite & expires and verify.
    const future = Math.floor(Date.now() / 1000) + 3600;
    await context.setCookies([
      { name: 'strict_ck', value: 's1', domain: '127.0.0.1', path: '/cookies', sameSite: 'Strict', expires: future },
      { name: 'root_ck', value: 'r1', domain: '127.0.0.1', path: '/', sameSite: 'Lax' },
    ]);
    const allBefore = await context.cookies();
    expect(allBefore.find((c) => c.name === 'strict_ck')).toMatchObject({ value: 's1', path: '/cookies', sameSite: 'Strict' });

    await context.clearCookies({ path: '/cookies' });
    const afterPathClear = await context.cookies();
    expect(afterPathClear.find((c) => c.name === 'strict_ck')).toBeUndefined();
    expect(afterPathClear.find((c) => c.name === 'root_ck')).toBeDefined();

    // Restarting closes extra tabs while keeping cookies.
    const extra = await context.newScreen();
    await extra.navigate('/cookies');
    expect((await context.screens()).length).toBe(2);
    await app.open({ restart: true });
    expect((await context.screens()).length).toBe(1);
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL(/\/dashboard$/);

    // Logout clears session cookie.
    await screen.navigate('/logout');
    await expect(screen).toHaveURL(/\/login$/);
    await screen.navigate('/dashboard');
    await expect(screen).toHaveURL(/\/login$/);

    // context.storage.clear wipes cookies and preserves resized viewport.
    await context.setViewport({ width: 900, height: 640 });
    await context.setCookies([{ name: 'wipe_me', value: '1', url: '/cookies' }]);
    await context.storage.clear();
    await app.open();
    expect(await context.cookies()).toHaveLength(0);
    await screen.navigate('/visual');
    const size = await screen.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    expect(size).toEqual({ width: 900, height: 640 });
  });

  test('masks password fields inside Open and Closed Shadow DOM in screenshots', async ({ screen }) => {
    await screen.navigate('/spa-and-session');
    const shotPath = await screen.screenshot('shadow-password-mask', { fullPage: true });
    // Both open and closed Shadow DOM password fields have red text (#ff0000); masked screenshots must not show red text pixels.
    expect(readMaskRedPixels(shotPath)).toBe(0);
  });
});
