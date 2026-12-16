/**
 * Session adapter for interactive `run_code`: operations that target
 * `FIRST_SCREEN` stay on the first screen while it is open (even when another
 * window or popup takes focus), and fall back to the active open screen once
 * the first screen has closed while another screen remains open.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import type { EngineScreenList, EngineScreenshotOptions, EngineStepFactory } from '../engine/index.ts';
import { withScreenSteps } from '../engine/results.ts';
import { diagnosticCall, type EngineCall, type EngineStorageData, type SessionCall, type TargetSession } from '../engine/surface.ts';
import { classifyError } from '../internal/errors.ts';

/** Options for adapting a session's `FIRST_SCREEN` fallback. */
interface FirstScreenFallbackOptions {
  /** Called when an operation targeting `FIRST_SCREEN` falls back to the active screen. */
  readonly onFallback?: (() => void) | undefined;
}

/** Strips `screenId` from an operation so the engine targets the active screen. */
function withoutScreen<O extends SessionCall>(operation: O, remainingMs?: number): O {
  const { screenId: _screen, ...rest } = operation;
  return (remainingMs === undefined ? rest : { ...rest, timeoutMs: remainingMs }) as O;
}

/** Returns the active open screen's id from a listing, falling back to the first open screen. */
function activeScreenId(listed: EngineScreenList): string | undefined {
  if (listed.activeId !== undefined && listed.screens.some((each) => each.id === listed.activeId)) {
    return listed.activeId;
  }
  return listed.screens[0]?.id;
}

/**
 * Returns the active open screen's id when the first screen has closed while
 * another screen remains open; `undefined` otherwise (first screen still open,
 * no screens open, or listing failed).
 */
async function fallbackScreenId(session: TargetSession, operation: SessionCall): Promise<string | undefined> {
  if (!session.windows.addressable || operation.signal.aborted) return undefined;
  try {
    const listed = await session.windows.list(diagnosticCall(withoutScreen(operation)));
    if (listed.screens.length === 0) return undefined;
    if (listed.primaryId !== undefined && listed.screens.some((each) => each.id === listed.primaryId)) return undefined;
    return activeScreenId(listed);
  } catch {
    return undefined;
  }
}

/**
 * Runs `run(operation)` and, when it targets `FIRST_SCREEN` and fails with
 * `ACTION_FAILED` because the first screen closed while another screen is open,
 * retries on the active screen (`screenId: undefined`).
 */
async function withFirstFallback<T, O extends SessionCall>(
  session: TargetSession,
  operation: O,
  onFallback: (() => void) | undefined,
  run: (next: O) => Promise<T>,
): Promise<T> {
  if (operation.screenId !== FIRST_SCREEN) return run(operation);
  const startedAt = Date.now();
  try {
    return await run(operation);
  } catch (cause) {
    if (classifyError(cause).code !== 'ACTION_FAILED') throw cause;
    const fallback = await fallbackScreenId(session, operation);
    if (fallback === undefined) throw cause;
    onFallback?.();
    const remaining = Math.max(1, operation.timeoutMs - (Date.now() - startedAt));
    return run(withoutScreen(operation, remaining));
  }
}

/**
 * Runs a screen-id window command (`focus` or `close`) and, when `id` is
 * `FIRST_SCREEN` and fails because the first screen closed while another screen
 * is open, retries with the active screen's id.
 */
async function withFirstWindowId(
  session: TargetSession,
  id: string,
  operation: EngineCall,
  onFallback: (() => void) | undefined,
  run: (nextId: string, nextOp: EngineCall) => Promise<void>,
): Promise<void> {
  if (id !== FIRST_SCREEN) return run(id, operation);
  const startedAt = Date.now();
  try {
    return await run(id, operation);
  } catch (cause) {
    if (classifyError(cause).code !== 'ACTION_FAILED') throw cause;
    const fallback = await fallbackScreenId(session, operation);
    if (fallback === undefined) throw cause;
    onFallback?.();
    const remaining = Math.max(1, operation.timeoutMs - (Date.now() - startedAt));
    return run(fallback, withoutScreen(operation, remaining));
  }
}

/**
 * Wraps `session` so `FIRST_SCREEN` operations fall back to the active open
 * screen after the first screen closes while another screen remains open.
 */
export function followClosedFirstScreen(session: TargetSession, options?: FirstScreenFallbackOptions): TargetSession {
  const onFallback = options?.onFallback;
  const fallbackStep =
    (innerStep: EngineStepFactory): EngineStepFactory =>
    (stepOptions, run) =>
      innerStep(stepOptions, (call, ...args) =>
        withFirstFallback(session, call, onFallback, (next) => run(next, ...args)),
      );
  const captureState = session.captureState;
  const restoreState = session.restoreState;

  return {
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
      navigate: (url, operation, navOptions) =>
        withFirstFallback(session, operation, onFallback, (next) => session.app.navigate(url, next, navOptions)),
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
      async list(operation) {
        const listed = await session.windows.list(operation);
        if (listed.screens.length > 0 && (listed.primaryId === undefined || !listed.screens.some((each) => each.id === listed.primaryId))) {
          return { ...listed, primaryId: activeScreenId(listed) };
        }
        return listed;
      },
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
        const fn = session.artifacts.startVideo;
        return fn === undefined
          ? undefined
          : (operation: SessionCall) =>
              withFirstFallback(session, operation, onFallback, (next) => fn(next));
      },
      get stopVideo() {
        const fn = session.artifacts.stopVideo;
        return fn === undefined
          ? undefined
          : (operation: EngineCall, stopOptions?: { readonly discard?: boolean }) =>
              withFirstFallback(session, operation, onFallback, (next) => fn(next, stopOptions));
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
    ...(captureState === undefined
      ? {}
      : {
          captureState: (operation: EngineCall) =>
            withFirstFallback(session, operation, onFallback, (next) => captureState(next)),
        }),
    ...(restoreState === undefined
      ? {}
      : {
          restoreState: (state: EngineStorageData, operation: SessionCall) =>
            withFirstFallback(session, operation, onFallback, (next) => restoreState(state, next)),
        }),
    throwPending: () => session.throwPending(),
    verify: (operation, run) => session.verify(operation, run),
    settle: (operation) => session.settle(operation),
    close: (operation) => session.close(operation),
    extend(step, screen) {
      const extension = session.extend(step, screen);
      if (extension === undefined) return undefined;
      return withScreenSteps(extension, fallbackStep);
    },
  };
}
