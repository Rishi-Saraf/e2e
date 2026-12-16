import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { typeText } from '../../src/page-members.ts';

/** A page whose keyboard records what each `type` was given, aborting `controller` once `after` characters went out. */
function typing(controller: AbortController, after: number): { readonly page: Pick<Page, 'keyboard'>; readonly typed: string[] } {
  const typed: string[] = [];
  const keyboard = {
    type: async (text: string) => {
      typed.push(text);
      if (typed.length === after) controller.abort(new Error('cancelled'));
    },
  };
  return { page: { keyboard } as unknown as Pick<Page, 'keyboard'>, typed };
}

describe('screen.keyboard.type', () => {
  it('stops a paced typing between characters once its signal aborts', async () => {
    const controller = new AbortController();
    const { page, typed } = typing(controller, 2);
    await expect(typeText(page, 'hunter2', 5, controller.signal)).rejects.toThrow('cancelled');
    expect(typed).toEqual(['h', 'u']);
  });

  it('types unpaced text in one call', async () => {
    const controller = new AbortController();
    const { page, typed } = typing(controller, 99);
    await typeText(page, 'hello', 0, controller.signal);
    expect(typed).toEqual(['hello']);
  });
});
