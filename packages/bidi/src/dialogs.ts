/**
 * Native dialogs of one handle (alert, confirm, prompt, beforeunload), as
 * the web engine routes them: the newest handler a test registered answers
 * each one, and a dialog with none is dismissed, so a page never hangs on
 * one a test did not expect. Its failure goes to `EngineOpenOptions.onEvent`
 * as an `error` event at once, which core throws from the next step.
 */

import { EngineError, isE2EError } from '@e2e-dev/core/engine';

/** A native dialog as a test's handler sees it. */
export interface Dialog {
  /** The native dialog kind, independent of its message. */
  readonly type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  /** The dialog's text. */
  readonly message: string;
  /** The text a prompt shows in its field before anyone types; empty for the other kinds. */
  readonly defaultValue: string;
  /** Accepts the dialog once, with `text` in a prompt's field. */
  accept(text?: string): Promise<void>;
  /** Dismisses the dialog once. */
  dismiss(): Promise<void>;
}

/** What answers dialogs: always accept, always dismiss, or a function that decides. */
export type DialogHandler = 'accept' | 'dismiss' | ((dialog: Dialog) => void | Promise<void>);

/** One dialog the browser opened, and how to answer it. */
export interface OpenedDialog {
  readonly type: Dialog['type'];
  readonly message: string;
  readonly defaultValue: string;
  answer(accept: boolean, text?: string): Promise<void>;
}

export class DialogRouter {
  private handlers: { readonly handler: DialogHandler }[] = [];
  private readonly running = new Set<Promise<void>>();
  /** Set once the handle closed: a handler still running reports nothing more. */
  private closed = false;

  /** `onError` takes the failure a dialog left: one nothing answered, or whose handler failed. */
  constructor(private readonly onError: (error: Error) => void) {}

  /** Registers a handler (the newest wins) and returns its unsubscribe. */
  add(handler: DialogHandler): () => void {
    const registration = { handler };
    this.handlers.push(registration);
    return () => {
      this.handlers = this.handlers.filter((entry) => entry !== registration);
    };
  }

  /** Resolves once every handler running now has returned. */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled(this.running);
  }

  /** Forgets every handler: the handle closed, and nothing it still runs reports. */
  close(): void {
    this.handlers = [];
    this.closed = true;
  }

  /** Routes one dialog to the newest handler. */
  dispatch(dialog: OpenedDialog): void {
    const { running } = this;
    const work = this.route(dialog).finally(() => running.delete(work));
    running.add(work);
  }

  private async route(dialog: OpenedDialog): Promise<void> {
    const handler = this.handlers.at(-1)?.handler;
    // A refused second answer reaches both the handler's call and, through a handler that awaited it, the catch below: it is reported once.
    const reported = new WeakSet<Error>();
    const fail = (error: Error): void => {
      if (this.closed || reported.has(error)) return;
      reported.add(error);
      this.onError(error);
    };
    if (handler === undefined) {
      fail(new EngineError('INVALID_STATE', `unhandled ${dialog.type} dialog: ${dialog.message}`, { retryable: false }));
      await dialog.answer(false).catch(() => undefined);
      return;
    }
    /** The handler's one answer once it gave it, still in flight or settled. */
    let given: Promise<void> | undefined;
    /** Sends the handler's one answer: a second call fails, as the web engine's does, and never reaches the browser. */
    const decide = async (accept: boolean, text?: string): Promise<void> => {
      if (given !== undefined) throw new EngineError('INVALID_STATE', `the ${dialog.type} dialog was already answered`, { retryable: false });
      given = dialog.answer(accept, text);
      await given;
    };
    /**
     * The handler's call. A handler that does not await it (`void dialog.accept()`)
     * leaves no unhandled rejection: the router reports a refused second answer
     * here, and the first answer's failure once the handler returns.
     */
    const call = (accept: boolean, text?: string): Promise<void> => {
      const second = given !== undefined;
      const answering = decide(accept, text);
      answering.catch((error: unknown) => {
        if (second) fail(error instanceof Error ? error : new Error(String(error)));
      });
      return answering;
    };
    const shown: Dialog = {
      type: dialog.type,
      message: dialog.message,
      defaultValue: dialog.defaultValue,
      accept: (text) => call(true, text),
      dismiss: () => call(false),
    };
    try {
      if (handler === 'accept') await dialog.answer(true);
      else if (handler === 'dismiss') await dialog.answer(false);
      else {
        await handler(shown);
        // A handler can return before the answer it started settles: the dialog is answered only once that answer is.
        if (given !== undefined) await given;
        else {
          // The router's dismissal is the dialog's one answer: a callback the handler kept and calls later is refused and never reaches the browser, where it could answer a newer prompt.
          given = dialog.answer(false);
          await given.catch(() => undefined);
          fail(new EngineError('INVALID_STATE', `dialog handler returned without calling accept or dismiss for ${dialog.type} dialog: ${dialog.message}`, { retryable: false }));
        }
      }
    } catch (cause) {
      fail(isE2EError(cause) || cause instanceof EngineError ? cause : new EngineError('ENGINE_FAILURE', `dialog handler failed: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause }));
      // A handler that failed while its answer was in flight (a second call beside the first) has answered: dismiss only when the browser took none.
      const took = given === undefined ? false : await given.then(() => true, () => false);
      if (!took) {
        given = dialog.answer(false);
        await given.catch(() => undefined);
      }
    }
  }
}
