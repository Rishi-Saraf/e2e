import { describe, expect, it } from 'vitest';
import { DialogRouter } from '../../src/dialogs.ts';

const dialog = (message: string, answers: boolean[]) => ({ type: 'confirm' as const, message, answer: (accept: boolean) => Promise.resolve(void answers.push(accept)) });

describe('DialogRouter', () => {
  it('reports a handler that failed, answering the dialog all the same, and survives a listener that throws', async () => {
    const answers: boolean[] = [];
    const router = new DialogRouter(() => {
      throw new Error('listener broke');
    });
    router.add(() => {
      throw new Error('handler broke');
    });
    expect(() => router.dispatch(dialog('Delete?', answers))).not.toThrow();
    await expect(router.settled()).resolves.toBeUndefined();
    expect(answers).toEqual([false]);
  });
});
