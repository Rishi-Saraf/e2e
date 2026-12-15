/**
 * The window `Budget.send` opens around one input: whether the input may
 * still go out, which stops once its operation ends, and when it counts as
 * sent. A page library call that first waits for the library's install
 * checks the window before it sends the call itself, so an action whose
 * step timed out during the install never reaches the page after its caller
 * stopped waiting, and is not reported as one that may have reached it.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** One input's window. */
export interface InputWindow {
  /** Throws once the input may no longer go out, with the error its caller reports for that: a timeout or a cancellation. */
  check(): void;
  /**
   * Holds the input as not sent until the returned function runs. Only a
   * step taken as the input starts can hold it: one that sends nothing yet
   * (the library's install), before any other command of the input.
   */
  hold(): () => void;
}

const windows = new AsyncLocalStorage<InputWindow>();

/** Runs `work` with every input it sends held to `window`. */
export function withInputWindow<T>(window: InputWindow, work: () => T): T {
  return windows.run(window, work);
}

/** What a wait's own page call throws once its wait ended: the wait reads it as time up, not as a failure. */
export class WaitEnded extends Error {
  constructor() {
    super('not sent: its wait ended before the page library call');
    this.name = 'WaitEnded';
  }
}

/** A window that only closes, with `WaitEnded`: for a wait's own page calls, such as a scroll, which no budget counts. */
export function closingWindow(open: () => boolean): InputWindow {
  return {
    check: () => {
      if (!open()) throw new WaitEnded();
    },
    hold: () => () => undefined,
  };
}

/** Throws when the current async context sends for an input whose window closed; does nothing outside any input. */
export function checkInputWindow(): void {
  windows.getStore()?.check();
}

/** Holds the current input as not sent; the returned function marks it sent. Does nothing outside an input. */
export function holdInput(): () => void {
  return windows.getStore()?.hold() ?? (() => undefined);
}
