/**
 * The app's windows as the surface tells them apart: which one a call with no
 * screen reads, which one `FIRST_SCREEN` names, the order they opened in, and
 * the sheet that held a window's focus when a point was taken in it.
 */

import { EngineError, FIRST_SCREEN, TestError, type SemanticNode } from '@e2e-dev/core/engine';
import type { RawWindow } from './driver.ts';
import type { ProjectedScreen, Rect } from './nodes.ts';

/**
 * The app's windows in the order a command reads them when the test chose
 * none: the focused one, the main one (an app in the background may have no
 * focused window), the visible ones, the rest. A dialog macOS adds (Siri's,
 * which macOS 27 shows over an app after a press in a SwiftUI sheet, and
 * lists first) and a sheet already attached to a readable window are left out,
 * though they may take focus: read in place of an unreadable window of the
 * app, a system dialog would let a negative assertion pass, and an attached
 * sheet is already inlined inside its parent window's snapshot tree.
 */
export function byPreference(windows: readonly RawWindow[], exclude?: ReadonlySet<string>): RawWindow[] {
  const sheets = attachedSheetIds(windows);
  const rank = (window: RawWindow): number =>
    window.sheet_focused === true ? 0 : window.is_focused === true ? 1 : window.is_main === true ? 2 : window.visible !== false ? 3 : 4;
  return windows
    .filter((window) => window.system !== true && !sheets.has(window.id) && !exclude?.has(window.id))
    .toSorted((a, b) => rank(a) - rank(b));
}

/** Whether a window is one of the app's own that accessibility reads: not a dialog macOS put over the app, nor one only the window server lists. */
function isReadable(window: RawWindow): boolean {
  return window.system !== true && window.accessible !== false;
}

/** Whether a rect has usable positive width and height. */
function usableRect(rect: Rect | undefined): rect is Rect {
  return rect !== undefined && rect.width > 0 && rect.height > 0;
}

/**
 * Window server ids of sheets already attached to another readable window in
 * the listing (via `parent_id` or `sheet_focused`/`sheet_id`). macOS lists an
 * attached modal sheet both inside its parent window's accessibility tree and
 * in `AXWindows`; counting it as a separate screen would tell the agent an
 * unseen window opened when the dialog is already in the parent's snapshot.
 */
function attachedSheetIds(windows: readonly RawWindow[]): ReadonlySet<string> {
  const readableIds = new Set<string>();
  for (const window of windows) {
    if (isReadable(window)) readableIds.add(window.id);
  }
  const sheets = new Set<string>();
  for (const window of windows) {
    if (window.parent_id !== undefined && window.parent_id !== window.id && readableIds.has(window.parent_id)) {
      sheets.add(window.id);
    }
    if (isReadable(window) && window.sheet_focused === true && window.sheet_id !== undefined && window.sheet_id !== window.id) {
      sheets.add(window.sheet_id);
    }
  }
  return sheets;
}

/** Roles in a projected snapshot tree that represent an inlined modal sheet, dialog, or popover. */
const INLINED_DIALOG_ROLES = new Set(['dialog', 'alertdialog']);

/** Point tolerance when comparing a window's bounds with an inlined dialog node's bounds. */
const INLINED_BOUNDS_TOLERANCE = 4;

/** One window recognized as already inlined inside an observed parent window's snapshot tree. */
export interface InlinedWindow {
  readonly id: string;
  /** Screen-space bounds where the inlined dialog sat when observed, if known. */
  readonly bounds?: Rect;
  /** True when matched through the parent's focused sheet (`screen.sheet`). */
  readonly viaSheet: boolean;
}

/**
 * Finds other windows in `windows` that are already represented by a `dialog`
 * or `alertdialog` node inside `screen.root` (such as an attached modal Save
 * sheet or an auxiliary popover inlined in its parent window's tree). Traverses
 * `screen.root` once per observation and matches at most one candidate window
 * per dialog: exact `sheet_id` first, then screen-space bounds, then a unique
 * title fallback only when usable geometry is missing on at least one side.
 */
export function inlinedWindows(screen: ProjectedScreen, windows: readonly RawWindow[]): readonly InlinedWindow[] {
  if (screen.windowId === undefined) return [];
  const candidates = windows.filter((window) => window.id !== screen.windowId);
  if (candidates.length === 0) return [];

  const matched = new Map<string, InlinedWindow>();
  const dialogs = collectDialogs(screen.root).map((dialog) => ({
    name: dialog.name?.trim(),
    bounds: usableRect(dialog.rect)
      ? {
          x: screen.window.x + dialog.rect.x,
          y: screen.window.y + dialog.rect.y,
          width: dialog.rect.width,
          height: dialog.rect.height,
        }
      : undefined,
  }));
  const claimedDialogs = new Set<number>();

  // 1. Exact sheet_id match first: trust the driver's window server id directly.
  let sheetMatchedById = false;
  if (screen.sheet !== undefined && screen.sheet !== UNKNOWN_SHEET) {
    const exact = candidates.find((window) => window.id === screen.sheet);
    if (exact !== undefined) {
      sheetMatchedById = true;
      const exactBounds = usableRect(exact.bounds) ? exact.bounds : undefined;
      matched.set(exact.id, { id: exact.id, ...(exactBounds === undefined ? {} : { bounds: exactBounds }), viaSheet: true });
      const dialogIndex =
        exactBounds !== undefined
          ? dialogs.findIndex((dialog) => dialog.bounds !== undefined && nearlySameRect(dialog.bounds, exactBounds))
          : dialogs.length === 1
            ? 0
            : -1;
      if (dialogIndex >= 0) claimedDialogs.add(dialogIndex);
    }
  }

  if (dialogs.length === 0) return [...matched.values()];

  // 2. Geometry match: pair each unclaimed dialog with usable bounds to at most one matching candidate.
  for (let index = 0; index < dialogs.length; index += 1) {
    if (claimedDialogs.has(index)) continue;
    const dialogBounds = dialogs[index]?.bounds;
    if (dialogBounds === undefined) continue;
    const match = candidates.find((window) => !matched.has(window.id) && usableRect(window.bounds) && nearlySameRect(dialogBounds, window.bounds));
    if (match !== undefined) {
      claimedDialogs.add(index);
      matched.set(match.id, { id: match.id, bounds: dialogBounds, viaSheet: screen.sheet !== undefined });
    }
  }

  // 3. Title fallback: only when a sheet is focused, was not matched by exact sheet_id,
  // usable geometry is missing on at least one side, and the title matches one candidate uniquely.
  if (screen.sheet !== undefined && !sheetMatchedById) {
    for (let index = 0; index < dialogs.length; index += 1) {
      if (claimedDialogs.has(index)) continue;
      const dialog = dialogs[index];
      if (dialog === undefined || dialog.name === undefined || dialog.name === '') continue;
      const eligible = candidates.filter((window) => {
        if (matched.has(window.id)) return false;
        if (window.title?.trim() !== dialog.name) return false;
        const hasWindowBounds = usableRect(window.bounds);
        // Both sides had usable bounds and already disagreed in step 2: never hide a window with contradictory geometry.
        if (hasWindowBounds && dialog.bounds !== undefined) return false;
        if (hasWindowBounds && usableRect(screen.window) && !rectsOverlap(window.bounds, screen.window)) return false;
        return true;
      });
      if (eligible.length === 1 && eligible[0] !== undefined) {
        claimedDialogs.add(index);
        const only = eligible[0];
        const bounds = usableRect(only.bounds) ? only.bounds : undefined;
        matched.set(only.id, { id: only.id, ...(bounds === undefined ? {} : { bounds }), viaSheet: true });
      }
    }
  }

  return [...matched.values()];
}

/**
 * Whether a previously recorded inlined-window relationship still holds in the
 * current window listing: invalidated if the child took focus independently
 * without its parent holding focus, moved or resized away from the recorded
 * dialog bounds, or (when no bounds were recorded) the parent no longer holds
 * a focused sheet.
 */
export function stillInlined(entry: InlinedWindow, parent: RawWindow, child: RawWindow): boolean {
  if (child.is_focused === true && parent.is_focused !== true) return false;
  if (entry.bounds !== undefined) {
    if (usableRect(child.bounds) && !nearlySameRect(entry.bounds, child.bounds)) return false;
    return true;
  }
  return entry.viaSheet && parent.sheet_focused === true;
}

/** Descendant `dialog` and `alertdialog` nodes of a window's root (never the root itself). */
function collectDialogs(root: SemanticNode): SemanticNode[] {
  const found: SemanticNode[] = [];
  const walk = (node: SemanticNode): void => {
    if (node.role !== undefined && INLINED_DIALOG_ROLES.has(node.role)) found.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of root.children ?? []) walk(child);
  return found;
}

/** Whether two rects match within `INLINED_BOUNDS_TOLERANCE` points on every side. */
function nearlySameRect(a: Rect, b: Rect): boolean {
  return (
    Math.abs(a.x - b.x) <= INLINED_BOUNDS_TOLERANCE &&
    Math.abs(a.y - b.y) <= INLINED_BOUNDS_TOLERANCE &&
    Math.abs(a.width - b.width) <= INLINED_BOUNDS_TOLERANCE &&
    Math.abs(a.height - b.height) <= INLINED_BOUNDS_TOLERANCE
  );
}

/** Whether two non-empty rects overlap at all. */
function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

/** The window a screen was read from, and the sheet that held its focus then: where a point taken in it was taken. */
export interface PointWindow {
  readonly id: string;
  readonly sheet: string | undefined;
}

export function pointIn(screen: ProjectedScreen): PointWindow | undefined {
  return screen.windowId === undefined ? undefined : { id: screen.windowId, sheet: screen.sheet };
}

/**
 * Where a call goes among the app's windows: the active one for a call that
 * names no screen, the window a screen id names, or `pendingFirst` for
 * `FIRST_SCREEN` while the app has no window, where the next one to open is it.
 */
export type CallWindow = { readonly kind: 'active' } | { readonly kind: 'window'; readonly id: string } | { readonly kind: 'pendingFirst' };

/**
 * Where a point is measured: the window of the newest screen handed to the
 * harness, by observe or locate, and the sheet that held its focus then (one
 * that opened since was not where the point was taken). Kept once for calls
 * that name no screen, and per window for calls that name one.
 */
export class PointWindows {
  private active: PointWindow | undefined;
  private readonly named = new Map<string, string | undefined>();

  /** Records the window a read of `call` handed to the harness; a call that named a screen records it under the window read, which is the one it named. */
  taken(call: CallWindow, point: PointWindow | undefined): void {
    if (call.kind === 'active') this.active = point;
    else if (point !== undefined) this.named.set(point.id, point.sheet);
  }

  /** Where the last read of a call's window took its points; undefined before any. */
  observed(call: CallWindow): PointWindow | undefined {
    switch (call.kind) {
      case 'active':
        return this.active;
      case 'window':
        return this.named.has(call.id) ? { id: call.id, sheet: this.named.get(call.id) } : undefined;
      case 'pendingFirst':
        return undefined;
    }
  }

  /** A point of a call that names no screen is no longer in the coordinates of the window in use. */
  forgetActive(): void {
    this.active = undefined;
  }

  /** Drops the windows a listing no longer has, so windows opened and closed one after another do not pile up. */
  keep(open: ReadonlySet<string>): void {
    for (const id of this.named.keys()) if (!open.has(id)) this.named.delete(id);
  }

  clear(): void {
    this.active = undefined;
    this.named.clear();
  }
}

/** Stands for a sheet the driver gave no key: it is never known to be the same sheet as another. */
export const UNKNOWN_SHEET = '?';

/** The sheet that holds a window's focus: its key, `UNKNOWN_SHEET` when the driver gave none, undefined for no sheet. */
export function sheetKey(window: RawWindow): string | undefined {
  if (window.sheet_focused !== true) return undefined;
  return window.sheet_id ?? UNKNOWN_SHEET;
}

/** Whether two sheet keys name the same sheet: both none, or both sheets with the same key. A sheet with no key matches none. */
export function sameSheet(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a !== UNKNOWN_SHEET && a === b;
}

/** Marks a failure as a read that could tell nothing of the app's windows, rather than one that found none. */
export const UNREADABLE = new Error('no window of the app could be read');

/**
 * A locked screen: macOS then lists the app's windows as unreadable, or none
 * of them, which must not read as a window that closed or an app with none
 * open. It is no race a read gets past: only the user can unlock it, so it is
 * never retryable, or a read would wait out its whole deadline, which in an
 * `e2e mcp` session is the session's lifetime.
 */
export function lockedScreen(appName: string | undefined): EngineError {
  return new EngineError('ENGINE_FAILURE', `the screen is locked, so no window of ${appName ?? 'the app'} can be read through accessibility; unlock it and run again`, { retryable: false });
}

/** What `OpenWindows` asks of the OS: whether its screen is locked, and the app's name for the failure that says so. */
export interface ScreenLock {
  locked(): boolean;
  appName(): string | undefined;
}

/**
 * What a listing of the app's windows comes to when there is none to give.
 * `lenient`: none, for an app that quit and for a listing that failed.
 * `appMustRun`, for a read of the screen: an app that quit is
 * `INVALID_STATE`, never an empty screen. `whileRunning`: an app that quit
 * has none. The last two take no failed listing of a running app for none.
 */
export type WindowListing = 'lenient' | 'appMustRun' | 'whileRunning';

/** The failure of a call that names a window no longer open: never a read of another window, nor an empty screen. */
export function closedWindow(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

/**
 * What the listings of the app's windows have shown since it launched: the
 * first window, and the order the others came in. macOS keeps no such record,
 * so it is kept here, from every listing the surface makes.
 */
export class OpenWindows {
  private first: string | undefined;
  /** A listing can omit the first window while another stays open. Only the same id can bring it back. */
  private missingFirst: string | undefined;
  /** When each open window was first listed, as a rank. */
  private readonly ranks = new Map<string, number>();
  /** Attached sheets seen via `sheet_focused`/`sheet_id`, kept across focus moves while the parent stays open and the sheet stays in place. */
  private readonly attached = new Map<string, { readonly parentId: string; readonly bounds?: Rect }>();
  private rank = 0;

  constructor(private readonly lock: ScreenLock) {}

  /** After a launch or a quit: the next window listed is the first. */
  reset(): void {
    this.first = undefined;
    this.missingFirst = undefined;
    this.ranks.clear();
    this.attached.clear();
  }

  /** The window a launch showed, which is the first whatever a listing made while the app was still opening took for it (a splash window). */
  launched(id: string): void {
    this.first = id;
    this.missingFirst = undefined;
  }

  /**
   * Window server ids currently known to be attached sheets in `windows`,
   * combining stateless `parent_id`/`sheet_id` matches with previously seen
   * focused sheets that are still open in place under a readable parent.
   */
  attachedIds(windows: readonly RawWindow[]): ReadonlySet<string> {
    const sheets = new Set(attachedSheetIds(windows));
    const byId = new Map<string, RawWindow>();
    for (const window of windows) byId.set(window.id, window);
    for (const window of windows) {
      if (!isReadable(window) || window.sheet_focused !== true || window.sheet_id === undefined || window.sheet_id === window.id) continue;
      const child = byId.get(window.sheet_id);
      if (child === undefined) continue;
      const bounds = usableRect(child.bounds) ? child.bounds : undefined;
      this.attached.set(child.id, { parentId: window.id, ...(bounds === undefined ? {} : { bounds }) });
    }
    for (const [childId, entry] of this.attached) {
      const parent = byId.get(entry.parentId);
      const child = byId.get(childId);
      if (parent === undefined || !isReadable(parent) || child === undefined) {
        this.attached.delete(childId);
        continue;
      }
      if (child.is_focused === true && parent.is_focused !== true) {
        this.attached.delete(childId);
        continue;
      }
      if (entry.bounds !== undefined && usableRect(child.bounds) && !nearlySameRect(entry.bounds, child.bounds)) {
        this.attached.delete(childId);
        continue;
      }
      sheets.add(childId);
    }
    return sheets;
  }

  /**
   * Takes in one listing of the app's windows. The lock is asked only of a
   * listing with no window of the app's own: a locked screen lists none of
   * the windows it hides, which is no proof that they closed.
   */
  see(windows: readonly RawWindow[]): void {
    if (windows.every((window) => window.system === true)) {
      if ((this.first !== undefined || this.ranks.size > 0) && !this.lock.locked()) this.reset();
      return;
    }
    const sheets = this.attachedIds(windows);
    const topLevel = windows.filter((window) => !sheets.has(window.id));
    const open = new Set(topLevel.map((window) => window.id));
    for (const id of this.ranks.keys()) if (!open.has(id)) this.ranks.delete(id);
    // The window server numbers windows as they open, which orders the ones one listing shows for the first time.
    const fresh = topLevel.filter((window) => !this.ranks.has(window.id)).toSorted((a, b) => Number(a.id) - Number(b.id) || 0);
    for (const window of fresh) this.ranks.set(window.id, (this.rank += 1));
    if (this.first !== undefined && !open.has(this.first)) {
      this.missingFirst = this.first;
      this.first = undefined;
    }
    if (this.missingFirst !== undefined) {
      if (open.has(this.missingFirst) && topLevel.some((window) => window.id === this.missingFirst && isReadable(window))) {
        this.first = this.missingFirst;
        this.missingFirst = undefined;
      } else if (!topLevel.some(isReadable) && !this.lock.locked()) {
        // Only unreadable helpers remain. The next window to open is the first.
        this.missingFirst = undefined;
      }
      return;
    }
    this.first ??= byPreference(windows, sheets).find(isReadable)?.id;
  }

  /** The id of the first window, undefined while it is missing or the app has shown none. */
  get firstId(): string | undefined {
    return this.first;
  }

  /**
   * Where a call goes, in a listing made for it. A named window that closed
   * is `ACTION_FAILED`, never another window or an empty screen in its place:
   * `FIRST_SCREEN` once the first window closed with another still open, and
   * an id the listing lacks. A locked screen lists no window, which is no
   * proof that one closed: it is `lockedScreen`.
   */
  resolve(screen: string | undefined, windows: readonly RawWindow[]): CallWindow {
    if (screen === undefined) return { kind: 'active' };
    if (screen === FIRST_SCREEN && this.first === undefined) {
      if (this.missingFirst !== undefined) throw closedWindow(screen);
      return { kind: 'pendingFirst' };
    }
    const id = screen === FIRST_SCREEN ? this.first : screen;
    if (id !== undefined && windows.some((window) => window.id === id)) return { kind: 'window', id };
    if (this.lock.locked()) throw lockedScreen(this.lock.appName());
    throw closedWindow(screen);
  }

  /** The windows a test can name, the first one first and the rest in the order they opened. */
  inOrder(windows: readonly RawWindow[], exclude?: ReadonlySet<string>): RawWindow[] {
    const sheets = this.attachedIds(windows);
    const rank = (window: RawWindow): number => (window.id === this.first ? 0 : (this.ranks.get(window.id) ?? Number.MAX_SAFE_INTEGER));
    return windows.filter((window) => isReadable(window) && !sheets.has(window.id) && !exclude?.has(window.id)).toSorted((a, b) => rank(a) - rank(b));
  }
}
