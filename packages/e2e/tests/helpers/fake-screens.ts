/**
 * In-memory tabs or windows for the fake engine's `screens` capability: one
 * screen titled `Main` to start with, others as the test opens them the way
 * an app would, through `add`. Each has content of its own, which the fake
 * engine reads and acts on for the screen a call names (`resolve`).
 */

import type { EngineCall, EngineScreen, EngineScreens } from '@e2e-dev/core/lib/engine/index';
import { TestError } from './engine-runtime.ts';

/** `FIRST_SCREEN` of the contract, spelled out: the fake is the engine side, which the tests check against the constant. */
const FIRST = 'first';

type FakeScreen = EngineScreen & { readonly focused: boolean; readonly first: boolean };

export interface FakeScreens {
  /** The `screens` member a handle declares, its calls recorded against `handle`: every handle shares the screens. */
  hooksFor(handle: ScreensHandle): EngineScreens;
  /** Opens a screen as the app would, a popup or a second window, and returns its id. */
  add(title: string): string;
  /** The open screens, in the order they opened. */
  list(): readonly FakeScreen[];
  /**
   * The open screen a call goes to: the one `screen` names (`FIRST_SCREEN`,
   * or an id), else the focused one. `ACTION_FAILED` for one that has closed,
   * as the contract says, never another in its place.
   */
  resolve(screen: string | undefined): FakeScreen;
  /** Changes what the engine answers `screens.list` with from now on: another order, a screen left out, an id the contract refuses. */
  relist(answer: (open: readonly FakeScreen[]) => readonly FakeScreen[]): void;
}

/** The handle a call is recorded against: its index among the handles the engine opened. */
interface ScreensHandle {
  readonly index: number;
}

export function createFakeScreens(options: {
  /** Whether the engine declares `screens.open`. */
  readonly opens: boolean;
  /** Told every call with the handle and the call it arrived with. */
  readonly record: (method: string, handle: ScreensHandle, call: EngineCall) => void;
}): FakeScreens {
  let first = 'screen-1';
  const open: { readonly id: string; readonly title: string }[] = [{ id: first, title: 'Main' }];
  let active = first;
  let minted = 1;
  let answer = (listed: readonly FakeScreen[]): readonly FakeScreen[] => listed;

  const add = (title: string): string => {
    minted += 1;
    const id = `screen-${minted}`;
    // With none open, the one that opens is the first and the focused one, as a browser's next tab is.
    if (open.length === 0) {
      first = id;
      active = id;
    }
    open.push({ id, title });
    return id;
  };
  const list = (): readonly FakeScreen[] => open.map((each) => ({ id: each.id, title: each.title, focused: each.id === active, first: each.id === first }));
  const held = (id: string): { readonly id: string; readonly title: string } => {
    const found = open.find((each) => each.id === (id === FIRST ? first : id));
    if (found === undefined) throw new TestError('ACTION_FAILED', `no open screen has the id ${id}`);
    return found;
  };

  return {
    add,
    list,
    resolve: (screen) => {
      const id = held(screen ?? active).id;
      return list().find((each) => each.id === id)!;
    },
    relist: (next) => {
      answer = next;
    },
    hooksFor: (handle) => ({
      listForCleanup(call) {
        return this.list(call);
      },
      async list(call) {
        options.record('screens.list', handle, call);
        const listed = answer(list());
        return {
          screens: listed.map(({ first: _first, focused: _focused, ...screen }) => screen),
          primaryId: listed.find((screen) => screen.first)?.id,
          activeId: listed.find((screen) => screen.focused)?.id,
        };
      },
      async focus({ id }, call) {
        options.record(`screens.focus(${id})`, handle, call);
        active = held(id).id;
      },
      async close({ id }, call) {
        options.record(`screens.close(${id})`, handle, call);
        const closing = held(id);
        open.splice(open.indexOf(closing), 1);
        if (active === closing.id) active = open.at(-1)?.id ?? '';
      },
      ...(options.opens
        ? {
            async open(call: EngineCall) {
              options.record('screens.open', handle, call);
              const id = add('');
              return list().find((each) => each.id === id)!;
            },
          }
        : {}),
    }),
  };
}
