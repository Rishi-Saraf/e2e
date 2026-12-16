/**
 * Session adapter for interactive `run_code`: operations that target
 * `FIRST_SCREEN` stay on the first screen while it is open (even when another
 * window or popup takes focus), and fall back to the active open screen once
 * the first screen has closed while another screen remains open.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreenList, EngineScreenshotOptions, EngineStepFactory } from '../engine/index.ts';
import { withScreenSteps } from '../engine/results.ts';
import { diagnosticCall, EngineError, type EngineCall, type SessionCall, type TargetSession } from '../engine/surface.ts';

/** Options for adapting a session's `FIRST_SCREEN` fallback. */
interface FirstScreenFallbackOptions {
  /** Called when an operation or read targeting `FIRST_SCREEN` falls back to the active screen. */
  readonly onFallback?: (() => void) | undefined;
}

/** Internal hooks exposed by a `followClosedFirstScreen` wrapper for screen status, logs, and extensions. */
interface FirstScreenFallbackHook {
  /**
   * Resolves the active open screen's id when the first screen has closed while
   * another screen remains open; `undefined` otherwise. Calls `notify()` when
   * falling back.
   */
  readonly resolve: (operation: SessionCall) => Promise<string | undefined>;
  /** Notifies the caller that a `FIRST_SCREEN` call fell back to the active screen. */
  readonly notify: () => void;
  /** Wraps an engine step factory so `FIRST_SCREEN` screen/keyboard extension steps fall back cleanly. */
  readonly wrapStep: (inner: EngineStepFactory) => EngineStepFactory;
}

const fallbackHooks = new WeakMap<TargetSession, FirstScreenFallbackHook>();

/** Returns the fallback hook for an adapted session, or `undefined` for an unadapted session. */
export function firstScreenFallbackHook(session: TargetSession): FirstScreenFallbackHook | undefined {
  return fallbackHooks.get(session);
}

/** Strips `screenId` from an operation so the engine targets the active screen. */
function withoutScreen<O extends SessionCall>(operation: O): O {
  const { screenId: _screen, ...rest } = operation;
  return rest as O;
}

/**
 * Returns `operation` with the budget remaining since `startedAt`, throwing
 * `OPERATION_TIMEOUT` when the preceding listing spent the whole budget so
 * nothing is dispatched after the deadline.
 */
function leftSince<O extends SessionCall>(operation: O, startedAt: number): O {
  const timeoutMs = operation.timeoutMs - (Date.now() - startedAt);
  if (timeoutMs <= 0) {
    throw new EngineError('OPERATION_TIMEOUT', 'the first engine call spent the whole budget; nothing was sent', { retryable: false });
  }
  return { ...operation, timeoutMs };
}

/** Returns the active open screen's id from a listing, falling back to the first open screen. */
function activeScreenId(listed: EngineScreenList): string | undefined {
  if (listed.activeId !== undefined && listed.screens.some((each) => each.id === listed.activeId)) {
    return listed.activeId;
  }
  return listed.screens[0]?.id;
}

/**
 * Returns the active open screen's id when `listed` shows the first screen has
 * closed while another screen remains open; `undefined` otherwise.
 */
function closedFirstFallbackId(listed: EngineScreenList): string | undefined {
  if (listed.screens.length === 0) return undefined;
  if (listed.primaryId !== undefined && listed.screens.some((each) => each.id === listed.primaryId)) return undefined;
  return activeScreenId(listed);
}

/**
 * Inspects open windows before dispatching a `FIRST_SCREEN` operation.
 * Throws any pending engine error first (for non-diagnostic calls), checks
 * whether the first screen has closed while another window remains open, and
 * subtracts listing time from the operation budget so nothing dispatches after
 * the deadline.
 */
async function resolveFirstFallback<O extends SessionCall>(
  session: TargetSession,
  operation: O,
): Promise<{ readonly fallbackId: string | undefined; readonly remaining: O }> {
  if (operation.diagnostic !== true) session.throwPending();
  if (!session.windows.addressable) return { fallbackId: undefined, remaining: operation };
  const startedAt = Date.now();
  let listed: EngineScreenList;
  try {
    listed = await session.windows.list(diagnosticCall(withoutScreen(operation)));
  } catch (cause) {
    if (operation.signal.aborted) throw cause;
    return { fallbackId: undefined, remaining: leftSince(operation, startedAt) };
  }
  const remaining = leftSince(operation, startedAt);
  return { fallbackId: closedFirstFallbackId(listed), remaining };
}

/**
 * Pre-resolves `FIRST_SCREEN` before invoking `run` once: keeps `FIRST_SCREEN`
 * while the first screen is open (or no screens are open) and redirects to the
 * active open screen (`screenId: undefined`) once the first screen has closed
 * while another screen remains open. Never retries an already-dispatched call.
 */
async function withFirstFallback<T, O extends SessionCall>(
  session: TargetSession,
  operation: O,
  onFallback: (() => void) | undefined,
  run: (next: O) => Promise<T>,
): Promise<T> {
  if (operation.screenId !== FIRST_SCREEN) return run(operation);
  const { fallbackId, remaining } = await resolveFirstFallback(session, operation);
  if (fallbackId === undefined) return run(remaining);
  onFallback?.();
  return run(withoutScreen(remaining));
}

/**
 * Pre-resolves a screen-id window command (`focus` or `close`) when `id` is
 * `FIRST_SCREEN`, redirecting to the active open screen's id once the first
 * screen has closed while another screen remains open.
 */
async function withFirstWindowId(
  session: TargetSession,
  id: string,
  operation: EngineCall,
  onFallback: (() => void) | undefined,
  run: (nextId: string, nextOp: EngineCall) => Promise<void>,
): Promise<void> {
  if (id !== FIRST_SCREEN) return run(id, operation);
  const { fallbackId, remaining } = await resolveFirstFallback(session, operation);
  if (fallbackId === undefined) return run(id, remaining);
  onFallback?.();
  return run(fallbackId, withoutScreen(remaining));
}

/**
 * Wraps `session` so `FIRST_SCREEN` operations fall back to the active open
 * screen after the first screen closes while another screen remains open.
 */
export function followClosedFirstScreen(session: TargetSession, options?: FirstScreenFallbackOptions): TargetSession {
  const onFallback = options?.onFallback;
  const notify = (): void => onFallback?.();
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
      focus: (id, operation) =>
        withFirstWindowId(session, id, operation, onFallback, (nextId, nextOp) => session.windows.focus(nextId, nextOp)),
      close: (id, operation) =>
        withFirstWindowId(session, id, operation, onFallback, (nextId, nextOp) => session.windows.close(nextId, nextOp)),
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
    extend(step, screen) {
      const extension = session.extend(step, screen);
      if (extension === undefined) return undefined;
      return withScreenSteps(extension, wrapStep);
    },
  };

  fallbackHooks.set(adapted, {
    async resolve(operation) {
      if (!session.windows.addressable || operation.signal.aborted) return undefined;
      try {
        const listed = await session.windows.list(diagnosticCall(withoutScreen(operation)));
        const fallbackId = closedFirstFallbackId(listed);
        if (fallbackId !== undefined) notify();
        return fallbackId;
      } catch {
        return undefined;
      }
    },
    notify,
    wrapStep,
  });

  return adapted;
}
