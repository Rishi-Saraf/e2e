/**
 * Reading a window and finding nodes in it: one in-page read of the window's
 * document by the reader the web engines use (`@e2e-dev/dom`), built into the
 * contract's tree by the same projection. `observe` reads the observation
 * projection; `locate` reads candidates with the single-node projection,
 * queries the expression's selectors in the same pass, and resolves the
 * expression over that tree with core's resolver.
 */

import {
  EngineError,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  TestError,
  type CustomLocatorExpression,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import { assembleTree, SECURE_FIELD_SELECTOR, type AllCandidateFilter } from '@e2e-dev/dom';
import type { DevTools, PageNodes, PageRead, PageReadOptions } from './devtools.ts';
import { stale } from './errors.ts';
import type { PageTarget } from './page.ts';
import { nodeId, ROOT_ID, type AppWindow } from './windows.ts';

/** The most nodes one observation lists, as the web engines cap it. */
const MAX_OBSERVED_NODES = 3_000;
/** The most elements one locate reads. */
const MAX_LOCATE_NODES = 50_000;

/** One window's read: its document as the reader answered it, built into the tree. */
export interface WindowRead {
  readonly window: AppWindow;
  /** Which of the page's documents was read. */
  readonly generation: number;
  readonly root: SemanticNode;
  readonly truncated: boolean;
  readonly url: string;
  readonly viewport: { readonly width: number; readonly height: number };
}

/** A locator's read of a window: every element, and what the expression's selectors matched among them. */
interface LocateRead extends WindowRead {
  /** The node ids each selector matched, by selector; the tree gives their order. */
  readonly selected: ReadonlyMap<string, ReadonlySet<string>>;
  /** The ids of the nodes under `aria-hidden`. */
  readonly ariaHidden: ReadonlySet<string>;
  /** Labels the reader found for each labelled node, for label queries to match. */
  readonly labels: ReadonlyMap<string, readonly string[]>;
  /** The observation of the same document, read in the same call, when the read asked for one. */
  readonly screen?: WindowRead;
}

/** What a read needs beside the window itself. */
export interface ReadContext {
  readonly testIdAttribute: string;
}

/** The `custom` locator node of a CSS selector, what `screen.locator()` makes. */
const SELECTOR_TYPE = 'selector';

/** A CSS selector as a locator expression node. */
export function selectorExpression(selector: string): CustomLocatorExpression {
  return { kind: 'custom', type: SELECTOR_TYPE, value: selector };
}

/** Every CSS selector an expression holds, at any depth, once each: what one read queries in the page. */
function expressionSelectors(expression: LocatorExpression, found = new Set<string>()): readonly string[] {
  switch (expression.kind) {
    case 'query':
      if (expression.scope !== undefined) expressionSelectors(expression.scope, found);
      break;
    case 'filter':
      for (const inner of [expression.source, expression.has, expression.hasNot]) if (inner !== undefined) expressionSelectors(inner, found);
      break;
    case 'index':
      expressionSelectors(expression.source, found);
      break;
    case 'union':
      expressionSelectors(expression.left, found);
      expressionSelectors(expression.right, found);
      break;
    case 'custom':
      if (expression.type === SELECTOR_TYPE && typeof expression.value === 'string') found.add(expression.value);
      for (const inner of [expression.source, expression.scope]) if (inner !== undefined) expressionSelectors(inner, found);
      break;
  }
  return [...found];
}

/** `tree` is the observation for a model; `all` is every element as a locator reads it. */
export type ReadMode = 'tree' | 'all';

/** Reads the window's document once. */
export async function readWindow(devtools: DevTools, window: AppWindow, mode: ReadMode, context: ReadContext): Promise<WindowRead> {
  if (mode === 'all') return await readAll(devtools, window, context, undefined, false);
  const { page } = window;
  const { generation } = page;
  const answer = await inDocument(window, generation, () => devtools.read(page, { ...readOptions(context), mode: treeMode(page) }, []));
  return built(window, generation, answer, answer, true);
}

/** Only simple queries and their indices can discard unrelated elements before resolution. */
function filterFor(expression: LocatorExpression | undefined): AllCandidateFilter | undefined {
  if (expression === undefined) return undefined;
  if (expression.kind === 'index') return filterFor(expression.source);
  if (expression.kind === 'custom' && expression.type === SELECTOR_TYPE && expression.source === undefined && expression.scope === undefined) return { kind: 'keep' };
  if (expression.kind !== 'query' || expression.scope !== undefined) return undefined;
  const { query } = expression;
  switch (query.kind) {
    case 'text':
    case 'testId':
      if (query.value.kind === 'string' && query.value.exact) return { kind: query.kind, exact: query.value.value };
      return query.kind === 'testId' ? { kind: 'testId' } : undefined;
    case 'label':
    case 'placeholder':
      return { kind: query.kind };
    case 'role':
      if (query.value.kind !== 'string' || query.value.value === '') return undefined;
      return query.name?.kind === 'string' && query.name.exact
        ? { kind: 'role', role: query.value.value, exact: query.name.value }
        : { kind: 'role', role: query.value.value };
    default:
      return undefined;
  }
}

/**
 * Reads the window's document, and queries the expression's selectors in
 * the same pass. `withScreen` reads the observation too, in the same call:
 * a trace shows the screen a locator resolved on as a model would be shown
 * it, not every element with the attributes an observation leaves out.
 */
async function readAll(devtools: DevTools, window: AppWindow, context: ReadContext, expression: LocatorExpression | undefined, withScreen: boolean): Promise<LocateRead> {
  const filter = filterFor(expression);
  const { page } = window;
  const { generation } = page;
  const answer = await inDocument(window, generation, () =>
    devtools.read(
      page,
      {
        ...readOptions(context),
        mode: { kind: 'all', maxNodes: MAX_LOCATE_NODES, idSeed: page.reserveIds(MAX_LOCATE_NODES), ...(filter === undefined ? {} : { filter, countSkipped: true }) },
        ...(withScreen ? { screen: treeMode(page) } : {}),
      },
      expression === undefined ? [] : expressionSelectors(expression),
    ),
  );
  const invalid = Object.entries(answer.invalid)[0];
  if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a CSS selector: ${invalid[1]}`);
  const read = built(window, generation, answer, answer, false);
  const idOf = (id: string): string => nodeId(window, generation, id);
  const labels = new Map<string, readonly string[]>();
  for (const [index, id] of answer.ids.entries()) {
    const found = answer.nodes[index]?.labels;
    if (found !== null && found !== undefined) labels.set(idOf(id), found);
  }

  return {
    ...read,
    selected: new Map(Object.entries(answer.selected).map(([selector, ids]) => [selector, new Set(ids.map(idOf))])),
    ariaHidden: new Set(answer.ids.filter((_, index) => answer.nodes[index]?.ariaHidden === true).map(idOf)),
    labels,
    ...(answer.screen === undefined ? {} : { screen: built(window, generation, answer, answer.screen, true) }),
  };
}

function readOptions(context: ReadContext): Pick<PageReadOptions, 'testIdAttribute' | 'secureFieldSelector'> {
  return { testIdAttribute: context.testIdAttribute, secureFieldSelector: SECURE_FIELD_SELECTOR };
}

function treeMode(page: PageTarget): NonNullable<PageReadOptions['screen']> {
  return { kind: 'tree', maxNodes: MAX_OBSERVED_NODES, idSeed: page.reserveIds(MAX_OBSERVED_NODES), nameLimit: OBSERVED_NAME_LIMIT, textLimit: OBSERVED_TEXT_LIMIT };
}

/**
 * One projection of a read, built into the tree. An observation's root is
 * the window, under the id every window's root has and by the window's title;
 * a locator's is the document's element, a node like any other.
 */
function built(window: AppWindow, generation: number, answer: PageRead, part: PageNodes, observation: boolean): WindowRead {
  const { nodes, ids } = part;
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) throw stale('the window has no document yet');
  const tree = assembleTree(
    nodes,
    ids.map((id, index) => (observation && index === 0 ? ROOT_ID : nodeId(window, generation, id))),
    [],
    new Map(),
  );
  return {
    window,
    generation,
    root: observation && answer.title !== '' ? { ...tree, name: answer.title.slice(0, OBSERVED_NAME_LIMIT) } : tree,
    truncated: part.truncated,
    url: window.page.url(),
    viewport: answer.viewport,
  };
}

/**
 * Runs a read that belongs to one document of the window, the one of
 * `generation`. A navigation under it makes the read stale whether it then
 * answers, with parts of two documents, or fails, in whatever way the
 * document going away made it fail: the caller reads again.
 */
export async function inDocument<T>(window: AppWindow, generation: number, read: () => Promise<T>): Promise<T> {
  const moved = (): boolean => window.page.generation !== generation;
  let result: T;
  try {
    result = await read();
  } catch (cause) {
    if (moved()) throw stale('the window loaded another document while it was read', cause);
    throw cause;
  }
  if (moved()) throw stale('the window loaded another document while it was read');
  return result;
}

/** A read as the snapshot the harness receives, with the place of its window among the `open` ones when two or more are. */
export function snapshotOf(read: WindowRead, open: readonly AppWindow[]): EngineSnapshot {
  const active = open.indexOf(read.window);
  return {
    location: read.url,
    root: read.root,
    viewport: read.viewport,
    ...(read.truncated ? { truncated: true } : {}),
    ...(open.length >= 2 && active >= 0 ? { screens: { count: open.length, active } } : {}),
  };
}

/**
 * Resolves a locator expression in a window: candidates read once, every
 * CSS selector of the expression (a `custom` node of type `selector`) queried in the same pass, and core's resolver
 * answering over that tree. `screen` is the observation it resolved on, for
 * the trace, when `withScreen` asked for it.
 */
export async function locateIn(
  devtools: DevTools,
  window: AppWindow,
  expression: LocatorExpression,
  context: ReadContext,
  withScreen = false,
): Promise<{ readonly nodes: readonly SemanticNode[]; readonly screen: WindowRead | undefined }> {
  const read = await readAll(devtools, window, context, expression, withScreen);
  const nodes = resolveExpression(expression, [read.root], {
    // The tree carries every element's text, so a text query reads it alone, as web() does.
    textQuery: 'text',
    offTree: (node) => read.ariaHidden.has(node.ref.id),
    labels: (node) => read.labels.get(node.ref.id),
    // In the tree's order, which a role query answers in too, so `nth()` picks the same element in both.
    custom: (node, candidates) => {
      if (node.type !== SELECTOR_TYPE || typeof node.value !== 'string') {
        throw new EngineError('UNSUPPORTED_CAPABILITY', `an electron() target resolves no custom locator of type ${JSON.stringify(node.type)}`, { retryable: false });
      }
      const matched = read.selected.get(node.value);
      return matched === undefined ? [] : candidates.filter((candidate) => matched.has(candidate.ref.id));
    },
  });
  // A read cut at its node cap can leave a match out, so neither no match nor the last of several is what the window holds: the locator reads again until its deadline.
  if (read.truncated) throw stale(`the window was read only in part (more than ${MAX_LOCATE_NODES} elements), so its matches may not be all of them`);
  return { nodes, screen: read.screen };
}
