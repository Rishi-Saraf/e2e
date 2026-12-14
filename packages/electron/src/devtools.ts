/**
 * The DevTools protocol calls on a window's document and its nodes: the read
 * in the page's own world, the `in-page/` functions that run in the engine's
 * isolated world, and the DOM snapshot.
 */

import { decodeJsonTransfer, encodeJsonTransfer, READER_INIT_SCRIPTS, readSemanticsFunction, REGISTRY_KEY, type JsonTransfer, type RawObservedNode, type SemanticMode } from '@e2e-dev/dom';
import type { Session } from './cdp/connection.ts';
import { stale } from './errors.ts';
import { activeUnder, nodeOp, queryAll, type NodeOps } from './in-page/node-ops.ts';
import { thrown, WORLD_NAME, type PageTarget } from './page.ts';
import { DomSnapshot } from './snapshot.ts';

// The function itself is the receiver. Its arguments cross the protocol as data.
const CALL = 'function (...args) { return this(...args); }';
const NODE_OP = nodeOp.toString();
const ACTIVE_UNDER = activeUnder.toString();

/** What one read of a document asks of the reader. */
export interface PageReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>;
  /** A second projection of the same document, for a read whose own is not the one a trace shows. */
  readonly screen?: Extract<SemanticMode, { kind: 'tree' }>;
}

/** The nodes one projection of a document listed. */
export interface PageNodes<Node = RawObservedNode> {
  readonly nodes: Node[];
  /** The id the reader stamped on each node's element, aligned with `nodes`. */
  readonly ids: string[];
  readonly truncated: boolean;
}

/** One document's read, as the page answers it. */
export interface PageRead<Node = RawObservedNode> extends PageNodes<Node> {
  /** The observation projection of the same document, read in the same call, when the read asked for one. */
  readonly screen?: PageNodes<Node>;
  readonly title: string;
  /** The window's inner size, in CSS pixels. */
  readonly viewport: { readonly width: number; readonly height: number };
  /** The ids of the elements each selector matched, by selector, in no order across shadow roots. */
  readonly selected: Record<string, string[]>;
  /** Selectors the page could not parse, with why. */
  readonly invalid: Record<string, string>;
}

/**
 * Sent to the page. A row avoids quoting the same keys for every node twice (the reader's JSON inside
 * the protocol's). Keep null, false and empty strings distinct. Only an iframe has frame metadata.
 */
function packNode(node: RawObservedNode) {
  const { checked, disabled, selected, expanded, pressed, focused, hidden, secure, readonly, empty } = node.states;
  const frame = node.frameSelector === undefined ? null : { frameSelector: node.frameSelector, frame: node.frame, frameInset: node.frameInset };
  return [
    node.parent, node.role, node.name, node.labels, node.text, node.value, node.selection, node.inputPurpose,
    checked, disabled, selected, expanded, pressed, focused, hidden, secure, readonly, empty,
    node.level, node.attributes, node.testId, node.rect, node.origin, node.ariaHidden ?? false, frame,
  ] as const;
}

/** Restores the reader's shape before either projection is assembled. */
function unpackNode(row: ReturnType<typeof packNode>): RawObservedNode {
  const [
    parent, role, name, labels, text, value, selection, inputPurpose,
    checked, disabled, selected, expanded, pressed, focused, hidden, secure, readonly, empty,
    level, attributes, testId, rect, origin, ariaHidden, frame,
  ] = row;
  const node: RawObservedNode = {
    parent, role, name, labels, text, value, selection, inputPurpose,
    states: { checked, disabled, selected, expanded, pressed, focused, hidden, secure, readonly, empty },
    level, attributes, testId, rect, origin,
  };
  if (ariaHidden) node.ariaHidden = true;
  if (frame !== null) {
    node.frameSelector = frame.frameSelector;
    if (frame.frame !== undefined) node.frame = frame.frame;
    if (frame.frameInset !== undefined) node.frameInset = frame.frameInset;
  }
  return node;
}

/**
 * The read, as one function expression of `(options, selectors)`. Its answer
 * is encoded for transfer (`encodeJsonTransfer`), one string that crosses
 * the protocol in one piece; Electron is Chromium, which takes non-ASCII
 * text faster as base64.
 */
const PAGE_READ = `(options, selectors) => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const queryAll = ${queryAll.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  // No prototype: __proto__ is a selector too, and an entry like any other.
  const matched = Object.create(null);
  const invalid = Object.create(null);
  const keep = new Set();
  for (const selector of selectors) {
    try {
      matched[selector] = queryAll(selector);
      for (const element of matched[selector]) keep.add(element);
    } catch (error) {
      invalid[selector] = error instanceof Error ? error.message : String(error);
    }
  }
  const registry = ${JSON.stringify(REGISTRY_KEY)};
  const read = readSemantics(document.documentElement, { ...options, registry, keep });
  const selected = Object.create(null);
  if (selectors.length > 0) {
    const listed = new Set(read.ids);
    for (const selector in matched) selected[selector] = matched[selector].map((element) => element[REF_KEY]).filter((id) => listed.has(id));
  }
  const packNode = ${packNode.toString()};
  const part = (read) => ({ nodes: read.nodes.map(packNode), ids: read.ids, truncated: read.truncated });
  const data = { ...part(read), title: document.title, viewport: { width: innerWidth, height: innerHeight }, selected, invalid };
  if (read.screen) data.screen = part(read.screen);
  return encodeJsonTransfer(data, true);
}`;

/**
 * Attaches to every window the app opens from here on, each held before its
 * first document runs a script until `startWithReaderScripts` lets it go. A
 * window already running when this is sent is attached and not held.
 */
export async function holdNewWindows(root: Session): Promise<void> {
  await root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'page' }] });
}

/**
 * Registers the scripts the reader depends on, before the app's own scripts
 * in every document the window loads from here on and at once in the one it
 * already shows, then lets a held window run. A held window answers nothing
 * until it runs, so the release goes out behind the scripts without waiting
 * for their answers: the session takes its commands in order. A window that
 * was not held is not waiting, and the release does nothing.
 */
export function startWithReaderScripts(session: Session): void {
  for (const source of READER_INIT_SCRIPTS) session.send('Page.addScriptToEvaluateOnNewDocument', { source, runImmediately: true }).catch(() => undefined);
  session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
}

let objectGroups = 0;

/** A DevTools object group of one call's own: releasing it frees that call's handles and never another's still in use. */
function newObjectGroup(): string {
  objectGroups += 1;
  return `${WORLD_NAME}${objectGroups}`;
}

export class DevTools {
  constructor(private readonly action?: { page: PageTarget; contextId: number; group: string; nodes: Map<number, string> }) {}

  /**
   * Resolve a node once for the checks and input of one action. Its handle stays in the original
   * isolated world, and each operation still checks attachment. Release even on cancellation.
   */
  withAction(page: PageTarget, run: (tools: DevTools) => Promise<void>): Promise<void> {
    return this.inWorld(page, (_session, contextId, group) => run(new DevTools({ page, contextId, group, nodes: new Map() })));
  }

  /** Resolves the isolated-world handle, shared only within the action's object group. */
  private async resolveNode(page: PageTarget, backendNodeId: number, executionContextId: number, objectGroup: string): Promise<string> {
    const handles = this.action?.nodes;
    const cached = handles?.get(backendNodeId);
    if (cached !== undefined) return cached;
    const { object } = await page.session.send('DOM.resolveNode', { backendNodeId, executionContextId, objectGroup });
    if (object.objectId === undefined) throw stale(`node ${backendNodeId} is no longer in the window`);
    handles?.set(backendNodeId, object.objectId);
    return object.objectId;
  }

  /** Runs `work` in the window's isolated world with an object group of its own, released when the call ends. */
  private async inWorld<T>(page: PageTarget, work: (session: Session, contextId: number, group: string) => Promise<T>): Promise<T> {
    const { session } = page;
    if (this.action !== undefined) {
      if (this.action.page !== page) throw stale('the node belongs to another window');
      return await work(session, this.action.contextId, this.action.group);
    }
    const contextId = await page.world();
    const group = newObjectGroup();
    try {
      return await work(session, contextId, group);
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup: group }).catch(() => undefined);
    }
  }

  /**
   * Runs one of `NodeOps` on a node in the isolated world and returns its
   * JSON result. A node the document dropped fails as stale.
   */
  callOn<K extends keyof NodeOps>(page: PageTarget, backendNodeId: number, name: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const node = await this.resolveNode(page, backendNodeId, executionContextId, objectGroup);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: node }, { value: name }, { value: args }],
        returnByValue: true,
        awaitPromise: true,
      });
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      return result.value;
    });
  }

  /**
   * The backend id of the element a field action on the node works on: the
   * node's own, or, for the text of a label, the control the label names
   * (`followLabel` in `NodeOps`).
   */
  followLabel(page: PageTarget, backendNodeId: number): Promise<number> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const node = await this.resolveNode(page, backendNodeId, executionContextId, objectGroup);
      const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: node }, { value: 'followLabel' satisfies keyof NodeOps }, { value: [] }],
      });
      if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
      if (result.objectId === undefined) return backendNodeId;
      const control = (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
      this.action?.nodes.set(control, result.objectId);
      return control;
    });
  }

  /**
   * Whether the element with keyboard focus takes typed text. Page script
   * stops at the host of a closed shadow root; the DevTools protocol reaches
   * into one, so the walk goes on inside until it finds the focused element.
   */
  focusedTakesText(page: PageTarget): Promise<boolean> {
    return this.inWorld(page, async (session, executionContextId, objectGroup) => {
      const focusedUnder = async (objectId: string): Promise<string | undefined> =>
        (await session.send('Runtime.callFunctionOn', { objectId, functionDeclaration: ACTIVE_UNDER, arguments: [{ objectId }], objectGroup })).result.objectId;
      const { result: document } = await session.send('Runtime.evaluate', { expression: 'document', contextId: executionContextId, objectGroup });
      const first = document.objectId === undefined ? undefined : await focusedUnder(document.objectId);
      if (first === undefined) return false;
      let active: string = first;
      for (;;) {
        const { node } = await session.send('DOM.describeNode', { objectId: active, depth: 1, pierce: true });
        const closed = node.shadowRoots?.find((root) => root.shadowRootType === 'closed');
        if (closed === undefined) break;
        const { object: root } = await session.send('DOM.resolveNode', { backendNodeId: closed.backendNodeId, executionContextId, objectGroup });
        // Nothing focused inside: the host itself has focus.
        const inner: string | undefined = root.objectId === undefined ? undefined : await focusedUnder(root.objectId);
        if (inner === undefined) break;
        active = inner;
      }
      const { result } = await session.send('Runtime.callFunctionOn', {
        objectId: await page.script(NODE_OP, executionContextId),
        functionDeclaration: CALL,
        objectGroup,
        arguments: [{ objectId: active }, { value: 'takesText' satisfies keyof NodeOps }, { value: [] }],
        returnByValue: true,
      });
      return result.value === true;
    });
  }

  /**
   * Reads the window's document in the page's own world, where the reader's
   * scripts keep closed shadow roots and the order of modal dialogs, and
   * queries `selectors` in the same call.
   */
  async read(page: PageTarget, options: PageReadOptions, selectors: readonly string[]): Promise<PageRead> {
    const { result, exceptionDetails } = await page.session.send('Runtime.callFunctionOn', {
      objectId: await page.script(PAGE_READ),
      functionDeclaration: CALL,
      arguments: [{ value: options }, { value: selectors }],
      returnByValue: true,
    });
    if (exceptionDetails !== undefined) throw new Error(thrown(exceptionDetails));
    // The reader's own answer; the caller checks that its ids and nodes align.
    const { nodes, screen: trace, ...data } = decodeJsonTransfer(result.value as JsonTransfer<PageRead<ReturnType<typeof packNode>>>);
    return {
      ...data,
      nodes: nodes.map(unpackNode),
      ...(trace === undefined ? {} : { screen: { ...trace, nodes: trace.nodes.map(unpackNode) } }),
    };
  }

  /**
   * The backend id of the element a read listed under `id`, which every node
   * call addresses it by. A node the document dropped, or one of a document
   * the window no longer shows, fails as stale.
   */
  async backendNodeOf(page: PageTarget, id: string): Promise<number> {
    const { session } = page;
    const objectGroup = newObjectGroup();
    try {
      const { result } = await session.send('Runtime.evaluate', { expression: `globalThis[Symbol.for(${JSON.stringify(REGISTRY_KEY)})]?.get(${JSON.stringify(id)})?.deref()`, objectGroup });
      if (result.objectId === undefined) throw stale(`node ${id} is no longer in the window`);
      return (await session.send('DOM.describeNode', { objectId: result.objectId })).node.backendNodeId;
    } finally {
      void session.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
    }
  }

  /** One DOM snapshot of the window's main document, the only place one is captured; undefined while it has none. */
  async snapshot(page: PageTarget): Promise<DomSnapshot | undefined> {
    const { documents, strings } = await page.session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });
    const document = documents[0];
    return document === undefined ? undefined : new DomSnapshot(document, strings);
  }
}
