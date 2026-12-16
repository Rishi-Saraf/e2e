/**
 * Session adapter for interactive `run_code`: reads and actions that target
 * `FIRST_SCREEN` stay on the first screen while it is open (even when another
 * window or popup takes focus, with zero extra window listings), and fall back
 * to the active open screen only when the engine reports that the first screen
 * has closed while another screen remains open. Window lifecycle commands and
 * status/log history (`close`, `focus`, `isClosed`, `isActive`, `logs`, `errors`)
 * stay strictly pinned to the first screen.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreenshotOptions, EngineStepFactory } from '../engine/index.ts';
import { isPendingError } from '../engine/pending-errors.ts';
import { EngineError, type SessionCall, type TargetSession } from '../engine/surface.ts';
import { asEngineError, isE2EError } from '../internal/errors.ts';

/** Canonical message fragment emitted by engines before dispatch when `FIRST_SCREEN` has closed while another screen remains open. */
const CLOSED_FIRST_SCREEN_MESSAGE = 'the first screen, the one `screen` stays on, has closed';

/** Options for adapting a session's `FIRST_SCREEN` fallback. */
interface FirstScreenFallbackOptions {
  /** Called when an operation targeting `FIRST_SCREEN` falls back to the active screen. */
  readonly onFallback?: (() => void) | undefined;
}

const fallbackStepWrappers = new WeakMap<TargetSession, (inner: EngineStepFactory) => EngineStepFactory>();

/** Returns the step-factory wrapper for an adapted session, or `undefined` for an unadapted session. */
export function firstScreenFallbackStepWrapper(session: TargetSession): ((inner: EngineStepFactory) => EngineStepFactory) | undefined {
  return fallbackStepWrappers.get(session);
}

/** Strips `screenId` from an operation so the engine targets the active screen. */
function withoutScreen<O extends SessionCall>(operation: O): O {
  const { screenId: _screen, ...rest } = operation;
  return rest as O;
}

/**
 * Returns `operation` with the budget remaining since `startedAt`, throwing
 * `OPERATION_TIMEOUT` when the initial attempt spent the whole budget so
 * nothing is dispatched after the deadline.
 */
function leftSince<O extends SessionCall>(operation: O, startedAt: number): O {
  const timeoutMs = operation.timeoutMs - (Date.now() - startedAt);
  if (timeoutMs <= 0) {
    throw new EngineError('OPERATION_TIMEOUT', 'the first engine call spent the whole budget; nothing was sent', { retryable: false });
  }
  return { ...operation, timeoutMs };
}

/**
 * True only when `cause` is the non-engine `ACTION_FAILED` refusal that engines
 * emit before dispatching input when `FIRST_SCREEN` has closed while another
 * screen remains open. Excludes `EngineError` (including `ACTION_MAY_HAVE_COMMITTED`
 * and `OPERATION_TIMEOUT`), pending engine errors, and inaccessible-window errors.
 */
function isClosedFirstScreenError(cause: unknown): boolean {
  if (asEngineError(cause) !== undefined || isPendingError(cause)) return false;
  return isE2EError(cause) && cause.code === 'ACTION_FAILED' && cause.message.includes(CLOSED_FIRST_SCREEN_MESSAGE);
}

/**
 * Runs `run(operation)` on `FIRST_SCREEN` directly (no extra `windows.list`
 * round-trip while the first screen is open) and falls back to the active open
 * screen (`screenId: undefined`) only when the engine confirms before dispatch
 * that the first screen has closed while another screen remains open.
 */
async function withFirstFallback<T, O extends SessionCall>(
  session: TargetSession,
  operation: O,
  onFallback: (() => void) | undefined,
  run: (next: O) => Promise<T>,
): Promise<T> {
  if (operation.screenId !== FIRST_SCREEN) return run(operation);
  if (operation.diagnostic !== true) session.throwPending();
  const startedAt = Date.now();
  try {
    return await run(operation);
  } catch (cause) {
    if (operation.signal.aborted || !isClosedFirstScreenError(cause)) throw cause;
    const remaining = leftSince(operation, startedAt);
    onFallback?.();
    return run(withoutScreen(remaining));
  }
}

/**
 * Wraps `session` so `FIRST_SCREEN` reads and actions fall back to the active
 * open screen after the first screen closes while another screen remains open.
 */
export function followClosedFirstScreen(session: TargetSession, options?: FirstScreenFallbackOptions): TargetSession {
  const onFallback = options?.onFallback;
  const wrapStep =
    (innerStep: EngineStepFactory): EngineStepFactory =>
    (stepOptions, run) =>
      innerStep(stepOptions, (call, ...args) =>
        withFirstFallback(session, call, onFallback, (next) => run(next, ...args)),
      );

  const adapted: TargetSession = {
    get verbs() {
      return session.verbs;
    },
    get actions() {
      return session.actions;
    },
    get pointerActions() {
      return session.pointerActions;
    },
    get tapModifiers() {
      return session.tapModifiers;
    },
    get reportsLogs() {
      return session.reportsLogs;
    },
    get reportsErrors() {
      return session.reportsErrors;
    },
    get domClasses() {
      return session.domClasses;
    },
    get measuresViewport() {
      return session.measuresViewport;
    },
    observe: (operation, observeOptions) =>
      withFirstFallback(session, operation, onFallback, (next) => session.observe(next, observeOptions)),
    locateNodes: (expression, operation) =>
      withFirstFallback(session, operation, onFallback, (next) => session.locateNodes(expression, next)),
    viewportIntersection: (ref, operation) =>
      withFirstFallback(session, operation, onFallback, (next) => session.viewportIntersection(ref, next)),
    perform: (ref, action, operation) =>
      withFirstFallback(session, operation, onFallback, (next) => session.perform(ref, action, next)),
    swipe: (direction, momentum, operation, continuation) =>
      withFirstFallback(session, operation, onFallback, (next) => session.swipe(direction, momentum, next, continuation)),
    rootRef: (operation) =>
      withFirstFallback(session, operation, onFallback, (next) => session.rootRef(next)),
    performAt: (point, action, operation) =>
      withFirstFallback(session, operation, onFallback, (next) => session.performAt(point, action, next)),
    keyboard: {
      type: (text, typeOptions, operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.keyboard.type(text, typeOptions, next)),
      press: (key, operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.keyboard.press(key, next)),
      dismiss: (operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.keyboard.dismiss(next)),
    },
    app: {
      // `navigate` keeps `FIRST_SCREEN` so web's documented revival of a closed first tab stays intact.
      navigate: (url, operation, navOptions) => session.app.navigate(url, operation, navOptions),
      back: (operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.app.back(next)),
      resize: (size, operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.app.resize(size, next)),
      switchTab: (index, operation) => session.app.switchTab(index, operation),
      closeTab: (index, operation) => session.app.closeTab(index, operation),
      get hasOpen() {
        return session.app.hasOpen;
      },
      open: (operation, openOptions) => session.app.open(operation, openOptions),
      close: (operation) => session.app.close(operation),
      reset: (operation) => session.app.reset(operation),
    },
    windows: {
      get addressable() {
        return session.windows.addressable;
      },
      get opens() {
        return session.windows.opens;
      },
      list: (operation) => session.windows.list(operation),
      // `focus` and `close` stay strictly pinned so `screen.close()` stays idempotent and never closes an unrelated window.
      focus: (id, operation) => session.windows.focus(id, operation),
      close: (id, operation) => session.windows.close(id, operation),
      open: (operation) => session.windows.open(operation),
      get hasUrl() {
        return session.windows.hasUrl;
      },
      url: (operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.windows.url(next)),
      title: (operation) =>
        withFirstFallback(session, operation, onFallback, (next) => session.windows.title(next)),
    },
    artifacts: {
      get screenshot() {
        const fn = session.artifacts.screenshot;
        return fn === undefined
          ? undefined
          : (label: string | undefined, operation: SessionCall, screenshotOptions?: EngineScreenshotOptions) =>
              withFirstFallback(session, operation, onFallback, (next) => fn(label, next, screenshotOptions));
      },
      get startVideo() {
        return session.artifacts.startVideo;
      },
      get stopVideo() {
        return session.artifacts.stopVideo;
      },
    },
    get appLog() {
      return session.appLog;
    },
    get screens() {
      return session.screens;
    },
    get environment() {
      return session.environment;
    },
    get downloads() {
      return session.downloads;
    },
    get captureState() {
      return session.captureState;
    },
    get restoreState() {
      return session.restoreState;
    },
    throwPending: () => session.throwPending(),
    verify: (operation, run) => session.verify(operation, run),
    settle: (operation) => session.settle(operation),
    close: (operation) => session.close(operation),
    extend: (step, screen) => session.extend(step, screen),
  };

  fallbackStepWrappers.set(adapted, wrapStep);

  return adapted;
}
