import { FIRST_SCREEN, type EngineCall, type NodeRef } from './contract.ts';
import type { EngineScreen, EngineScreenList } from './index.ts';
import type { SessionCall } from './surface.ts';

const identities = new WeakMap<EngineScreen, object>();

/** Keep the session's identity off engine objects and out of diagnostic listings. */
function sessionWindow({ id, title, location }: EngineScreen, identity: object): EngineScreen {
  const listed = location === undefined ? { id, title } : { id, title, location };
  identities.set(listed, identity);
  return listed;
}

/** The same key for every listing of a window while the session knows it is open. */
export function windowIdentity(listed: EngineScreen): object {
  return identities.get(listed) ?? listed;
}

/** Calls that name no screen keep their own refs. No screen id is empty. */
const ACTIVE_SCREEN = '';

interface ScreenMemory {
  readonly identity: object;
  /** Earlier listings cannot rule out a window that opened after they began. */
  readonly firstListing: number;
  /** The newest observation supplies the address of a viewport swipe. */
  root: NodeRef | undefined;
  /** Only the newest revision per id is needed to reject superseded actions. */
  readonly located: Map<string, string>;
}

type ReadScreens = (operation: SessionCall) => Promise<EngineScreenList>;

/** One handle owns each live window's identity, alongside its viewport and locator refs. */
export class WindowStore {
  private readonly readScreens: ReadScreens;
  private readonly checkScreen: (screen: EngineScreen) => EngineScreen;
  private readonly memories = new Map<string, ScreenMemory>();
  // Each in-flight call remembers just the closes it could have missed.
  private readonly pending = new Set<Set<string>>();
  private issued = 0;
  private latest = 0;
  private primary: string | undefined;
  private refresh: AbortController | undefined;

  constructor(readScreens: ReadScreens, checkScreen: (screen: EngineScreen) => EngineScreen) {
    this.readScreens = readScreens;
    this.checkScreen = checkScreen;
  }

  /** The active and pinned aliases never share a ref with a physical window. */
  memory(operation: EngineCall): ScreenMemory {
    return this.remember(operation.screenId ?? ACTIVE_SCREEN);
  }

  /** Only the first observation creates an identity. */
  private remember(id: string, firstListing = this.issued + 1): ScreenMemory {
    let held = this.memories.get(id);
    if (held === undefined) {
      held = { identity: {}, firstListing, root: undefined, located: new Map() };
      this.memories.set(id, held);
    }
    return held;
  }

  /** A close through the pinned alias closes the physical window too. */
  physical(id: string): string | undefined {
    return id === FIRST_SCREEN ? this.primary : id;
  }

  /** A delayed listing or open cannot undo an acknowledged close. */
  forget(id: string): void {
    for (const closed of this.pending) closed.add(id);
    this.memories.delete(id);
    if (this.primary === id) this.primary = undefined;
  }

  /** Keep the stable root refs of the pinned and active aliases across app lifecycles. */
  private retire(ids: Iterable<string>): void {
    this.refresh?.abort();
    for (const id of ids) {
      if (id !== ACTIVE_SCREEN && id !== FIRST_SCREEN) this.forget(id);
    }
  }

  /** A successful close, reset or storage restore leaves the app closed. */
  clear(): void {
    this.pending.clear();
    this.retire(this.memories.keys());
  }

  /** Queued restarts can expose both old windows and replacements before navigation finishes. */
  async restart(operation: EngineCall, open: () => Promise<void>): Promise<void> {
    const previous = [...this.memories.keys()];
    const inFlight = this.pending.size !== 0;
    const before = this.issued;
    const startedMs = Date.now();
    await open();
    this.retire(previous);
    this.latest = this.issued;
    if (inFlight || before !== this.issued) this.reconcile(operation, startedMs);
  }

  /** A result can predate a close even when delivered after a newer listing. */
  private identify(screen: EngineScreen, closed: Set<string>, sequence?: number): EngineScreen {
    const { id } = this.checkScreen(screen);
    const live = this.pending.has(closed) && !closed.has(id);
    return sessionWindow(screen, live ? this.remember(id, sequence).identity : this.memories.get(id)?.identity ?? {});
  }

  /** Opening can overlap a restart or a listing that has already seen the new window close. */
  async open(operation: EngineCall, create: () => Promise<EngineScreen>): Promise<EngineScreen> {
    const sequence = ++this.issued;
    const closed = new Set<string>();
    this.pending.add(closed);
    const startedMs = Date.now();
    try {
      const opened = this.identify(await create(), closed);
      if (sequence <= this.latest && this.pending.has(closed) && !closed.has(opened.id)) this.reconcile(operation, startedMs);
      return opened;
    } finally {
      this.pending.delete(closed);
    }
  }

  /** Retire only windows the listing is recent enough to rule out. */
  private accept(sequence: number, listed: EngineScreen[], primaryId: string | undefined, closed: Set<string>): void {
    this.latest = sequence;
    const present = new Set(listed.map((screen) => screen.id));
    this.primary = primaryId !== undefined && !closed.has(primaryId) ? primaryId : undefined;
    if (this.primary !== undefined && present.has(this.primary)) present.add(FIRST_SCREEN);
    for (const [key, remembered] of this.memories) {
      if (remembered.firstListing <= sequence && key !== ACTIVE_SCREEN && !present.has(key) && !closed.has(key)) this.forget(key);
    }
  }

  /** Order actual engine reads, including retries. Put the primary at the front without changing the other roles. */
  async list(operation: SessionCall, recheck = true): Promise<EngineScreenList> {
    const sequence = ++this.issued;
    const closed = new Set<string>();
    this.pending.add(closed);
    const startedMs = Date.now();
    try {
      const { screens, primaryId, activeId } = await this.readScreens(operation);
      const current = sequence > this.latest;
      const discovered = !current && recheck && screens.some(({ id }) => !closed.has(id) && !this.memories.has(id));
      const listed = screens.map((screen) => this.identify(screen, closed, sequence));
      if (this.pending.has(closed)) {
        if (current) this.accept(sequence, listed, primaryId, closed);
        else if (discovered) this.reconcile(operation, startedMs);
      }
      const first = listed.findIndex((screen) => screen.id === primaryId);
      if (first > 0) listed.unshift(...listed.splice(first, 1));
      return { screens: listed, primaryId, activeId };
    } finally {
      this.pending.delete(closed);
    }
  }

  /** A delayed read can capture either side of a restart. Confirm ambiguous discoveries without blocking the caller. */
  private reconcile(operation: EngineCall, startedMs: number): void {
    const timeoutMs = operation.timeoutMs - (Date.now() - startedMs);
    if (timeoutMs <= 0 || operation.signal.aborted) return;
    this.refresh?.abort();
    this.refresh = new AbortController();
    const signal = AbortSignal.any([operation.signal, this.refresh.signal]);
    // A failed diagnostic leaves pending engine errors for the next step and cleanup for the next successful listing.
    void this.list({ ...operation, signal, timeoutMs, diagnostic: true }, false).catch(() => undefined);
  }
}
