import { describe, expect, it } from 'vitest';
import { DialogRouter, type Dialog, type OpenedDialog } from '../../src/dialogs.ts';

const opened = (message: string): OpenedDialog => ({ type: 'alert', message, defaultValue: '', answer: () => Promise.resolve() });

describe('DialogRouter', () => {
  it('reports every unhandled dialog through onError as it is dismissed', () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    router.dispatch(opened('hello'));
    router.dispatch(opened('again'));
    expect(reported.map(({ message }) => message)).toEqual([expect.stringMatching(/unhandled alert dialog: hello/), expect.stringMatching(/unhandled alert dialog: again/)]);
  });

  it('sends one answer when a handler calls accept and dismiss at once', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add(async (dialog) => {
      await Promise.all([dialog.accept(), dialog.dismiss()]);
    });
    router.dispatch({ ...opened('both'), answer: async (accept) => {
      answers.push(accept);
      await new Promise((resolve) => setImmediate(resolve));
    } });
    await router.settled();
    expect(answers).toEqual([true]);
    // The refused second call and the handler failing with it are one error, reported once.
    expect(reported.map(({ message }) => message)).toEqual([expect.stringMatching(/already answered/)]);
  });

  it('reports an answer a handler started without awaiting it, once that answer failed', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add((dialog) => {
      void dialog.accept();
    });
    router.dispatch({ ...opened('unawaited'), answer: async (accept) => {
      answers.push(accept);
      await new Promise((resolve) => setImmediate(resolve));
      if (accept) throw new Error('the browser refused the answer');
    } });
    await router.settled();
    expect(answers).toEqual([true, false]);
    expect(reported.at(0)?.message).toMatch(/refused/);
  });

  it('reports a second answer a handler started without awaiting either', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    router.add((dialog) => {
      void dialog.accept();
      void dialog.dismiss();
    });
    router.dispatch({ ...opened('both unawaited'), answer: async (accept) => {
      answers.push(accept);
      await new Promise((resolve) => setImmediate(resolve));
    } });
    await router.settled();
    expect(answers).toEqual([true]);
    expect(reported.at(0)?.message).toMatch(/already answered/);
  });

  it('refuses a kept callback once the router dismissed the dialog itself', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    let kept: Dialog | undefined;
    router.add((dialog) => {
      kept = dialog;
    });
    router.dispatch({ ...opened('kept'), answer: (accept) => {
      answers.push(accept);
      return Promise.resolve();
    } });
    await router.settled();
    expect(reported.at(0)?.message).toMatch(/returned without calling accept or dismiss/);
    await expect(kept!.accept('late')).rejects.toThrow(/already answered/);
    expect(answers).toEqual([false]);
  });

  it('refuses a kept callback once the router dismissed the dialog of a failed handler', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    const answers: boolean[] = [];
    let kept: Dialog | undefined;
    router.add((dialog) => {
      kept = dialog;
      throw new Error('the handler broke');
    });
    router.dispatch({ ...opened('broken'), answer: (accept) => {
      answers.push(accept);
      return Promise.resolve();
    } });
    await router.settled();
    expect(reported.at(0)?.message).toMatch(/the handler broke/);
    await expect(kept!.dismiss()).rejects.toThrow(/already answered/);
    expect(answers).toEqual([false]);
  });

  it('reports nothing once the handle closed, from a handler still running', async () => {
    const reported: Error[] = [];
    const router = new DialogRouter((error) => reported.push(error));
    let release: () => void = () => undefined;
    router.add(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error('late handler failure');
    });
    router.dispatch(opened('late'));
    router.close();
    release();
    await router.settled();
    router.dispatch(opened('after'));
    await router.settled();
    expect(reported).toEqual([]);
  });
});
