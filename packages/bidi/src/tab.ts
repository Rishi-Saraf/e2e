/**
 * One tab of an attempt: a top-level browsing context with its keyboard,
 * mouse, and touchscreen, and the node ids reads minted in it and in its
 * frames. Ids live in the page (the reader in `@e2e-dev/dom` stamps each
 * element and keeps it in a registry); the tab only remembers which browsing
 * context, the tab's own document or a frame's, holds each one.
 */

import type { ViewportPoint } from '@e2e-dev/core/engine';
import { answerWithin, type Budget } from './budget.ts';
import { frameGone, stale } from './errors.ts';
import { Keyboard, Mouse, Touchscreen } from './input.ts';
import type { NodeOps } from './in-page/node-ops.ts';
import { focusedFrame, pageCall, type PageLibrary } from './page-lib.ts';
import type { BidiConnection } from './protocol/connection.ts';

/** Nested frame depth a read enters, and focus is followed to; deeper frames stay boundary nodes. */
export const MAX_FRAME_DEPTH = 4;

/** The id of every observation's root: the tab's document element, stable across reads and navigations. */
export const ROOT_ID = 'root';

/** Isolated sandbox for pre-wheel frame sync so fake timers or overridden globals in the page realm cannot stall it. */
const FRAME_SANDBOX = 'e2e-frame';
/** Resolves after one painted frame in the sandbox, or immediately when hidden. */
const NEXT_FRAME = "() => (document.visibilityState === 'hidden' ? undefined : new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))))";
/** Upper bound on pre-wheel frame sync so a stalled paint never starves the wheel input itself. */
const WHEEL_FRAME_CAP_MS = 200;

/** Where one node lives: the browsing context whose document holds it, and its id in that document's registry. */
export interface NodeHome {
  readonly tab: Tab;
  readonly context: string;
  readonly pageId: string;
}

/** How a frame's viewport maps into the tab's (`Tab.frameMap`). */
export interface FrameMap {
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly exact: boolean;
  readonly hit: boolean;
  /** The part of the frame's viewport that the frames around it and their ancestors leave in view, by its edges in the frame's own viewport; unbounded unless asked for. */
  readonly clip: Edges;
}

/** A rectangle by its edges, any of them infinite. */
export interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** A point of a frame's viewport in the tab's. */
export function toTab(map: FrameMap, point: ViewportPoint): ViewportPoint {
  return { x: map.x + point.x * map.scaleX, y: map.y + point.y * map.scaleY };
}

/** A point of the tab's viewport in a frame's. */
export function fromTab(map: FrameMap, point: ViewportPoint): ViewportPoint {
  return { x: (point.x - map.x) / map.scaleX, y: (point.y - map.y) / map.scaleY };
}

/** A frame's browsing context: the context its iframe element is in, and the selector that finds the element there. */
interface FrameLink {
  readonly parent: string;
  readonly selector: string;
}

export class Tab {
  /** A navigation created this tab but has not yet succeeded. */
  needsNavigation = false;
  readonly keyboard: Keyboard;
  readonly mouse: Mouse;
  readonly touchscreen: Touchscreen;
  /** Set once the browser says the tab closed. */
  closed = false;
  /**
   * Settles once the browser destroys the tab's browsing context: the tab
   * itself closed, where the browser or its connection going away closes it
   * unconfirmed.
   */
  readonly whenDestroyed: Promise<void>;
  private confirmDestroyed: () => void = () => undefined;
  /** The page id of the document element the root id stands for, from the newest read. */
  rootPageId: string | undefined;
  private readonly homes = new Map<string, string>();
  private readonly frames = new Map<string, FrameLink>();
  /** Browsing contexts of the frames inside the tab, at any depth, as the browser reported them created. */
  private readonly frameContexts = new Set<string>();
  private turn: Promise<unknown> = Promise.resolve();
  /** How many navigations the engine is making in the tab right now. */
  private engineNavigations = 0;
  /** The newest navigation that started while the engine navigated: its own, which the step that asked for it tells. */
  private ownNavigation: string | undefined;

  constructor(
    readonly connection: BidiConnection,
    readonly context: string,
    onPointerMove?: (atOrigin: boolean) => void,
    private readonly syncFrameBeforeWheel = false,
  ) {
    this.keyboard = new Keyboard(connection, () => this.context);
    this.mouse = new Mouse(connection, () => this.context, onPointerMove);
    this.touchscreen = new Touchscreen(connection, () => this.context);
    this.whenDestroyed = new Promise((resolve) => {
      this.confirmDestroyed = resolve;
    });
  }

  /** The browser destroyed the tab's browsing context. */
  destroyed(): void {
    this.confirmDestroyed();
  }

  /**
   * On Firefox, waits briefly for a painted frame in an isolated BiDi sandbox
   * before wheel input so APZ hit-tests against the latest scroll tree. No-op
   * on Chromium, and capped below the full call budget so a stalled paint
   * never prevents the wheel event from dispatching.
   */
  async syncWheelFrame(budget: Budget): Promise<void> {
    if (!this.syncFrameBeforeWheel || !budget.live()) return;
    const capMs = Math.min(WHEEL_FRAME_CAP_MS, Math.max(1, Math.floor(budget.deadline.remaining() / 2)));
    await answerWithin(
      this.connection.send('script.callFunction', {
        functionDeclaration: NEXT_FRAME,
        target: { context: this.context, sandbox: FRAME_SANDBOX },
        awaitPromise: true,
        resultOwnership: 'none',
      }),
      capMs,
    );
  }

  /** Runs `work` after every earlier piece of work on this tab: one gesture at a time. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /** Runs one library entry in this tab's document. */
  call<K extends Exclude<keyof PageLibrary, 'read' | 'focusedFrame'>>(name: K, ...args: Parameters<PageLibrary[K]>): Promise<ReturnType<PageLibrary[K]>> {
    return pageCall(this.connection, this.context, name, ...args);
  }

  /**
   * Runs one node operation on the element that holds keyboard focus, in
   * whichever document holds it: the tab's, or a frame's when focus went into
   * an iframe. Null when nothing holds focus, or the frame that held it went
   * away under the call.
   */
  async focused<K extends keyof NodeOps>(name: K, ...args: Parameters<NodeOps[K]>): Promise<Awaited<ReturnType<NodeOps[K]>> | null> {
    let context = this.context;
    try {
      for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
        const inner = await focusedFrame(this.connection, context);
        // The page answers with a window of its choosing, so only a frame the browser reported inside this tab is followed.
        if (inner === null || !this.holds(inner)) break;
        context = inner;
      }
      return (await pageCall(this.connection, context, 'focused', name, args)) as Awaited<ReturnType<NodeOps[K]>> | null;
    } catch (cause) {
      // A frame that navigated or was removed answers `no such frame`, which for the tab's own document means the tab closed.
      if (context !== this.context && frameGone(cause)) return null;
      throw cause;
    }
  }

  /** Records the browsing context a read found each id in. */
  remember(context: string, ids: readonly string[]): void {
    for (const id of ids) this.homes.set(id, context);
  }

  /** Records a frame's browsing context and how its iframe is found again. */
  linkFrame(child: string, parent: string, selector: string): void {
    this.frames.set(child, { parent, selector });
  }

  /** Records a frame the browser created inside the tab. */
  addFrame(context: string): void {
    this.frameContexts.add(context);
  }

  /** Forgets a frame the browser destroyed. */
  dropFrame(context: string): void {
    this.frameContexts.delete(context);
    this.frames.delete(context);
  }

  /** Whether a browsing context is the tab's own or a frame's inside it. */
  holds(context: string): boolean {
    return context === this.context || this.frameContexts.has(context) || this.frames.has(context);
  }

  /** Whether an id was minted in this tab. */
  owns(id: string): boolean {
    return id === ROOT_ID || this.homes.has(id);
  }

  /** Runs a navigation the engine makes in the tab, so the trace leaves it to the step that asked for it. */
  async navigating<T>(work: () => Promise<T>): Promise<T> {
    this.engineNavigations += 1;
    try {
      return await work();
    } finally {
      this.engineNavigations -= 1;
    }
  }

  /** Takes a navigation that started in the tab's own document. */
  navigationStarted(navigation: string | null): void {
    if (navigation !== null && this.engineNavigations > 0) this.ownNavigation = navigation;
  }

  /**
   * Takes a load of the tab's own document, and answers whether the app made
   * it on its own to a place worth telling: not a navigation the engine made,
   * and not a blank or `data:` document.
   */
  loaded(navigation: string | null, url: string): boolean {
    if (navigation !== null && navigation === this.ownNavigation) {
      this.ownNavigation = undefined;
      return false;
    }
    if (this.engineNavigations > 0) return false;
    return url !== '' && url !== 'about:blank' && !url.startsWith('data:');
  }

  /** Where a node of this tab lives; stale when no read of this tab listed it. */
  home(id: string): NodeHome {
    if (id === ROOT_ID) {
      if (this.rootPageId === undefined) throw stale('the page has not been read yet');
      return { tab: this, context: this.context, pageId: this.rootPageId };
    }
    const context = this.homes.get(id);
    if (context === undefined) throw stale(`node ${id} is not in this tab`);
    return { tab: this, context, pageId: id };
  }

  /** Runs one node operation on a node of this tab. */
  op<K extends keyof NodeOps>(home: NodeHome, name: K, ...args: Parameters<NodeOps[K]>): Promise<Awaited<ReturnType<NodeOps[K]>>> {
    return pageCall(this.connection, home.context, 'op', home.pageId, name, args) as Promise<Awaited<ReturnType<NodeOps[K]>>>;
  }

  /**
   * How a browsing context's viewport maps into the tab's, through the
   * iframes between them as they render now: a point p of it is at
   * `(x, y)` plus p times the scale in the tab's viewport. `exact` is false
   * when a frame on the way is rotated, skewed, or tilted. With `point` (in
   * the context's own viewport), `hit` says whether a click there reaches
   * every iframe on the way: each shown and uncovered. With `withClip`,
   * `clip` holds what the frames on the way leave in view. Undefined when a
   * frame on the way is gone.
   */
  async frameMap(context: string, point?: ViewportPoint, withClip = false): Promise<FrameMap | undefined> {
    let map: FrameMap = { x: 0, y: 0, scaleX: 1, scaleY: 1, exact: true, hit: true, clip: { left: -Infinity, top: -Infinity, right: Infinity, bottom: Infinity } };
    for (let at = context; at !== this.context; ) {
      const link = this.frames.get(at);
      if (link === undefined) return undefined;
      // The point in the viewport of `at`'s parent, so far.
      const inner = point === undefined ? undefined : toTab(map, point);
      const box = await pageCall(this.connection, link.parent, 'frameBox', link.selector, inner?.x, inner?.y, withClip);
      if (box === null) return undefined;
      const next = {
        x: box.x + map.x * box.scaleX,
        y: box.y + map.y * box.scaleY,
        scaleX: map.scaleX * box.scaleX,
        scaleY: map.scaleY * box.scaleY,
        exact: map.exact && box.exact,
        hit: map.hit && box.hit,
        clip: map.clip,
      };
      // What the parent leaves of the frame in view, in the innermost frame's viewport: nothing when none of it is, or a frame on the way is drawn with no width or height.
      const shown = box.visible === null || next.scaleX === 0 || next.scaleY === 0 ? undefined : [fromTab(next, box.visible), fromTab(next, { x: box.visible.x + box.visible.width, y: box.visible.y + box.visible.height })];
      const [near, far] = shown ?? [];
      map = {
        ...next,
        clip: !withClip
          ? map.clip
          : near === undefined || far === undefined
            ? { left: 0, top: 0, right: 0, bottom: 0 }
            : {
                left: Math.max(map.clip.left, Math.min(near.x, far.x)),
                top: Math.max(map.clip.top, Math.min(near.y, far.y)),
                right: Math.min(map.clip.right, Math.max(near.x, far.x)),
                bottom: Math.min(map.clip.bottom, Math.max(near.y, far.y)),
              },
      };
      at = link.parent;
    }
    return map;
  }

  /** Forgets every id: the tab's documents were replaced, or the tab closed. */
  forget(): void {
    this.homes.clear();
    this.frames.clear();
    this.frameContexts.clear();
    this.rootPageId = undefined;
  }
}
