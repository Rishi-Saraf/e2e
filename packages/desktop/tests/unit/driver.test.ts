import { EngineError } from '@e2e-dev/core/engine';
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { call, DriverFailure, loadNativeDriver, translate, type DesktopDriver, type Envelope } from '../../src/driver.ts';

const signal = new AbortController().signal;
const later = <T>(answer: Envelope<T>, ms: number): Promise<Envelope<T>> => new Promise((resolve) => setTimeout(() => resolve(answer), ms));
const failed = (code: string, delivery: string, details?: Record<string, unknown>) => new DriverFailure({ code, message: `${code} from the driver`, disposition: { delivery }, ...(details === undefined ? {} : { details }) });

describe('call', () => {
  it("returns the envelope's data, and throws the failure the driver reported, untranslated", async () => {
    await expect(call(() => Promise.resolve({ ok: true, data: 7 }), { label: 'read', input: false, signal, timeoutMs: 1_000 })).resolves.toBe(7);
    const thrown = await call(() => Promise.resolve({ ok: false, error: { code: 'STALE_REF', message: 'gone', disposition: { delivery: 'not_delivered' } } }), { label: 'click', input: true, signal, timeoutMs: 1_000 }).catch((cause: unknown) => cause);
    expect(thrown).toBeInstanceOf(DriverFailure);
    expect(thrown).toMatchObject({ code: 'STALE_REF', notDelivered: true });
  });

  it('reports an input cut off by the budget as possibly committed, and a read as timed out', async () => {
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'click', input: true, signal, timeoutMs: 100 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'read', input: false, signal, timeoutMs: 100 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('gives an input at least half a second once started, so one that lands is not reported cut off, and a read exactly its budget', async () => {
    await expect(call(() => later({ ok: true, data: 'landed' }, 300), { label: 'click', input: true, signal, timeoutMs: 50 })).resolves.toBe('landed');
    await expect(call(() => later({ ok: true, data: 'late' }, 300), { label: 'read', input: false, signal, timeoutMs: 50 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('cancels with the signal, and starts nothing once it aborted', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'read', input: false, signal: controller.signal, timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'CANCELLED' });
    let started = false;
    await expect(
      call(
        () => {
          started = true;
          return later({ ok: true, data: {} }, 10);
        },
        { label: 'read', input: false, signal: controller.signal, timeoutMs: 5_000 },
      ),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(started).toBe(false);
  });

  it("reports the call's timeout abort as a timeout, never a cancel, and an input it cut off as possibly committed", async () => {
    const timedOut = (): AbortSignal => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false })), 50);
      return controller.signal;
    };
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'click', input: true, signal: timedOut(), timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'read', input: false, signal: timedOut(), timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    // Out of budget before it started: nothing was sent, so even an input is only a timeout.
    const spent = AbortSignal.abort(new EngineError('OPERATION_TIMEOUT', 'the operation exceeded its budget', { retryable: false }));
    await expect(call(() => later({ ok: true, data: {} }, 10), { label: 'click', input: true, signal: spent, timeoutMs: 5_000 })).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('reports a native call that threw as an engine failure', async () => {
    await expect(call(() => Promise.reject(new Error('addon crashed')), { label: 'read', input: false, signal, timeoutMs: 1_000 })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/addon crashed/) });
  });
});

describe('translate', () => {
  it('keeps only a refusal that sent nothing retryable or refusable', () => {
    expect(translate(failed('STALE_REF', 'not_delivered'), 'click', true)).toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(translate(failed('ELEMENT_NOT_FOUND', 'not_delivered'), 'click', true)).toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(translate(failed('APP_UNRESPONSIVE', 'not_delivered', { retryable: true }), 'snapshot', false)).toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(translate(failed('APP_UNRESPONSIVE', 'not_delivered'), 'snapshot', false)).toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(translate(failed('ACTION_NOT_SUPPORTED', 'not_delivered'), 'click', true)).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(translate(failed('POLICY_DENIED', 'not_delivered'), 'press', true)).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(translate(failed('APP_NOT_FOUND', 'not_delivered'), 'snapshot', false)).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/app\.open\(\)/) });
    // The app runs on: a window that closed is no app to open again.
    expect(translate(failed('WINDOW_NOT_FOUND', 'not_delivered'), 'press', true)).toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.not.stringMatching(/app\.open\(\)/) });
    expect(translate(failed('ACTION_FAILED', 'not_delivered'), 'click', true)).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(translate(failed('TIMEOUT', 'not_delivered'), 'click', true)).toMatchObject({ code: 'NOT_ACTIONABLE' });
    expect(translate(failed('TIMEOUT', 'not_delivered'), 'snapshot', false)).toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(translate(failed('INTERNAL', 'not_delivered'), 'snapshot', false)).toMatchObject({ code: 'ENGINE_FAILURE' });
  });

  it('names the operation once, when the driver message already starts with it', () => {
    expect(translate(new DriverFailure({ code: 'ACTION_FAILED', message: 'type: the control lost the keyboard focus', disposition: { delivery: 'not_delivered' } }), 'type', true).message).toBe('type: the control lost the keyboard focus');
    expect(translate(new DriverFailure({ code: 'ACTION_FAILED', message: 'the control lost the keyboard focus', disposition: { delivery: 'not_delivered' } }), 'type', true).message).toBe('type: the control lost the keyboard focus');
  });

  it('never lets an input that may have landed look retryable', () => {
    for (const code of ['STALE_REF', 'ACTION_FAILED', 'TIMEOUT', 'ELEMENT_NOT_FOUND']) {
      expect(translate(failed(code, 'delivered_unverified'), 'click', true)).toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED', retryable: false });
    }
  });

  it('names the permission to grant, and passes an engine error through', () => {
    expect(translate(failed('PERM_DENIED', 'not_delivered'), 'snapshot', false)).toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringMatching(/Grant Accessibility/) });
    const engineError = new EngineError('CANCELLED', 'cancelled', { retryable: false });
    expect(translate(engineError, 'click', true)).toBe(engineError);
    expect(translate('odd', 'click', true)).toMatchObject({ code: 'ENGINE_FAILURE' });
  });
});

describe('call: onCutOff', () => {
  it('runs when the budget or the signal cuts the call off, and not when the driver answers', async () => {
    let cutOff = 0;
    const onCutOff = () => {
      cutOff += 1;
    };
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'type', input: true, signal, timeoutMs: 100, onCutOff })).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(call(() => later({ ok: true, data: {} }, 2_000), { label: 'type', input: true, signal: controller.signal, timeoutMs: 5_000, onCutOff })).rejects.toMatchObject({ code: 'CANCELLED' });
    await call(() => Promise.resolve({ ok: true, data: {} }), { label: 'type', input: true, signal, timeoutMs: 1_000, onCutOff });
    expect(cutOff).toBe(2);
  });

  it('wraps synchronous throws from start() as ENGINE_FAILURE and cleans up abort listeners', async () => {
    const controller = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      added += 1;
      return origAdd(...args);
    }) as typeof origAdd;
    controller.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removed += 1;
      return origRemove(...args);
    }) as typeof origRemove;

    await expect(
      call(
        () => {
          throw new TypeError('InvalidArg: bad option');
        },
        { label: 'drag', input: true, signal: controller.signal, timeoutMs: 5_000 },
      ),
    ).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      message: expect.stringContaining('InvalidArg: bad option'),
    });
    expect(added).toBe(1);
    expect(removed).toBe(1);
  });

  it('keeps waiting past settleOnCutOffMs while isCleanupPending reports button pressed and surfaces buttonStuck failures', async () => {
    // Delays release past settleOnCutOffMs (30ms) while isCleanupPending is true.
    {
      const controller = new AbortController();
      const events: string[] = [];
      let pressed = true;
      let finish: (() => void) | undefined;
      const pending = call(
        () =>
          new Promise((resolve) => {
            events.push('down');
            finish = () => {
              setTimeout(() => {
                events.push('up');
                pressed = false;
                resolve({ ok: false, error: { code: 'TIMEOUT', message: 'cancelled', disposition: { delivery: 'delivered_unverified' } } });
              }, 90);
            };
          }),
        {
          label: 'dragTo',
          input: true,
          signal: controller.signal,
          timeoutMs: 5_000,
          onCutOff: () => {
            events.push('cancel');
            finish?.();
          },
          settleOnCutOffMs: 30,
          isCleanupPending: () => pressed,
        },
      );
      setTimeout(() => controller.abort(), 15);
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(events).toEqual(['down', 'cancel', 'up']);
    }

    // Surfaces a mouse-up failure reported with details.buttonStuck instead of generic CANCELLED.
    {
      const controller = new AbortController();
      let finish: (() => void) | undefined;
      const pending = call(
        () =>
          new Promise((resolve) => {
            finish = () => {
              setTimeout(() => {
                resolve({
                  ok: false,
                  error: {
                    code: 'TIMEOUT',
                    message: 'cancelled; releasing the mouse button also failed: SendInput refused',
                    disposition: { delivery: 'delivered_unverified' },
                    details: { buttonStuck: true },
                  },
                });
              }, 20);
            };
          }),
        {
          label: 'dragTo',
          input: true,
          signal: controller.signal,
          timeoutMs: 5_000,
          onCutOff: () => finish?.(),
          settleOnCutOffMs: 200,
        },
      );
      setTimeout(() => controller.abort(), 15);
      await expect(pending).rejects.toMatchObject({
        code: 'ACTION_MAY_HAVE_COMMITTED',
        message: expect.stringContaining('SendInput refused'),
      });
    }
  });
});

/** Every function of `DesktopDriver`; `satisfies` fails the typecheck when the interface gains or loses one. */
const NATIVE_FUNCTIONS = [
  'status',
  'screenLocked',
  'processStarted',
  'inDock',
  'processesCarrying',
  'forgetProcess',
  'launch',
  'runningCopies',
  'reopen',
  'listWindows',
  'snapshot',
  'statusItems',
  'act',
  'inputId',
  'inputPressed',
  'cancelInput',
  'press',
  'checkCombo',
  'releaseClipboard',
  'focusWindow',
  'closeWindow',
  'pointer',
  'drag',
  'menuBar',
  'menuLevel',
  'menuClick',
  'screenshot',
] as const satisfies readonly Exclude<keyof DesktopDriver, 'version'>[];
type Missing = Exclude<Exclude<keyof DesktopDriver, 'version'>, (typeof NATIVE_FUNCTIONS)[number]>;
void (true satisfies [Missing] extends [never] ? true : Missing);

describe('loadNativeDriver', () => {
  // Skipped wherever no addon was built, but never in CI's `native` job, which sets REQUIRE_DESKTOP_NATIVE once it built one.
  // It runs only on a checkout build, which the loader must take before a platform package a canary left behind.
  it.skipIf(process.env.REQUIRE_DESKTOP_NATIVE !== '1' && !existsSync(new URL(`../../desktop.${process.platform}-${process.arch}.node`, import.meta.url)))(
    'names the build it loaded and keeps every native function callable',
    () => {
      const driver = loadNativeDriver();
      expect(driver.version).toBe('checkout build');
      expect(typeof driver.status().accessibility).toBe('boolean');
      // The loader casts the addon to the types its build wrote (`native.ts`): one built from other sources would fail only on a real app.
      for (const name of NATIVE_FUNCTIONS) expect(typeof driver[name], name).toBe('function');
      // Input ids come from the addon, which every worker thread of the process shares with its cancel marks.
      const first = driver.inputId();
      expect(driver.inputId()).toBeGreaterThan(first);
    },
  );

  it.each([
    ['linux', 'x64'],
    ['win32', 'arm64'],
  ] as const)('reports %s on %s as unsupported: no driver is built for it', (platform, arch) => {
    const real = { platform: Object.getOwnPropertyDescriptor(process, 'platform'), arch: Object.getOwnPropertyDescriptor(process, 'arch') };
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    Object.defineProperty(process, 'arch', { value: arch, configurable: true });
    try {
      expect(() => loadNativeDriver()).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining(`no native driver for ${platform} on ${arch}`) }));
    } finally {
      if (real.platform !== undefined) Object.defineProperty(process, 'platform', real.platform);
      if (real.arch !== undefined) Object.defineProperty(process, 'arch', real.arch);
    }
  });
});
