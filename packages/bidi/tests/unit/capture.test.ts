import { describe, expect, it } from 'vitest';
import { screenshotPng } from '../../src/capture.ts';
import type { MaskState } from '@e2e-dev/dom';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A 1x1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** What one browsing context answers to the mask calls; undefined throws in the page, as a document that is gone does. */
interface Scripted {
  readonly place: MaskState | undefined;
  readonly remove: MaskState | undefined;
}

const CLEAN: MaskState = { count: 0, boxes: '', placed: true };

/** A tab whose browser answers the mask calls of each context as `scripted` says, with `frames` as the tree before and after (`null`: the tree cannot be read). */
function fakeTab(scripted: Record<string, Scripted>, frames: { before: string[]; after: string[] | null }): Tab {
  let receive: (message: string) => void = () => undefined;
  let trees = 0;
  const answer = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
  const transport: BidiTransport = {
    send: (message) => {
      const command = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
      if (command.method === 'browsingContext.getTree') {
        const tree = trees === 0 ? frames.before : frames.after;
        trees += 1;
        if (tree === null) {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id: command.id, error: 'unknown error', message: 'the tree is gone' })));
          return;
        }
        const children = tree.map((context) => ({ context, children: [] }));
        answer(command.id, { contexts: [{ context: 'top', children }] });
        return;
      }
      if (command.method === 'browsingContext.captureScreenshot') {
        answer(command.id, { data: PNG.toString('base64') });
        return;
      }
      const name = command.params.arguments?.[0]?.value;
      const context = command.params.target?.context ?? '';
      const state = name === 'metrics' ? { width: 1, height: 1, scrollX: 0, scrollY: 0, pageWidth: 1, pageHeight: 1, devicePixelRatio: 1 } : name === 'placeMasks' ? scripted[context]?.place : scripted[context]?.remove;
      if (state === undefined) answer(command.id, { type: 'exception', realm: 'r', exceptionDetails: { text: 'the document is gone' } });
      else answer(command.id, { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(state) } });
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Tab(new BidiConnection(transport), 'top');
}

describe('masked capture', () => {
  const shoot = (tab: Tab): Promise<Uint8Array> => screenshotPng(tab);

  it('keeps a capture whose masks held in every document', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: CLEAN, remove: CLEAN } }, { before: ['frame'], after: ['frame'] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('withholds a capture of a password-free document that another one replaced under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: { count: 0, boxes: '', placed: false } } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  it('withholds a capture when a password-free frame still on the page cannot be read after it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: CLEAN, remove: undefined } }, { before: ['frame'], after: ['frame'] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED' });
  });

  const PASSWORD: MaskState = { count: 1, boxes: '10,10,100,20', placed: true };

  it('withholds a capture whose mask did not cover its password field', async () => {
    const tab = fakeTab({ top: { place: { ...PASSWORD, placed: false }, remove: PASSWORD } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /did not cover/ });
  });

  it("withholds a capture when the tab's frames cannot be read after it", async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN } }, { before: [], after: null });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /frames could not be read/ });
  });

  it('withholds a capture while a frame that took no masks is still on the page', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: undefined, remove: CLEAN } }, { before: ['frame'], after: ['frame'] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /could not be masked/ });
  });

  it('withholds a capture when a frame with a password field appeared under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, late: { place: CLEAN, remove: PASSWORD } }, { before: [], after: ['late'] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /frame appeared/ });
  });

  it('keeps a capture when a frame with no password field appeared under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, late: { place: CLEAN, remove: CLEAN } }, { before: [], after: ['late'] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('withholds a capture when a document with a masked password field cannot be read after it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: PASSWORD, remove: undefined } }, { before: ['frame'], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /masked password field could not be read/ });
  });

  it('withholds a capture when a password field appeared after its masks were placed', async () => {
    const tab = fakeTab({ top: { place: PASSWORD, remove: { ...PASSWORD, count: 2 } } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /password field appeared/ });
  });

  it('withholds a capture when a password field moved out from under its mask', async () => {
    const tab = fakeTab({ top: { place: PASSWORD, remove: { ...PASSWORD, boxes: '10,300,100,20' } } }, { before: [], after: [] });
    await expect(shoot(tab)).rejects.toMatchObject({ code: 'POLICY_DENIED', message: /password field moved/ });
  });

  it('keeps a capture whose password field stayed under its mask', async () => {
    const tab = fakeTab({ top: { place: PASSWORD, remove: PASSWORD } }, { before: [], after: [] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('keeps a capture when a password-free frame went away under it', async () => {
    const tab = fakeTab({ top: { place: CLEAN, remove: CLEAN }, frame: { place: CLEAN, remove: undefined } }, { before: ['frame'], after: [] });
    await expect(shoot(tab)).resolves.toEqual(new Uint8Array(PNG));
  });

  it('waits for in-flight placeMasks calls to settle before running removeMasks when metrics rejects', async () => {
    let receive: (message: string) => void = () => undefined;
    let releaseFramePlace: (() => void) | undefined;
    const events: string[] = [];
    const answer = (id: number, result: unknown): void => queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result })));
    const transport: BidiTransport = {
      send: (message) => {
        const command = JSON.parse(message) as { id: number; method: string; params: { target?: { context: string }; arguments?: { value: string }[] } };
        if (command.method === 'browsingContext.getTree') {
          answer(command.id, { contexts: [{ context: 'top', children: [{ context: 'frame', children: [] }] }] });
          return;
        }
        const name = command.params.arguments?.[0]?.value;
        const context = command.params.target?.context ?? '';
        if (name === 'metrics') {
          events.push('metrics:reject');
          answer(command.id, { type: 'exception', realm: 'r', exceptionDetails: { text: 'metrics failed' } });
          return;
        }
        if (name === 'placeMasks' && context === 'frame') {
          events.push('place:frame:start');
          releaseFramePlace = () => {
            events.push('place:frame:done');
            answer(command.id, { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(PASSWORD) } });
          };
          return;
        }
        if (name === 'removeMasks') events.push(`remove:${context}`);
        answer(command.id, { type: 'success', realm: 'r', result: { type: 'string', value: JSON.stringify(CLEAN) } });
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const tab = new Tab(new BidiConnection(transport), 'top');
    const pending = shoot(tab).catch((cause: unknown) => cause);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toContain('metrics:reject');
    expect(events).toContain('place:frame:start');
    expect(events.filter((event) => event.startsWith('remove:'))).toEqual([]);
    releaseFramePlace?.();
    const error = await pending;
    expect(error).toBeInstanceOf(Error);
    expect(events.indexOf('place:frame:done')).toBeLessThan(events.indexOf('remove:frame'));
  });
});
