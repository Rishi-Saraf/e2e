import { asEngineError, isE2EError } from '../internal/errors.ts';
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

/** An engine can use the empty string as a window id, so unbound calls need a separate key. */
const ACTIVE_SCREEN = Symbol('active screen');
type ScreenKey = string | typeof ACTIVE_SCREEN;

interface ScreenMemory {
  identity: object;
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
  private readonly listForCleanup: ReadScreens;
  private readonly checkScreen: (screen: EngineScreen) => EngineScreen;
  private readonly memories = new Map<ScreenKey, ScreenMemory>();
  // A desktop listing may omit a window temporarily. As long as a caller holds
  // its screen, any listing can recover its identity, even a status check.
  private readonly byId = new Map<string, WeakRef<object>>();
  private readonly collected = new FinalizationRegistry<string>((id) => {
    if (this.byId.get(id)?.deref() === undefined) this.byId.delete(id);
  });
  // Until a locator finishes, its ref keeps just the revision strings alive.
  // Another window's lookups cannot evict them, even during a temporary omission.
  private readonly outstanding = new WeakMap<NodeRef, Map<string, string>>();
  private readonly omitted = new Map<string, WeakRef<Map<string, string>>>();
  private readonly released = new FinalizationRegistry<string>((id) => {
    if (this.omitted.get(id)?.deref() === undefined) this.omitted.delete(id);
  });
  // Each in-flight call remembers just the closes it could have missed.
  private readonly pending = new Set<Set<string>>();
  private issued = 0;
  private latest = 0;
  // A call still in flight when a listing returns can observe either side of a close.
  private observedThrough = 0;
  private closedThrough = 0;
  // A read issued before reset may discover a replacement while a reopen is pending.
  private readonly unconfirmed = new Set<string>();
  // A close can overlap both an open still navigating and one that already replied.
  private opening = 0;
  private completedOpens = 0;
  private primary: string | undefined;
  private refresh: AbortController | undefined;

  constructor(readScreens: ReadScreens, listForCleanup: ReadScreens, checkScreen: (screen: EngineScreen) => EngineScreen) {
    this.readScreens = readScreens;
    this.listForCleanup = listForCleanup;
    this.checkScreen = checkScreen;
  }

  /** The active and pinned aliases never share a ref with a physical window. */
  memory(operation: EngineCall): ScreenMemory {
    return this.remember(operation.screenId ?? ACTIVE_SCREEN);
  }

  /** Looking up a swipe target must not bring back a closed window. */
  root(operation: EngineCall): NodeRef | undefined {
    return this.memories.get(operation.screenId ?? ACTIVE_SCREEN)?.root;
  }

  /** Save the newest revision for each node and keep it available to overlapping actions. */
  record(located: Map<string, string>, ref: NodeRef): void {
    this.outstanding.set(ref, located);
    located.delete(ref.id);
    located.set(ref.id, ref.revision);
  }

  /** Check a reference without creating a new window identity. */
  revision(operation: EngineCall, nodeId: string): string | undefined {
    const id = operation.screenId ?? ACTIVE_SCREEN;
    const located = this.memories.get(id)?.located ?? (id === ACTIVE_SCREEN ? undefined : this.omitted.get(id)?.deref());
    return located?.get(nodeId);
  }

  /** Window ids are never reused. The index itself keeps no window alive. */
  private identity(id: string, memory?: ScreenMemory): object {
    let identity = this.byId.get(id)?.deref();
    if (identity === undefined) {
      identity = memory?.identity ?? {};
      this.byId.set(id, new WeakRef(identity));
      this.collected.register(identity, id);
    }
    // Only a listing or open can restore a screen. A late locator reply cannot.
    if (memory !== undefined) memory.identity = identity;
    return identity;
  }

  /** Remember the viewport and revision history independently of screen discovery. */
  private remember(id: ScreenKey): ScreenMemory {
    let held = this.memories.get(id);
    if (held === undefined) {
      // Discovery can happen at any point before delivery. Only a read started
      // after delivery is guaranteed to have seen a still-open window.
      const located = id === ACTIVE_SCREEN ? undefined : this.omitted.get(id)?.deref();
      held = { identity: {}, firstListing: this.issued + 1, root: undefined, located: located ?? new Map() };
      this.memories.set(id, held);
    }
    return held;
  }

  /** A close through the pinned alias closes the physical window too. */
  async close(id: string, operation: EngineCall, by: 'id' | 'index', run: () => Promise<void>): Promise<void> {
    const primary = this.primary;
    const startedMs = Date.now();
    try {
      await run();
    } catch (error) {
      // screen.close() checks status itself. Indexed closes lack that check, even when replay attributes them to the test.
      if (by === 'index') this.checkAfterFailure(operation, startedMs);
      throw error;
    }
    this.forget(id);
    if (id !== FIRST_SCREEN) return;
    // A restart can finish between the close's status read and its reply.
    // Only a stable primary identifies the closed window without a fresh read.
    if (primary !== undefined && primary === this.primary) this.forget(primary);
    else this.reconcile(operation, startedMs);
  }

  /** A listing can omit a temporarily unreadable window even while a locator action is in flight. */
  private forget(id: string, reason: 'closed' | 'missing' = 'closed'): void {
    const located = this.memories.get(id)?.located;
    if (reason === 'closed') {
      this.omitted.delete(id);
      for (const closed of this.pending) closed.add(id);
    } else {
      // An overlapping read can rediscover a live window or return an old snapshot. Confirm it after delivery.
      this.observedThrough = this.issued;
      if (located?.size && this.omitted.get(id)?.deref() !== located) {
        this.omitted.set(id, new WeakRef(located));
        this.released.register(located, id);
      }
    }
    this.unconfirmed.delete(id);
    this.memories.delete(id);
    if (this.primary === id) this.primary = undefined;
  }

  /** Keep the stable root refs of the pinned and active aliases across app lifecycles. */
  private retire(ids: Iterable<ScreenKey>): void {
    this.latest = this.issued;
    this.observedThrough = this.issued;
    this.refresh?.abort();
    for (const id of ids) {
      if (id !== ACTIVE_SCREEN && id !== FIRST_SCREEN) this.forget(id);
    }
  }

  /** Nothing started before the handle ended can introduce another live window. */
  clear(): void {
    this.closedThrough = this.issued;
    this.omitted.clear();
    this.retire(this.memories.keys());
  }

  /** Only an open that could have changed the app can supersede a reset. */
  private finishOpen(refused: boolean): void {
    this.opening--;
    if (refused) {
      if (this.opening > 0) return;
      for (const id of this.unconfirmed) this.forget(id);
    } else {
      this.closedThrough = 0;
      this.completedOpens++;
      this.unconfirmed.clear();
    }
  }

  /** A queued open can expose its replacement before either operation replies. */
  async changeApp(operation: EngineCall, change: 'open' | 'launch' | 'restart' | 'close', run: () => Promise<void>): Promise<void> {
    const completed = this.completedOpens;
    // An overlapping open may expose its new windows before the close replies.
    const previous = change === 'open' ? [] : [...this.memories.keys()];
    // A listing can settle during an earlier open that is later refused.
    const known = this.unconfirmed.size > 0 || previous.some((id) => id !== ACTIVE_SCREEN && id !== FIRST_SCREEN);
    if (change !== 'close') this.opening++;
    let refused = false;
    const inFlight = this.pending.size !== 0;
    const before = this.issued;
    const startedMs = Date.now();
    try {
      await run();
      // A pre-reset read can deliver the old popup or its replacement while the app reopens.
      if (change === 'open' && this.unconfirmed.size > 0) this.reconcile(operation, startedMs);
    } catch (error) {
      refused = (isE2EError(error) ? error.code : asEngineError(error)?.code) === 'UNSUPPORTED_CAPABILITY';
      // A launch can fail while reading replacement windows. Those discoveries may still be live.
      if (change === 'restart' || change === 'launch') refused = false;
      if (refused) throw error;
      if (inFlight || before !== this.issued || known) {
        this.checkAfterFailure(operation, startedMs);
      }
      throw error;
    } finally {
      if (change !== 'close') this.finishOpen(refused);
    }
    if (change === 'open') return;
    if (change === 'launch') {
      // A pending listing can still deliver an old window after the launch check finishes.
      this.observedThrough = this.issued;
      if (known || inFlight || before !== this.issued) this.reconcile(operation, startedMs);
      return;
    }
    // Without an overlapping open, close, reset and storage restore leave the app closed.
    if (change === 'close' && this.opening === 0 && this.completedOpens === completed) return this.clear();
    // If the pending reopen is refused, a delayed read still predates the reset.
    if (change === 'close' && this.completedOpens === completed) this.closedThrough = this.issued;
    // A restart can reattach to an existing app. Only a fresh listing tells us which windows survived.
    if (change === 'restart') this.primary = undefined;
    this.retire(change === 'close' ? previous : []);
    if (inFlight || before !== this.issued || (change === 'restart' && known)) this.reconcile(operation, startedMs);
  }

  /** A result can predate a close even when delivered after a newer listing. */
  private identify(screen: EngineScreen, closed: Set<string>, sequence: number): EngineScreen {
    const { id } = this.checkScreen(screen);
    const live = sequence > this.closedThrough && !closed.has(id);
    if (live) this.unconfirmed.delete(id);
    else if (this.opening > 0 && !closed.has(id)) {
      if (!this.memories.has(id)) this.unconfirmed.add(id);
    } else return sessionWindow(screen, this.identity(id));
    return sessionWindow(screen, this.identity(id, this.remember(id)));
  }

  /** Opening can overlap a restart or a listing that has already seen the new window close. */
  async open(operation: EngineCall, create: () => Promise<EngineScreen>): Promise<EngineScreen> {
    const inFlight = this.pending.size !== 0;
    const sequence = ++this.issued;
    const closed = new Set<string>();
    this.pending.add(closed);
    const startedMs = Date.now();
    try {
      const opened = this.identify(await create(), closed, sequence);
      if (sequence <= this.observedThrough && sequence > this.closedThrough && !closed.has(opened.id)) this.reconcile(operation, startedMs);
      return opened;
    } catch (error) {
      if (inFlight || sequence !== this.issued) this.checkAfterFailure(operation, startedMs);
      throw error;
    } finally {
      this.pending.delete(closed);
    }
  }

  /** A missing window first seen during this read may have opened after the engine took its snapshot. */
  private retireMissing(sequence: number, screens: readonly EngineScreen[]): boolean {
    const present = new Set(screens.map((screen) => screen.id));
    let uncertain = false;
    for (const [key, remembered] of this.memories) {
      if (key === ACTIVE_SCREEN || key === FIRST_SCREEN || present.has(key)) continue;
      if (remembered.firstListing <= sequence) this.forget(key, 'missing');
      else uncertain = true;
    }
    return uncertain;
  }

  /** Track every engine read, including retries. Only context listings put the primary first. */
  async list(operation: SessionCall, order: 'engine' | 'primary'): Promise<EngineScreenList> {
    const sequence = ++this.issued;
    const closed = new Set<string>();
    this.pending.add(closed);
    const startedMs = Date.now();
    try {
      const { screens, primaryId, activeId } = await this.readScreens(operation);
      const overlapping = sequence <= this.observedThrough;
      const discovered = overlapping && screens.some(({ id }) => !closed.has(id) && !this.memories.has(id));
      const listed = screens.map((screen) => this.identify(screen, closed, sequence));
      if (sequence > this.latest) {
        this.latest = sequence;
        this.primary = primaryId !== undefined && !closed.has(primaryId) ? primaryId : undefined;
        if (this.primary === undefined || !listed.some((screen) => screen.id === this.primary)) {
          // The pinned alias outlives the window. In-flight actions still need its locator revisions.
          const pinned = this.memories.get(FIRST_SCREEN);
          if (pinned !== undefined) pinned.root = undefined;
        }
      }
      if (sequence > this.closedThrough) {
        this.observedThrough = this.issued;
        // Check both directions. An earlier call may be the one that saw the popup disappear.
        if (this.retireMissing(sequence, listed) || discovered) this.reconcile(operation, startedMs);
      }
      const first = order === 'primary' ? listed.findIndex((screen) => screen.id === primaryId) : -1;
      if (first > 0) listed.unshift(...listed.splice(first, 1));
      return { screens: listed, primaryId, activeId };
    } finally {
      this.pending.delete(closed);
    }
  }

  /** A failed operation can discard a provisional tab, even one a pending listing has yet to deliver. */
  private checkAfterFailure(operation: EngineCall, startedMs: number): void {
    this.observedThrough = this.issued;
    this.reconcile(operation, startedMs);
  }

  /** A delayed read can capture either side of a restart. Confirm ambiguous discoveries without blocking the caller. */
  private reconcile(operation: EngineCall, startedMs: number): void {
    const timeoutMs = operation.timeoutMs - (Date.now() - startedMs);
    if (timeoutMs <= 0 || operation.signal.aborted) return;
    this.refresh?.abort();
    this.refresh = new AbortController();
    const signal = AbortSignal.any([operation.signal, this.refresh.signal]);
    // A failed diagnostic leaves pending engine errors for the next step and cleanup for the next successful listing.
    const sequence = ++this.issued;
    // Like isClosed(), this must work even after the last tab has closed.
    const { screenId: _screen, ...unbound } = operation;
    void this.listForCleanup({ ...unbound, signal, timeoutMs, diagnostic: true }).then(({ screens }) => {
      if (!signal.aborted && sequence > this.latest) this.retireMissing(sequence, screens);
    }).catch(() => undefined);
  }
}
