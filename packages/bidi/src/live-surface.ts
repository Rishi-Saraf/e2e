/**
 * `surfaceOf(engine)`: escape hatch to the live WebDriver BiDi session behind
 * a `bidi()` handle. Scoped to the context handle that was open when the live
 * surface was bound: once that handle closes, every accessor and `send`/`on`
 * throws `INVALID_STATE` (even after a later context opens), and any listener
 * registered through `on` stops automatically on close.
 */

import { invalidState } from './errors.ts';
import type { ResolvedBidiOptions } from './options.ts';
import type { BidiConnection } from './protocol/connection.ts';
import { BidiSurface } from './surface.ts';
import { openHandles } from './worker.ts';

/** Live WebDriver BiDi surface behind one `bidi()` context. */
export interface BidiLiveSurface {
  /** Active tab's WebDriver BiDi browsing context id; throws `INVALID_STATE` when no tab is open or the context closed. */
  readonly context: () => string;
  /** The context's WebDriver BiDi user context id; throws `INVALID_STATE` when the context closed. */
  readonly userContext: () => string;
  /** Sends a WebDriver BiDi command over this context's connection. */
  readonly send: BidiConnection['send'];
  /** Subscribes to a WebDriver BiDi event until the returned unsubscribe runs or this context closes. */
  readonly on: BidiConnection['on'];
}

/** Maps each handle `bidi()` returned to its resolved options so `surfaceOf(engine)` locates its open contexts. */
const optionsOf = new WeakMap<object, ResolvedBidiOptions>();

/** Associates a `bidi()` engine handle with its resolved options. */
export function registerEngineOptions(handle: object, options: ResolvedBidiOptions): void {
  optionsOf.set(handle, options);
}

/**
 * Returns the live WebDriver BiDi surface of a `bidi()` engine handle or an
 * open `BidiSurface`, or `undefined` for any other engine or value.
 */
export function surfaceOf(engine: unknown): BidiLiveSurface | undefined {
  let captured: BidiSurface | undefined;
  let lookup: (() => BidiSurface | undefined) | undefined;
  if (engine instanceof BidiSurface) {
    captured = engine;
  } else if (typeof engine === 'object' && engine !== null) {
    const options = optionsOf.get(engine);
    if (options === undefined) return undefined;
    // Bind immediately to the open context when called during a running test; otherwise bind on first use.
    captured = openHandles(options)[0];
    lookup = () => openHandles(options)[0];
  } else {
    return undefined;
  }

  const bound = (): BidiSurface => {
    if (captured === undefined) {
      captured = lookup?.();
      if (captured === undefined) {
        throw invalidState('no context of this bidi() engine is open in this process: read it while a test runs on the target');
      }
    }
    if (captured.isClosed) {
      throw invalidState('the bidi() context this surfaceOf() handle was bound to has closed');
    }
    return captured;
  };

  return {
    context: () => bound().requireShownTab().context,
    userContext: () => bound().currentUserContext(),
    send: ((method: Parameters<BidiConnection['send']>[0], params: Parameters<BidiConnection['send']>[1]) =>
      bound().liveConnection().send(method, params)) as BidiConnection['send'],
    on: ((event: Parameters<BidiConnection['on']>[0], handler: Parameters<BidiConnection['on']>[1]) =>
      bound().followForHandle(event, handler)) as BidiConnection['on'],
  };
}
