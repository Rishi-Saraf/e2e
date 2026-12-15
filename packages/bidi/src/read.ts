/**
 * Reading a tab: one in-page read per document, the tab's and each frame's
 * it enters, stitched into one tree whose boxes are all in the tab's
 * viewport, by the projection the web engine uses (`@e2e-dev/dom`).
 * `observe` reads the observation projection and enters frames on the app's
 * site; `locate` reads every element with the single-node projection and
 * resolves the expression over that tree with core's resolver, entering a
 * frame only for a `frame` expression. The engine's two kinds of `custom`
 * locator node are `selector` (a CSS or XPath selector, `value` its text)
 * and `frame` (the query `source` inside the iframe `value` selects).
 */

import {
  EngineError,
  matchesText,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  sameSite,
  TestError,
  type CustomLocatorExpression,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import { frameGone, stale, unsupported } from './errors.ts';
import { assembleTree, SECURE_FIELD_SELECTOR, type AllCandidateFilter, type FrameChild } from '@e2e-dev/dom';
import { pageCall, pageRead, type ReadAnswer, type ReadOptions } from './page-lib.ts';
import { MAX_FRAME_DEPTH, ROOT_ID, type Tab } from './tab.ts';
import { BidiClosedError, BidiError } from './protocol/connection.ts';

/** The most nodes one observation lists, across its documents, as the web engine caps it. */
const MAX_OBSERVED_NODES = 3_000;
/** Unlimited locate node cap so large pages (>50,000 elements) never truncate or falsely stall on no-match. */
const MAX_LOCATE_NODES = Number.MAX_SAFE_INTEGER;
/** Default id block reserved before reading one document in `all` mode; extended when a document exceeds it. */
const LOCATE_ID_BATCH = 10_000;

/** What a read needs beside the tab. */
export interface ReadContext {
  readonly testIdAttribute: string;
  /** The app's site; a frame off it stays a boundary node in an observation. Undefined admits no child frame but blank ones. */
  readonly site: string | undefined;
  /** Whether a read with non-ASCII text crosses the protocol as base64 (`prefersBase64Transfer`). */
  readonly base64Transfer: boolean;
  /** Reserves `count` ids for a read and returns the first. */
  reserveIds(count: number): number;
}

/** One document read and stitched. */
interface Captured {
  readonly tree: SemanticNode;
  readonly nodeCount: number;
  readonly truncated: boolean;
  /** The main document's read, for its location and viewport. */
  readonly answer: ReadAnswer;
  /** Ids each selector matched, across every document read. */
  readonly selected: Map<string, Set<string>>;
  /** The ids of the nodes under `aria-hidden`, across every document read. */
  readonly ariaHidden: Set<string>;
  /** Labels the reader found across all read documents for label queries to match. */
  readonly labels: Map<string, readonly string[]>;
  /** The browsing context each node's document is, so a selector answers within one document. */
  readonly documentOf: Map<string, string>;
  /** The browsing context of the document each entered iframe node shows. */
  readonly frameContexts: Map<string, string>;
  /** Element ids that are 0x0 yet visible to ARIA role queries. */
  readonly roleVisible: Set<string>;
  /** Element ids with indeterminate / `aria-checked="mixed"` state. */
  readonly mixedChecked: Set<string>;
  /** Element ids with `aria-pressed="mixed"` state. */
  readonly mixedPressed: Set<string>;
}

interface WalkStep {
  readonly selectors: readonly string[];
  readonly filter?: AllCandidateFilter;
  readonly enterFrames: boolean;
  readonly frameSelectors?: readonly string[];
}

interface Walk {
  readonly tab: Tab;
  readonly context: ReadContext;
  readonly mode: 'tree' | 'all';
  /** Whether a frame is entered: in an observation, frames on the site; in a locate, only when the expression has a frame. */
  readonly enterFrames: boolean;
  /** In a locate, the `frame` selectors named by the expression: iframes matching none of them are skipped. */
  readonly frameSelectors?: readonly string[];
  readonly selectors: readonly string[];
  /** Optional candidate filter for single-document filtered locates. */
  readonly filter?: AllCandidateFilter;
  /** Per-depth selectors and filters for a pure `frame` chain (`frameLocator(...).getBy...`). */
  readonly steps?: readonly WalkStep[];
  readonly deadline: number;
}

/** Reads the tab's document and the frames the walk enters. */
async function capture(walk: Walk, browsingContext: string, framePath: readonly string[], budget: number): Promise<Captured> {
  const step = walk.steps?.[framePath.length];
  const selectors = step === undefined ? walk.selectors : step.selectors;
  const filter = step === undefined ? walk.filter : step.filter;
  const enterFrames = step === undefined ? walk.enterFrames : step.enterFrames;
  const frameSelectors = step === undefined ? walk.frameSelectors : step.frameSelectors;
  let answer: ReadAnswer;
  if (walk.mode === 'tree') {
    const idSeed = walk.context.reserveIds(budget);
    const options: ReadOptions = {
      testIdAttribute: walk.context.testIdAttribute,
      secureFieldSelector: SECURE_FIELD_SELECTOR,
      mode: { kind: 'tree', maxNodes: budget, idSeed, nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT },
    };
    answer = await pageRead(walk.tab.connection, browsingContext, options, selectors, walk.context.base64Transfer);
  } else {
    // Always reserve the full `maxNodes` block before calling `pageRead` so the page can never stamp past the reserved range.
    // On huge pages (> LOCATE_ID_BATCH elements), double the reserved block and re-read until the document fits untruncated.
    let batch = Math.min(budget, LOCATE_ID_BATCH);
    while (true) {
      const idSeed = walk.context.reserveIds(batch);
      const options: ReadOptions = {
        testIdAttribute: walk.context.testIdAttribute,
        secureFieldSelector: SECURE_FIELD_SELECTOR,
        mode: { kind: 'all', maxNodes: batch, idSeed, ...(filter === undefined ? {} : { filter }) },
      };
      answer = await pageRead(walk.tab.connection, browsingContext, options, selectors, walk.context.base64Transfer);
      if (!answer.truncated || batch >= budget) break;
      batch = Math.min(budget, batch * 2);
    }
  }
  const invalid = Object.entries(answer.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `the selector ${JSON.stringify(invalid[0])} is not one the page can read: ${invalid[1]}`);
  const { nodes } = answer;
  const ids = [...answer.ids];
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) throw stale('the page had no document to read');
  walk.tab.remember(browsingContext, ids);
  if (framePath.length === 0) {
    walk.tab.rootPageId = ids[0];
    ids[0] = ROOT_ID;
  }
  const selected = new Map<string, Set<string>>();
  for (const [selector, matched] of Object.entries(answer.selected)) selected.set(selector, new Set(matched.map((id) => (framePath.length === 0 && id === walk.tab.rootPageId ? ROOT_ID : id))));
  const ariaHidden = new Set(ids.filter((_, index) => nodes[index]?.ariaHidden === true));
  const labels = new Map<string, readonly string[]>();
  for (const [index, id] of ids.entries()) {
    const found = nodes[index]?.labels;
    if (found !== null && found !== undefined) labels.set(id, found);
  }
  const documentOf = new Map<string, string>(ids.map((id) => [id, browsingContext]));
  const frameContexts = new Map<string, string>();
  const mapRootId = (id: string): string => (framePath.length === 0 && id === walk.tab.rootPageId ? ROOT_ID : id);
  const roleVisible = new Set((answer.roleVisible ?? []).map(mapRootId));
  const mixedChecked = new Set((answer.mixedChecked ?? []).map(mapRootId));
  const mixedPressed = new Set((answer.mixedPressed ?? []).map(mapRootId));
  let nodeCount = nodes.length;
  let truncated = answer.truncated;
  const children = new Map<number, FrameChild>();
  const candidates: { readonly index: number; readonly child: string; readonly selector: string; readonly inset: NonNullable<(typeof nodes)[number]['frameInset']>; readonly ariaHidden: boolean }[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const raw = nodes[index]!;
    if (raw.frameSelector === undefined || raw.frame === undefined || raw.frameInset === undefined) continue;
    const child = answer.frames[raw.frame];
    if (child === null || child === undefined) continue;
    walk.tab.linkFrame(child, browsingContext, raw.frameSelector);
    if (!enterFrames) continue;
    if (frameSelectors !== undefined && !frameSelectors.some((selector) => selected.get(selector)?.has(ids[index]!) === true)) continue;
    candidates.push({ index, child, selector: raw.frameSelector, inset: raw.frameInset, ariaHidden: raw.ariaHidden === true });
  }
  const urls = walk.mode === 'tree' && candidates.length > 0 ? await frameUrls(walk.tab, browsingContext, candidates.map((candidate) => candidate.child)) : undefined;
  for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
    const { index, child, selector, inset, ariaHidden: frameAriaHidden } = candidates[candidateIndex]!;
    if (urls !== undefined) {
      const url = urls[candidateIndex];
      if (url === undefined) {
        // As below: a frame that closed under the read leaves the tree incomplete.
        truncated = true;
        continue;
      }
      if (!isOnSiteFrame(url, walk.context.site)) continue;
    }
    if (framePath.length >= MAX_FRAME_DEPTH || budget - nodeCount <= 0 || Date.now() >= walk.deadline) {
      truncated = true;
      continue;
    }
    let read: Captured;
    try {
      read = await capture(walk, child, [...framePath, selector], budget - nodeCount);
    } catch (cause) {
      // Only a frame that navigated or closed under the read leaves the tree incomplete, not wrong; a lost connection or any other failure fails the read at any depth.
      if (cause instanceof BidiClosedError || !frameGone(cause)) throw cause;
      truncated = true;
      continue;
    }
    // The frame can navigate between the URL check and the read, and a read answers for the document it found: an off-site one stays a boundary.
    if (walk.mode === 'tree' && !isOnSiteFrame(read.answer.href, walk.context.site)) continue;
    children.set(index, { tree: read.tree, inset });
    frameContexts.set(ids[index]!, child);
    for (const [id, document] of read.documentOf) documentOf.set(id, document);
    for (const [id, document] of read.frameContexts) frameContexts.set(id, document);
    nodeCount += read.nodeCount;
    truncated ||= read.truncated;
    // A frame under aria-hidden is out of the accessibility tree with everything in it.
    for (const id of frameAriaHidden ? read.documentOf.keys() : read.ariaHidden) ariaHidden.add(id);
    for (const [id, found] of read.labels) labels.set(id, found);
    for (const id of read.roleVisible) roleVisible.add(id);
    for (const id of read.mixedChecked) mixedChecked.add(id);
    for (const id of read.mixedPressed) mixedPressed.add(id);
    for (const [matchedSelector, matched] of read.selected) {
      const into = selected.get(matchedSelector) ?? new Set();
      for (const id of matched) into.add(id);
      selected.set(matchedSelector, into);
    }
  }
  return { tree: assembleTree(nodes, ids, framePath, children), nodeCount, truncated, answer, selected, ariaHidden, labels, documentOf, frameContexts, roleVisible, mixedChecked, mixedPressed };
}

/** The URL a frame's browsing context shows, as the browser reports it. */
async function frameUrl(tab: Tab, context: string): Promise<string | undefined> {
  try {
    const { contexts } = await tab.connection.send('browsingContext.getTree', { root: context, maxDepth: 0 });
    return contexts[0]?.url ?? '';
  } catch (cause) {
    if (cause instanceof BidiError && cause.error === 'no such frame') return undefined;
    throw cause;
  }
}

/**
 * The URLs of sibling child frames under `parentContext`. Queries `parentContext`
 * once with `maxDepth: 1` when there are multiple candidates, avoiding one
 * `browsingContext.getTree` RPC per iframe.
 */
async function frameUrls(tab: Tab, parentContext: string, children: readonly string[]): Promise<(string | undefined)[]> {
  if (children.length === 1) return [await frameUrl(tab, children[0]!)];
  let tree: readonly { readonly context: string; readonly url: string; readonly children?: readonly { readonly context: string; readonly url: string }[] | null }[];
  try {
    ({ contexts: tree } = await tab.connection.send('browsingContext.getTree', { root: parentContext, maxDepth: 1 }));
  } catch (cause) {
    if (cause instanceof BidiError && cause.error === 'no such frame') return children.map(() => undefined);
    throw cause;
  }
  const direct = tree[0]?.children;
  if (!Array.isArray(direct)) return await Promise.all(children.map((child) => frameUrl(tab, child)));
  const byContext = new Map<string, string>();
  for (const child of direct) byContext.set(child.context, child.url);
  return children.map((child) => byContext.get(child));
}

/**
 * Whether a frame's document is on the app's site. `about:blank` and
 * `srcdoc` documents inherit their parent's origin; a `data:` document has an
 * opaque one and is not admitted.
 */
function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}

/** Reads the tab for an observation. */
export async function observeTab(tab: Tab, context: ReadContext, deadline: number): Promise<EngineSnapshot> {
  const read = await capture({ tab, context, mode: 'tree', enterFrames: true, selectors: [], deadline }, tab.context, [], MAX_OBSERVED_NODES);
  return {
    location: read.answer.href,
    root: read.tree,
    viewport: read.answer.viewport,
    ...(read.truncated ? { truncated: true } : {}),
  };
}

/** A `custom` node as this engine reads it: a page selector, or a frame and the query inside it. */
type BidiNode = { readonly kind: 'selector'; readonly selector: string; readonly scope?: LocatorExpression } | { readonly kind: 'frame'; readonly selector: string; readonly source: LocatorExpression };

/**
 * What a `custom` node says, or `UNSUPPORTED_CAPABILITY` for one this engine
 * did not make: another type, a selector that is no string, a frame with no
 * query inside it, or a frame scoped to a match of the page around it.
 */
function bidiNode(expression: CustomLocatorExpression): BidiNode {
  const { type, value } = expression;
  if (typeof value !== 'string' || value === '') throw unsupported(`a bidi() ${JSON.stringify(type)} locator takes a selector string`);
  if (type === 'selector' && expression.source === undefined) return { kind: 'selector', selector: value, ...(expression.scope === undefined ? {} : { scope: expression.scope }) };
  if (type === 'frame' && expression.source !== undefined && expression.scope === undefined) return { kind: 'frame', selector: value, source: expression.source };
  throw unsupported(`bidi() resolves no custom locator of type ${JSON.stringify(type)}${type === 'selector' || type === 'frame' ? ' in that shape' : ''}`);
}

/** A `selector` node for `selector`. */
function selectorNode(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: 'selector', value: selector };
}

/** Whether an expression has a `frame` part anywhere. Checks every `custom` node it passes. */
function hasFrame(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'custom': {
      const node = bidiNode(expression);
      return node.kind === 'frame' || (node.scope !== undefined && hasFrame(node.scope));
    }
    case 'query':
      return expression.scope !== undefined && hasFrame(expression.scope);
    case 'filter':
      return hasFrame(expression.source) || (expression.has !== undefined && hasFrame(expression.has)) || (expression.hasNot !== undefined && hasFrame(expression.hasNot));
    case 'index':
      return hasFrame(expression.source);
    case 'union':
      return hasFrame(expression.left) || hasFrame(expression.right);
  }
}

/**
 * Every selector the expression names, a `frame` part's own and those of the
 * parts inside it: a locate queries them all in one read of each document.
 */
function selectorsOf(expression: LocatorExpression, into: Set<string>, frameInto?: Set<string>): Set<string> {
  switch (expression.kind) {
    case 'custom': {
      const node = bidiNode(expression);
      if (node.kind === 'frame') {
        into.add(node.selector);
        frameInto?.add(node.selector);
        selectorsOf(node.source, into, frameInto);
        break;
      }
      // The scope resolves before the selector is asked for.
      if (node.scope !== undefined) selectorsOf(node.scope, into, frameInto);
      into.add(node.selector);
      break;
    }
    case 'query':
      if (expression.scope !== undefined) selectorsOf(expression.scope, into, frameInto);
      break;
    case 'filter':
      selectorsOf(expression.source, into, frameInto);
      if (expression.has !== undefined) selectorsOf(expression.has, into, frameInto);
      if (expression.hasNot !== undefined) selectorsOf(expression.hasNot, into, frameInto);
      break;
    case 'index':
      selectorsOf(expression.source, into, frameInto);
      break;
    case 'union':
      selectorsOf(expression.left, into, frameInto);
      selectorsOf(expression.right, into, frameInto);
      break;
  }
  return into;
}

/**
 * The frame selectors along an expression, outermost first, as the web
 * engine reads them: an `or()` whose sides go through different frames is
 * refused before anything is read, since no document holds both.
 */
function framesAlong(expression: LocatorExpression): readonly string[] {
  switch (expression.kind) {
    case 'union': {
      const left = framesAlong(expression.left);
      const right = framesAlong(expression.right);
      if (left.length !== right.length || left.some((selector, index) => selector !== right[index])) throw unsupported('locator.or requires both branches in the same document');
      return left;
    }
    case 'query':
      return expression.scope === undefined ? [] : framesAlong(expression.scope);
    case 'filter': {
      const sourceFrames = framesAlong(expression.source);
      const sameFrames = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((s, i) => s === b[i]);
      if (expression.has !== undefined && hasFrame(expression.has)) {
        const inner = framesAlong(expression.has);
        if (!sameFrames(sourceFrames, inner)) {
          throw new TestError('INVALID_LOCATOR', 'locator.filter({ has }) requires the inner locator to be in the same frame');
        }
      }
      if (expression.hasNot !== undefined && hasFrame(expression.hasNot)) {
        const inner = framesAlong(expression.hasNot);
        if (!sameFrames(sourceFrames, inner)) {
          throw new TestError('INVALID_LOCATOR', 'locator.filter({ hasNot }) requires the inner locator to be in the same frame');
        }
      }
      return sourceFrames;
    }
    case 'index':
      return framesAlong(expression.source);
    case 'custom': {
      const node = bidiNode(expression);
      return node.kind === 'selector' ? (node.scope === undefined ? [] : framesAlong(node.scope)) : [node.selector, ...framesAlong(node.source)];
    }
  }
}

/** A selector name no page selector can be: it stands for one `frame` part's matches. */
const FRAME_MARK = '\u0000frame:';

/** Unwraps outer `index` nodes (`first`, `last`, `nth`), which pick among matches in document order without changing candidates. */
function unwrapIndex(expression: LocatorExpression): LocatorExpression {
  let current = expression;
  while (current.kind === 'index') current = current.source;
  return current;
}

/**
 * Candidate filter for an expression that evaluates per-element in one
 * document with no subtree checks (`scope`, `filter`, `union`, or innermost
 * `text`). Returns `undefined` when the full document tree is needed.
 */
function directFilter(expression: LocatorExpression): AllCandidateFilter | undefined {
  const core = unwrapIndex(expression);
  if (core.kind === 'query' && core.scope === undefined) {
    switch (core.query.kind) {
      case 'role':
        // `visible: true` queries exclude 0x0 elements anyway, so the fast in-page role filter is exact for them.
        return core.query.value.kind === 'string' && core.query.visible === true
          ? { kind: 'role', role: core.query.value.value }
          : undefined;
      case 'label':
        return { kind: 'label' };
      case 'testId':
        return { kind: 'testId' };
      case 'placeholder':
        return { kind: 'placeholder' };
      default:
        return undefined;
    }
  }
  if (core.kind === 'custom') {
    const node = bidiNode(core);
    if (node.kind === 'selector' && node.scope === undefined) return { kind: 'keep' };
  }
  return undefined;
}

/**
 * Builds per-depth read steps when `expression` is a pure chain of `frame`
 * wrappers around one inner expression (optionally indexed). Each outer depth
 * queries and describes only its frame selector matches (`keep`); the target
 * frame depth applies `directFilter` when its inner expression qualifies.
 */
function frameChainSteps(expression: LocatorExpression): readonly WalkStep[] | undefined {
  const steps: WalkStep[] = [];
  let current = unwrapIndex(expression);
  while (current.kind === 'custom') {
    const node = bidiNode(current);
    if (node.kind !== 'frame') break;
    steps.push({ selectors: [node.selector], filter: { kind: 'keep' }, enterFrames: true, frameSelectors: [node.selector] });
    current = unwrapIndex(node.source);
  }
  if (steps.length === 0 || hasFrame(current)) return undefined;
  const innerFilter = directFilter(current);
  steps.push({
    selectors: [...selectorsOf(current, new Set())],
    ...(innerFilter === undefined ? {} : { filter: innerFilter }),
    enterFrames: false,
  });
  return steps;
}

/**
 * Resolves an expression in the tab. Simple per-element queries and frame
 * chains filter candidates in the page to avoid describing the whole DOM;
 * compound expressions read every element once and resolve over that tree.
 * A full screen snapshot is returned only when the whole document was read.
 */
export async function locateInTab(tab: Tab, context: ReadContext, expression: LocatorExpression, deadline: number): Promise<{ readonly nodes: readonly SemanticNode[]; readonly screen?: EngineSnapshot }> {
  const framed = hasFrame(expression);
  if (framed) framesAlong(expression);
  const steps = framed ? frameChainSteps(expression) : undefined;
  const filter = framed ? undefined : directFilter(expression);
  const filtered = filter !== undefined || steps !== undefined;
  const frameSelectors = framed && steps === undefined ? new Set<string>() : undefined;
  const selectors = steps === undefined ? [...selectorsOf(expression, new Set(), frameSelectors)] : [];
  const read = await capture(
    {
      tab,
      context,
      mode: 'all',
      enterFrames: framed,
      ...(frameSelectors === undefined ? {} : { frameSelectors: [...frameSelectors] }),
      selectors,
      ...(filter === undefined ? {} : { filter }),
      ...(steps === undefined ? {} : { steps }),
      deadline,
    },
    tab.context,
    [],
    MAX_LOCATE_NODES,
  );
  const order = new Map<string, number>();
  const byId = new Map<string, SemanticNode>();
  const index = (node: SemanticNode): void => {
    order.set(node.ref.id, order.size);
    byId.set(node.ref.id, node);
    for (const child of node.children ?? []) index(child);
  };
  index(read.tree);
  const offTree = (node: SemanticNode): boolean => read.ariaHidden.has(node.ref.id);
  const labels = (node: SemanticNode): readonly string[] | undefined => read.labels.get(node.ref.id);
  const answers = new Map<string, ReadonlySet<string>>();
  for (const [selector, ids] of read.selected) answers.set(selector, ids);
  const position = (node: SemanticNode): number => order.get(node.ref.id) ?? Number.MAX_SAFE_INTEGER;
  /**
   * A selector's matches among `candidates`, in document order. A selector
   * the test wrote answers within one document, `scope`, as a page query
   * does: never in a frame's document inside it. A frame mark carries the
   * matches already resolved in its frame.
   */
  const answerIn =
    (scope: string) =>
    (part: CustomLocatorExpression, candidates: readonly SemanticNode[]): readonly SemanticNode[] => {
      const node = bidiNode(part);
      // Every frame part was rewritten into a mark before the resolver runs.
      if (node.kind === 'frame') throw unsupported('a frame locator resolves only through the frames it names');
      const ids = answers.get(node.selector);
      if (ids === undefined) return [];
      const marked = node.selector.startsWith(FRAME_MARK);
      return candidates.filter((each) => ids.has(each.ref.id) && (marked || read.documentOf.get(each.ref.id) === scope)).toSorted((a, b) => position(a) - position(b));
    };
  let frames = 0;
  const pruned = new Map<string, readonly SemanticNode[]>();
  /** The nodes of one document only: its tree with every frame's document inside it cut away, as a query of that document sees it. */
  const documentRoots = (scope: string, roots: readonly SemanticNode[]): readonly SemanticNode[] => {
    const known = pruned.get(scope);
    if (known !== undefined) return known;
    const prune = (node: SemanticNode): SemanticNode => {
      const children = node.children?.filter((child) => read.documentOf.get(child.ref.id) === scope).map(prune);
      return children === undefined ? node : { ...node, children };
    };
    const made = roots.map(prune);
    pruned.set(scope, made);
    return made;
  };
  /** The document each mark's matches are in. */
  const markDocuments = new Map<string, string>();
  /** Replaces a part by a mark carrying its matches, which are in `document`. */
  const markOf = (matched: readonly SemanticNode[], document: string): LocatorExpression => {
    frames += 1;
    const mark = `${FRAME_MARK}${frames}`;
    answers.set(mark, new Set(matched.map((node) => node.ref.id)));
    markDocuments.set(mark, document);
    return selectorNode(mark);
  };
  /**
   * The document a rewritten part's matches are in, when a mark at its base
   * says: a locator built on a frame's matches (`getByRole` on it, a filter
   * of it) reads that frame's document. Undefined for a part of the document
   * it sits in, and for a union whose sides are in two documents.
   */
  const documentIn = (part: LocatorExpression): string | undefined => {
    switch (part.kind) {
      case 'custom':
        return typeof part.value === 'string' ? markDocuments.get(part.value) : undefined;
      case 'filter':
      case 'index':
        return documentIn(part.source);
      case 'union': {
        const left = documentIn(part.left);
        return left === documentIn(part.right) ? left : undefined;
      }
      default:
        return undefined;
    }
  };
  /** Whether a rewritten part joins matches of two documents: no one document can answer a query or filter built on it. */
  const spansDocuments = (part: LocatorExpression, scope: string): boolean => {
    switch (part.kind) {
      case 'union':
        return (documentIn(part.left) ?? scope) !== (documentIn(part.right) ?? scope) || spansDocuments(part.left, scope) || spansDocuments(part.right, scope);
      case 'filter':
      case 'index':
        return spansDocuments(part.source, scope);
      default:
        return false;
    }
  };
  /** Refuses a query or filter on a union of locators in different frames, which Playwright refuses too. */
  const oneDocument = (part: LocatorExpression, scope: string): void => {
    if (spansDocuments(part, scope)) throw unsupported('a locator chained from or() of locators in different frames cannot be resolved: build it in each frame');
  };
  /** Adjusts node states for ARIA `role` queries: 0x0 elements visible to ARIA (`<option>`, empty ARIA buttons) are not hidden. */
  const adjustForRole = (roots: readonly SemanticNode[]): readonly SemanticNode[] => {
    if (read.roleVisible.size === 0) return roots;
    const adjust = (node: SemanticNode): SemanticNode => {
      const unhide = read.roleVisible.has(node.ref.id);
      const children = node.children?.map(adjust);
      if (!unhide && children === undefined) return node;
      const states = node.states === undefined ? undefined : unhide ? { ...node.states, hidden: false } : node.states;
      return {
        ...node,
        ...(states === undefined ? {} : { states }),
        ...(children === undefined ? {} : { children }),
      };
    };
    return roots.map(adjust);
  };

  const needsRewrite = (part: LocatorExpression): boolean => {
    switch (part.kind) {
      case 'custom': {
        const node = bidiNode(part);
        return node.kind === 'frame' || node.scope !== undefined;
      }
      case 'query':
        return (
          (part.query.kind === 'role' && (read.roleVisible.size > 0 || read.mixedChecked.size > 0 || read.mixedPressed.size > 0)) ||
          (part.scope !== undefined && needsRewrite(part.scope))
        );
      case 'filter':
        return (
          part.hasText !== undefined ||
          part.hasNotText !== undefined ||
          needsRewrite(part.source) ||
          (part.has !== undefined && needsRewrite(part.has)) ||
          (part.hasNot !== undefined && needsRewrite(part.hasNot))
        );
      case 'index':
        return needsRewrite(part.source);
      case 'union':
        return needsRewrite(part.left) || needsRewrite(part.right);
    }
  };

  /** Strips `count` matching outer `frame` wrappers from an inner `has`/`hasNot` locator already validated to share the same frame chain. */
  const stripOuterFrames = (expr: LocatorExpression, count: number): LocatorExpression => {
    if (count === 0) return expr;
    switch (expr.kind) {
      case 'custom': {
        const node = bidiNode(expr);
        if (node.kind === 'frame') return stripOuterFrames(node.source, count - 1);
        return node.scope === undefined ? expr : { ...expr, scope: stripOuterFrames(node.scope, count) };
      }
      case 'query':
        return expr.scope === undefined ? expr : { ...expr, scope: stripOuterFrames(expr.scope, count) };
      case 'filter':
        return {
          ...expr,
          source: stripOuterFrames(expr.source, count),
          ...(expr.has === undefined ? {} : { has: stripOuterFrames(expr.has, count) }),
          ...(expr.hasNot === undefined ? {} : { hasNot: stripOuterFrames(expr.hasNot, count) }),
        };
      case 'index':
        return { ...expr, source: stripOuterFrames(expr.source, count) };
      case 'union':
        return { ...expr, left: stripOuterFrames(expr.left, count), right: stripOuterFrames(expr.right, count) };
    }
  };

  const scopeRoots = new Map<string, readonly SemanticNode[]>([[tab.context, [read.tree]]]);
  /** Rewrites `frame`, scoped `selector` (`within`), `role` parity, and whole-text `filter` parts into marked selectors. */
  const rewrite = async (part: LocatorExpression, scope: string): Promise<LocatorExpression> => {
    switch (part.kind) {
      case 'custom': {
        const node = bidiNode(part);
        if (node.kind === 'selector') {
          if (node.scope === undefined) return part;
          // Scoped (`within`): evaluate the selector inside the page from each scope match (supporting XPath `..`, `>>`, and `nth=`).
          const within = await rewrite(node.scope, scope);
          oneDocument(within, scope);
          const document = documentIn(within) ?? scope;
          const scopeMatches = resolveExpression(within, documentRoots(document, scopeRoots.get(document) ?? []), { textQuery: 'text', offTree, labels, custom: answerIn(document) });
          const scopePageIds = scopeMatches.map((m) => (m.ref.id === ROOT_ID ? (tab.rootPageId ?? m.ref.id) : m.ref.id));
          const scopedRes = await pageCall(tab.connection, document, 'queryScoped', scopePageIds, node.selector);
          if (scopedRes.invalid !== undefined) {
            throw new TestError('INVALID_LOCATOR', `the selector ${JSON.stringify(node.selector)} is not one the page can read: ${scopedRes.invalid}`);
          }
          const matchedNodes = scopedRes.ids
            .map((id) => byId.get(document === tab.context && id === tab.rootPageId ? ROOT_ID : id))
            .filter((n): n is SemanticNode => n !== undefined);
          return markOf(matchedNodes, document);
        }
        const iframes = [...(answers.get(node.selector) ?? [])].filter((id) => read.documentOf.get(id) === scope && byId.get(id)?.role !== 'document');
        if (iframes.length === 0) throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${JSON.stringify(node.selector)}`, { retryable: true });
        if (iframes.length > 1) throw new EngineError('FRAME_AMBIGUOUS', `${iframes.length} frames match ${JSON.stringify(node.selector)}`, { retryable: false });
        const iframe = byId.get(iframes[0]!);
        const inner = read.frameContexts.get(iframes[0]!);
        const documents = (iframe?.children ?? []).filter((child) => read.documentOf.get(child.ref.id) === inner && inner !== undefined);
        if (inner === undefined || documents.length === 0) throw new EngineError('FRAME_NOT_FOUND', `the frame ${JSON.stringify(node.selector)} has no document to read yet`, { retryable: true });
        scopeRoots.set(inner, documents);
        const source = await rewrite(node.source, inner);
        const within = documentIn(source) ?? inner;
        return markOf(resolveExpression(source, documents, { textQuery: 'text', offTree, labels, custom: answerIn(within) }), within);
      }
      case 'query': {
        const within = part.scope === undefined ? undefined : await rewrite(part.scope, scope);
        if (within !== undefined) oneDocument(within, scope);
        const document = (within === undefined ? undefined : documentIn(within)) ?? scope;
        const query = within === undefined ? part : { ...part, scope: within };
        const roots = documentRoots(document, scopeRoots.get(document) ?? []);
        // Only exempt 0x0 ARIA-visible elements when the caller did not explicitly ask for layout `visible: true` or `visible: false`.
        const effectiveRoots = part.query.kind === 'role' && part.query.visible === undefined ? adjustForRole(roots) : roots;
        let matched = resolveExpression(query, effectiveRoots, { textQuery: 'text', offTree, labels, custom: answerIn(document) });
        if (part.query.kind === 'role') {
          if (part.query.states?.checked !== undefined && read.mixedChecked.size > 0) {
            matched = matched.filter((n) => !read.mixedChecked.has(n.ref.id));
          }
          if (part.query.states?.pressed !== undefined && read.mixedPressed.size > 0) {
            matched = matched.filter((n) => !read.mixedPressed.has(n.ref.id));
          }
        }
        // Return original nodes so `states.hidden` reflects layout visibility for subsequent `expect().toBeVisible()` checks.
        return markOf(matched.map((n) => byId.get(n.ref.id) ?? n), document);
      }
      case 'filter': {
        const source = await rewrite(part.source, scope);
        if (part.has !== undefined || part.hasNot !== undefined) oneDocument(source, scope);
        const inside = documentIn(source) ?? scope;
        const sourceFrameDepth = framesAlong(part.source).length;
        const innerHas = part.has === undefined ? undefined : hasFrame(part.has) ? stripOuterFrames(part.has, sourceFrameDepth) : part.has;
        const innerHasNot = part.hasNot === undefined ? undefined : hasFrame(part.hasNot) ? stripOuterFrames(part.hasNot, sourceFrameDepth) : part.hasNot;
        const has = innerHas === undefined ? undefined : await rewrite(innerHas, inside);
        const hasNot = innerHasNot === undefined ? undefined : await rewrite(innerHasNot, inside);
        if (part.hasText === undefined && part.hasNotText === undefined) {
          return {
            ...part,
            source,
            ...(has === undefined ? {} : { has }),
            ...(hasNot === undefined ? {} : { hasNot }),
          };
        }
        // Match `hasText` / `hasNotText` against each candidate's shadow-aware DOM text.
        const baseFilter: LocatorExpression =
          has === undefined && hasNot === undefined
            ? source
            : { kind: 'filter', source, ...(has === undefined ? {} : { has }), ...(hasNot === undefined ? {} : { hasNot }) };
        const candidates = resolveExpression(baseFilter, documentRoots(inside, scopeRoots.get(inside) ?? []), {
          textQuery: 'text',
          offTree,
          labels,
          custom: answerIn(inside),
        });
        const pageIds = candidates.map((n) => (n.ref.id === ROOT_ID ? (tab.rootPageId ?? n.ref.id) : n.ref.id));
        const rawTexts = pageIds.length === 0 ? {} : await pageCall(tab.connection, inside, 'readWholeTexts', pageIds);
        const kept = candidates.filter((node, idx) => {
          const text = rawTexts[pageIds[idx]!] ?? '';
          if (part.hasText !== undefined && !matchesText(text, part.hasText)) return false;
          if (part.hasNotText !== undefined && matchesText(text, part.hasNotText)) return false;
          return true;
        });
        return markOf(kept, inside);
      }
      case 'index':
        return { ...part, source: await rewrite(part.source, scope) };
      case 'union':
        return { ...part, left: await rewrite(part.left, scope), right: await rewrite(part.right, scope) };
    }
  };
  let resolved: LocatorExpression;
  try {
    resolved = framed || needsRewrite(expression) ? await rewrite(expression, tab.context) : expression;
  } catch (cause) {
    if (steps !== undefined && cause instanceof EngineError && (cause.code === 'FRAME_NOT_FOUND' || cause.code === 'FRAME_AMBIGUOUS')) {
      const unvalidated = [...new Set(steps.slice(1).flatMap((step) => step.selectors))];
      if (unvalidated.length > 0) {
        const check = await pageRead(
          tab.connection,
          tab.context,
          {
            testIdAttribute: context.testIdAttribute,
            secureFieldSelector: SECURE_FIELD_SELECTOR,
            mode: { kind: 'all', maxNodes: 1, idSeed: context.reserveIds(1), filter: { kind: 'role', role: '' } },
          },
          unvalidated,
          context.base64Transfer,
        );
        const invalid = Object.entries(check.invalid)[0];
        if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `the selector ${JSON.stringify(invalid[0])} is not one the page can read: ${invalid[1]}`);
      }
    }
    throw cause;
  }
  const nodes = resolveExpression(resolved, [read.tree], { textQuery: 'text', offTree, labels, custom: answerIn(documentIn(resolved) ?? tab.context) });
  // A read cut at its node cap (or a frame that closed under it) can leave the one match out: no match is not proof of absence, so the locator reads again until its deadline.
  if (read.truncated && nodes.length === 0) throw stale(`the page was read only in part (more than ${MAX_LOCATE_NODES} elements, or a frame that changed under the read), so no match does not show the element is absent`);
  if (filtered) return { nodes };
  const screen: EngineSnapshot = { location: read.answer.href, root: read.tree, viewport: read.answer.viewport, ...(read.truncated ? { truncated: true } : {}) };
  return { nodes, screen };
}
