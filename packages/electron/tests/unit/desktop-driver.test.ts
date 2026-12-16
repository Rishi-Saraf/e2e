import { EngineError, type EngineCall } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { Budget } from '../../src/budget.ts';
import { driverCall, requireAccessibility, type DesktopDriver } from '../../src/desktop-driver.ts';

function operation(signal: AbortSignal = new AbortController().signal): EngineCall {
  return { signal, timeoutMs: 5_000, origin: 'test' } satisfies EngineCall;
}

/** A driver whose calls this test answers, recording the input ids it cancels. */
function fakeDriver(accessibility = true): DesktopDriver & { readonly cancelled: number[] } {
  const cancelled: number[] = [];
  let next = 0;
  return {
    cancelled,
    status: () => ({ accessibility }),
    inputId: () => (next += 1),
    cancelInput: (id) => cancelled.push(id),
    menuBar: () => Promise.resolve({ ok: true, data: [] }),
    menuLevel: () => Promise.resolve({ ok: true, data: [] }),
    menuClick: () => Promise.resolve({ ok: true, data: {} }),
    press: () => Promise.resolve({ ok: true, data: {} }),
  };
}

async function codeOf(work: Promise<unknown>): Promise<string | undefined> {
  const error = await work.then(() => undefined, (cause: unknown) => cause);
  return error instanceof EngineError ? error.code : undefined;
}

function failed(code: string, delivery: 'not_delivered' | 'delivered_unverified') {
  return () => Promise.resolve({ ok: false as const, error: { code, message: 'no', disposition: { delivery } } });
}

describe('driverCall', () => {
  it('answers the data, giving an input an id and the budget that is left', async () => {
    const driver = fakeDriver();
    let seen: { readonly inputId?: number; readonly timeoutMs: number } | undefined;
    const data = await driverCall(driver, new Budget(operation(), 'press'), true, (call) => {
      seen = call;
      return Promise.resolve({ ok: true, data: 'done' });
    });
    expect(data).toBe('done');
    expect(seen?.inputId).toBe(1);
    expect(seen?.timeoutMs).toBeGreaterThan(4_000);
    let read: { readonly inputId?: number } | undefined;
    await driverCall(driver, new Budget(operation(), 'menu'), false, (call) => {
      read = call;
      return Promise.resolve({ ok: true, data: [] });
    });
    expect(read?.inputId).toBeUndefined();
  });

  it('leaves the budget unsent after an input the driver refused with nothing sent', async () => {
    const driver = fakeDriver();
    const timedOut = (budget: Budget, answer: ReturnType<typeof failed>): Promise<unknown> =>
      budget.run(async () => {
        await driverCall(driver, budget, true, answer).catch(() => undefined);
        throw new EngineError('OPERATION_TIMEOUT', 'later read timed out', { retryable: false });
      });
    expect(await codeOf(timedOut(new Budget(operation(), 'menu.click'), failed('ACTION_FAILED', 'not_delivered')))).toBe('OPERATION_TIMEOUT');
    expect(await codeOf(timedOut(new Budget(operation(), 'menu.click'), failed('ACTION_FAILED', 'delivered_unverified')))).toBe('ACTION_MAY_HAVE_COMMITTED');
  });

  it('maps a failure by whether the driver says the input was sent', async () => {
    const driver = fakeDriver();
    const budget = (): Budget => new Budget(operation(), 'press');
    expect(await codeOf(driverCall(driver, budget(), true, failed('ACTION_FAILED', 'not_delivered')))).toBe('NOT_ACTIONABLE');
    expect(await codeOf(driverCall(driver, budget(), true, failed('ACTION_FAILED', 'delivered_unverified')))).toBe('ACTION_MAY_HAVE_COMMITTED');
    expect(await codeOf(driverCall(driver, budget(), true, failed('POLICY_DENIED', 'not_delivered')))).toBe('UNSUPPORTED_CAPABILITY');
    expect(await codeOf(driverCall(driver, budget(), false, failed('TIMEOUT', 'not_delivered')))).toBe('OPERATION_TIMEOUT');
    expect(await codeOf(driverCall(driver, budget(), false, failed('PERM_DENIED', 'not_delivered')))).toBe('ENGINE_FAILURE');
    expect(await codeOf(driverCall(driver, budget(), false, failed('APP_NOT_FOUND', 'not_delivered')))).toBe('INVALID_STATE');
    expect(await codeOf(driverCall(driver, budget(), false, failed('INTERNAL', 'not_delivered')))).toBe('ENGINE_FAILURE');
    const hidden = await driverCall(driver, budget(), true, failed('WINDOW_NOT_FOUND', 'not_delivered')).catch((error: unknown) => error);
    expect(hidden).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('not on screen') });
  });

  it('tells how an Electron test brings the app forward when a shortcut\'s menu item is disabled in the background', async () => {
    const details = { cause: 'menu_item_disabled_in_background', menuItem: ['File', 'Close'] };
    const message = 'the shortcut\'s menu item "File › Close" is disabled while the app is in the background, so the key would do nothing; nothing was sent. Bring the app to the front (open it headed, or with physicalInput) and press again';
    const refused = await driverCall(fakeDriver(), new Budget(operation(), 'keyboard.press'), true, () =>
      Promise.resolve({ ok: false as const, error: { code: 'ACTION_FAILED', message, disposition: { delivery: 'not_delivered' }, details } }),
    ).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringContaining('"File › Close" is disabled while the app is in the background') });
    expect(refused).toMatchObject({ message: expect.stringContaining('app.focus({ steal: true })') });
    expect(refused).not.toMatchObject({ message: expect.stringMatching(/headed|physicalInput/) });
  });

  it('cancels an input once the operation is cancelled, so it sends nothing more', async () => {
    const driver = fakeDriver();
    const controller = new AbortController();
    const call = driverCall(driver, new Budget(operation(controller.signal), 'press'), true, () => new Promise(() => undefined));
    controller.abort();
    void call.catch(() => undefined);
    expect(driver.cancelled).toEqual([1]);
  });
});

describe('requireAccessibility', () => {
  it('refuses without the permission, since macOS drops the keys the driver would post', () => {
    expect(() => requireAccessibility(fakeDriver(false), 'app.menu')).toThrow(/Accessibility permission/);
    expect(() => requireAccessibility(fakeDriver(true), 'app.menu')).not.toThrow();
  });
});
