/**
 * Semantic observation and locator resolution over CDP using `@e2e-dev/dom`
 * and `@e2e-dev/core/engine`'s `resolveExpression`. Supports nested on-site
 * iframes (both same-process and OOPIF), open and closed shadow roots, CSS and
 * XPath selectors, and frameLocator chains.
 */

import {
  EngineError,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  resolveExpression,
  sameSite,
  TestError,
  type CustomLocatorExpression,
  type EngineCall,
  type EngineObserveOptions,
  type EngineSnapshot,
  type LocatorExpression,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import {
  assembleTree,
  decodeJsonTransfer,
  encodeJsonTransfer,
  readSemanticsFunction,
  REGISTRY_KEY,
  SECURE_FIELD_SELECTOR,
  type AllCandidateFilter,
  type FrameChild,
  type JsonTransfer,
  type RawObservedNode,
  type SemanticMode,
} from '@e2e-dev/dom';
import { ROOT_NODE_ID } from '../observation.ts';
import { captureObservationPixels } from './capture.ts';
import { stale, unsupported } from './errors.ts';
import { queryAll } from './in-page/node-ops.ts';
import { formatExceptionDetails, type CdpPage } from './page-target.ts';

const MAX_OBSERVED_NODES = 3_000;
const MAX_LOCATE_NODES = 50_000;
const MAX_FRAME_DEPTH = 4;
const SETTLE_TIMEOUT_MS = 5_000;

/** Reference target stored per tab for `perform` and `measureViewportIntersection`. */
export interface CdpNodeTarget {
  readonly frameId: string;
  readonly registryId: string;
  readonly generation: number;
}

/** Per-tab node ref store mapping emitted `ref.id` to its frame and in-page registry id. */
export class CdpRefStore {
  private readonly refs = new Map<string, CdpNodeTarget>();

  set(id: string, target: CdpNodeTarget): void {
    this.refs.set(id, target);
  }

  get(id: string): CdpNodeTarget | undefined {
    return this.refs.get(id);
  }

  clear(): void {
    this.refs.clear();
  }
}

/** Context settings shared by observation and locate reads. */
export interface CdpReadContext {
  readonly testIdAttribute: string;
  readonly site: string | undefined;
}

interface FrameReadResult {
  readonly nodes: RawObservedNode[];
  readonly ids: string[];
  readonly truncated: boolean;
  readonly href: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly selected: Record<string, string[]>;
  readonly invalid: Record<string, string>;
}

/** In-page read function serialized into a document's main world. */
const PAGE_READ_FUNCTION = `(options, selectors) => {
  const readSemantics = ${readSemanticsFunction.toString()};
  const encodeJsonTransfer = ${encodeJsonTransfer.toString()};
  const queryAll = ${queryAll.toString()};
  const REF_KEY = Symbol.for('e2e.observation.ref');
  const matched = Object.create(null);
  const invalid = Object.create(null);
  const keep = new Set();
  for (const selector of selectors) {
    try {
      matched[selector] = queryAll(selector);
      for (const el of matched[selector]) keep.add(el);
    } catch (error) {
      invalid[selector] = error instanceof Error ? error.message : String(error);
    }
  }
  const registry = ${JSON.stringify(REGISTRY_KEY)};
  const read = readSemantics(document.documentElement, { ...options, registry, keep });
  const listed = new Set(read.ids);
  const selected = Object.create(null);
  for (const selector in matched) {
    selected[selector] = matched[selector].map((el) => el[REF_KEY]).filter((id) => listed.has(id));
  }
  const data = {
    nodes: read.nodes,
    ids: read.ids,
    truncated: read.truncated,
    href: location.href,
    title: document.title,
    viewport: { width: innerWidth, height: innerHeight },
    selected,
    invalid,
  };
  return encodeJsonTransfer(data, true);
}`;

/** Reads one frame's document via `Runtime.evaluate` in its main world. */
async function readFrameDocument(
  page: CdpPage,
  frameId: string,
  mode: Extract<SemanticMode, { kind: 'tree' | 'all' }>,
  testIdAttribute: string,
  selectors: readonly string[],
): Promise<FrameReadResult> {
  const session = page.sessionForFrame(frameId);
  const contextId = page.defaultWorld(frameId);
  // Avoid accidentally evaluating in the main frame when a same-process child frame's context has not arrived yet.
  if (frameId !== page.mainFrame() && session === page.session && contextId === undefined) {
    throw stale(`frame ${frameId} execution context is not ready yet`);
  }
  const options = {
    testIdAttribute,
    secureFieldSelector: SECURE_FIELD_SELECTOR,
    mode,
  };
  const expression = `(${PAGE_READ_FUNCTION})(${JSON.stringify(options)}, ${JSON.stringify(selectors)})`;
  const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
    expression,
    ...(contextId === undefined ? {} : { contextId }),
    returnByValue: true,
  });
  if (exceptionDetails !== undefined) {
    throw new Error(formatExceptionDetails(exceptionDetails));
  }
  return decodeJsonTransfer(result.value as JsonTransfer<FrameReadResult>);
}

/** Captures an atomic semantic observation (and optional masked pixels) of `page`. */
export async function observePage(
  page: CdpPage,
  refs: CdpRefStore,
  context: CdpReadContext,
  operation: EngineCall,
  options: EngineObserveOptions | undefined,
): Promise<EngineSnapshot> {
  const deadline = Date.now() + operation.timeoutMs;
  const settleSignal = AbortSignal.any([operation.signal, AbortSignal.timeout(Math.min(SETTLE_TIMEOUT_MS, Math.max(1, operation.timeoutMs)))]);
  await page.waitForDomContentLoaded(settleSignal).catch(() => undefined);
  await page.refreshFrames();
  const generation = page.generation;
  const mainFrameId = page.mainFrame();
  const viewport = await page.viewport();
  const fullPage = options?.fullPage === true;

  const staged = new Map<string, CdpNodeTarget>();
  const pixelPromise =
    options?.pixels === true
      ? captureObservationPixels(page, fullPage).catch(() => undefined)
      : Promise.resolve(undefined);

  try {
    const [captured, pixels] = await Promise.all([
      captureFrameTree(page, mainFrameId, [], MAX_OBSERVED_NODES, deadline, generation, context, staged, undefined),
      pixelPromise,
    ]);
    if (page.generation !== generation) {
      throw stale('the page navigated while it was observed');
    }
    refs.clear();
    for (const [id, target] of staged) refs.set(id, target);
    return {
      location: captured.location,
      root: captured.tree,
      viewport,
      ...(captured.truncated ? { truncated: true } : {}),
      ...(pixels === undefined
        ? {}
        : pixels.maskingProven
          ? { pixels: pixels.pixels, maskedRegionCount: pixels.maskedRegionCount }
          : { maskedRegionCount: pixels.maskedRegionCount }),
    };
  } catch (cause) {
    if (options?.pixelFallback !== true || !(cause instanceof EngineError) || cause.code !== 'OPERATION_TIMEOUT') {
      throw cause;
    }
    await pixelPromise;
    const pixels = await captureObservationPixels(page, fullPage);
    if (!pixels.maskingProven) throw cause;
    return {
      location: page.url(),
      root: { ref: { id: ROOT_NODE_ID, revision: '' } },
      viewport: await page.viewport(),
      truncated: true,
      treeUnavailable: true,
      pixels: pixels.pixels,
      maskedRegionCount: pixels.maskedRegionCount,
    };
  }
}

interface CapturedFrameTree {
  readonly tree: SemanticNode;
  readonly nodeCount: number;
  readonly truncated: boolean;
  readonly location: string;
}

async function captureFrameTree(
  page: CdpPage,
  frameId: string,
  framePath: readonly string[],
  budget: number,
  deadline: number,
  generation: number,
  context: CdpReadContext,
  staged: Map<string, CdpNodeTarget>,
  mainDocument: string | undefined,
): Promise<CapturedFrameTree> {
  const mode: Extract<SemanticMode, { kind: 'tree' }> = {
    kind: 'tree',
    maxNodes: budget,
    idSeed: page.reserveIds(budget),
    nameLimit: OBSERVED_NAME_LIMIT,
    textLimit: OBSERVED_TEXT_LIMIT,
  };
  const read = await readFrameDocument(page, frameId, mode, context.testIdAttribute, []);
  const { nodes, ids, truncated: walkTruncated, href } = read;
  if (!Array.isArray(ids) || ids.length !== nodes.length || nodes.length === 0) {
    throw stale('observation produced no nodes');
  }
  const location = framePath.length === 0 ? observedLocation(href, page.url(), context.site) : href;
  const mainDoc = mainDocument ?? documentOf(location);
  if (framePath.length > 0 && !admitsFrame(href, context.site, mainDoc)) {
    throw new OffSiteFrame();
  }

  const emittedIds = [...ids];
  if (framePath.length === 0 && emittedIds.length > 0) emittedIds[0] = ROOT_NODE_ID;
  for (let i = 0; i < emittedIds.length; i += 1) {
    staged.set(emittedIds[i]!, { frameId, registryId: ids[i]!, generation });
  }

  let nodeCount = nodes.length;
  let truncated = walkTruncated === true;
  const frameChildren = new Map<number, FrameChild>();

  for (let index = 0; index < nodes.length; index += 1) {
    const raw = nodes[index]!;
    if (raw.frameSelector === undefined || raw.frameInset === undefined) continue;
    const childFrameId = await resolveChildFrameId(page, frameId, ids[index]!);
    if (childFrameId === undefined) continue;
    const childUrl = page.frameInfo(childFrameId)?.url ?? '';
    if (!isOnSiteFrame(childUrl, context.site)) continue;
    if (framePath.length >= MAX_FRAME_DEPTH || budget - nodeCount <= 0 || Date.now() >= deadline) {
      truncated = true;
      continue;
    }
    try {
      const child = await captureFrameTree(
        page,
        childFrameId,
        [...framePath, raw.frameSelector],
        budget - nodeCount,
        deadline,
        generation,
        context,
        staged,
        mainDoc,
      );
      frameChildren.set(index, { tree: child.tree, inset: raw.frameInset });
      nodeCount += child.nodeCount;
      truncated ||= child.truncated;
    } catch (cause) {
      if (cause instanceof OffSiteFrame) continue;
      truncated = true;
    }
  }

  return {
    tree: assembleTree(nodes, emittedIds, framePath, frameChildren),
    nodeCount,
    truncated,
    location,
  };
}

class OffSiteFrame extends Error {}

async function resolveChildFrameId(page: CdpPage, parentFrameId: string, iframeRegistryId: string): Promise<string | undefined> {
  try {
    const backendNodeId = await page.backendNodeOf(parentFrameId, iframeRegistryId);
    const childId = await page.contentFrameId(parentFrameId, backendNodeId);
    if (childId !== undefined) return childId;
  } catch {
    return undefined;
  }
  return undefined;
}

// --- Locate ---

/** Resolves a `LocatorExpression` on `page`, including nested `frameLocator` chains and CSS/XPath selectors. */
export async function locateInPage(
  page: CdpPage,
  refs: CdpRefStore,
  expression: LocatorExpression,
  context: CdpReadContext,
): Promise<readonly SemanticNode[]> {
  await page.refreshFrames();
  const generation = page.generation;
  const frameChain = extractFrameChain(expression);
  const innerExpr = stripFrameChain(expression);

  // Walk the frame chain from the main document down to the target iframe.
  let currentFrameId = page.mainFrame();
  let frameHidden = false;
  let offsetX = 0;
  let offsetY = 0;

  for (const selector of frameChain) {
    const stepRead = await readFrameDocument(
      page,
      currentFrameId,
      { kind: 'all', maxNodes: MAX_LOCATE_NODES, idSeed: page.reserveIds(MAX_LOCATE_NODES), filter: { kind: 'keep' } },
      context.testIdAttribute,
      [selector],
    );
    const invalid = Object.entries(stepRead.invalid)[0];
    if (invalid !== undefined) throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a valid selector: ${invalid[1]}`);
    const matches = stepRead.selected[selector] ?? [];
    if (matches.length === 0) {
      throw new EngineError('FRAME_NOT_FOUND', `no frame matches ${selector}`, { retryable: true });
    }
    if (matches.length > 1) {
      throw new EngineError('FRAME_AMBIGUOUS', `${matches.length} frames match ${selector}`, { retryable: false });
    }
    const iframeRegId = matches[0]!;
    const idx = stepRead.ids.indexOf(iframeRegId);
    const raw = idx >= 0 ? stepRead.nodes[idx] : undefined;
    if (raw?.states.hidden === true) frameHidden = true;
    const childId = await resolveChildFrameId(page, currentFrameId, iframeRegId);
    if (childId === undefined) {
      throw new EngineError('FRAME_NOT_FOUND', `no frame document matches ${selector}`, { retryable: true });
    }
    if (raw?.rect !== undefined && raw.rect !== null) {
      offsetX += raw.rect.x + (raw.frameInset?.x ?? 0);
      offsetY += raw.rect.y + (raw.frameInset?.y ?? 0);
    }
    currentFrameId = childId;
  }

  const selectors = collectExpressionSelectors(innerExpr);
  const filter = simpleCandidateFilter(innerExpr);
  const read = await readFrameDocument(
    page,
    currentFrameId,
    {
      kind: 'all',
      maxNodes: MAX_LOCATE_NODES,
      idSeed: page.reserveIds(MAX_LOCATE_NODES),
      ...(filter === undefined ? {} : { filter, countSkipped: true }),
    },
    context.testIdAttribute,
    selectors,
  );

  if (page.generation !== generation) {
    throw stale('the page navigated while locating elements');
  }
  const invalid = Object.entries(read.invalid)[0];
  if (invalid !== undefined) {
    throw new TestError('INVALID_LOCATOR', `${JSON.stringify(invalid[0])} is not a valid selector: ${invalid[1]}`);
  }
  if (!Array.isArray(read.ids) || read.ids.length !== read.nodes.length || read.nodes.length === 0) {
    throw stale('the document has no nodes yet');
  }

  const adjustedNodes = frameHidden
    ? read.nodes.map((raw) => ({ ...raw, states: { ...raw.states, hidden: true } }))
    : read.nodes;
  const tree = assembleTree(adjustedNodes, read.ids, frameChain, new Map());
  const shiftedTree = offsetX !== 0 || offsetY !== 0 ? shiftTreeRects(tree, offsetX, offsetY) : tree;

  const selected = new Map<string, ReadonlySet<string>>(
    Object.entries(read.selected).map(([sel, ids]) => [sel, new Set(ids)]),
  );
  const ariaHidden = new Set(read.ids.filter((_, index) => read.nodes[index]?.ariaHidden === true));
  const labels = new Map<string, readonly string[]>();
  for (let i = 0; i < read.ids.length; i += 1) {
    const found = read.nodes[i]?.labels;
    if (found !== null && found !== undefined) labels.set(read.ids[i]!, found);
  }

  const matched = resolveExpression(innerExpr, [shiftedTree], {
    textQuery: 'text',
    offTree: (node) => ariaHidden.has(node.ref.id),
    labels: (node) => labels.get(node.ref.id),
    custom: (node: CustomLocatorExpression, candidates: readonly SemanticNode[]) => {
      if (node.type === 'selector' && typeof node.value === 'string') {
        const hit = selected.get(node.value);
        return hit === undefined ? [] : candidates.filter((candidate) => hit.has(candidate.ref.id));
      }
      throw unsupported(`the web engine has no locator node of type ${JSON.stringify(node.type)}`);
    },
  });

  if (read.truncated) {
    throw stale(`the document exceeded ${MAX_LOCATE_NODES} elements during locate`);
  }

  for (const node of matched) {
    refs.set(node.ref.id, { frameId: currentFrameId, registryId: node.ref.id, generation });
  }
  return matched;
}

function shiftTreeRects(node: SemanticNode, dx: number, dy: number): SemanticNode {
  const rect = node.rect === undefined ? undefined : { ...node.rect, x: node.rect.x + dx, y: node.rect.y + dy };
  const origin = node.origin === undefined ? undefined : { x: node.origin.x + dx, y: node.origin.y + dy };
  const children = node.children?.map((child) => shiftTreeRects(child, dx, dy));
  return {
    ...node,
    ...(rect === undefined ? {} : { rect }),
    ...(origin === undefined ? {} : { origin }),
    ...(children === undefined ? {} : { children }),
  };
}

function extractFrameChain(expression: LocatorExpression): string[] {
  switch (expression.kind) {
    case 'union': {
      const left = extractFrameChain(expression.left);
      const right = extractFrameChain(expression.right);
      if (left.length !== right.length || left.some((s, i) => s !== right[i])) {
        throw unsupported('locator.or requires both branches in the same document');
      }
      return left;
    }
    case 'query':
      return expression.scope === undefined ? [] : extractFrameChain(expression.scope);
    case 'filter': {
      const source = extractFrameChain(expression.source);
      for (const nested of [expression.has, expression.hasNot]) {
        if (nested === undefined) continue;
        const inner = extractFrameChain(nested);
        if (inner.length > 0 && (inner.length !== source.length || inner.some((s, i) => s !== source[i]))) {
          throw unsupported('locator.filter({ has / hasNot }) requires both expressions in the same document');
        }
      }
      return source;
    }
    case 'index':
      return extractFrameChain(expression.source);
    case 'custom':
      if (expression.type === 'frame') {
        if (typeof expression.value !== 'string' || expression.value === '') {
          throw new TestError('INVALID_LOCATOR', 'a frame locator node takes a nonempty selector string');
        }
        if (expression.source === undefined) {
          throw new TestError('INVALID_LOCATOR', 'a frame locator node needs the source expression it resolves inside the frame');
        }
        if (expression.scope !== undefined) {
          throw unsupported('a frame locator node runs from the page, never within a scope');
        }
        return [expression.value, ...extractFrameChain(expression.source)];
      }
      if (expression.type === 'selector') {
        if (typeof expression.value !== 'string' || expression.value === '') {
          throw new TestError('INVALID_LOCATOR', 'a selector locator node takes a nonempty selector string');
        }
        return expression.scope === undefined ? [] : extractFrameChain(expression.scope);
      }
      throw unsupported(`the web engine has no locator node of type ${JSON.stringify(expression.type)}`);
  }
}

function stripFrameChain(expression: LocatorExpression): LocatorExpression {
  switch (expression.kind) {
    case 'custom':
      if (expression.type === 'frame' && expression.source !== undefined) {
        return stripFrameChain(expression.source);
      }
      if (expression.scope !== undefined) {
        return { ...expression, scope: stripFrameChain(expression.scope) };
      }
      return expression;
    case 'query':
      return expression.scope === undefined ? expression : { ...expression, scope: stripFrameChain(expression.scope) };
    case 'filter':
      return {
        ...expression,
        source: stripFrameChain(expression.source),
        ...(expression.has === undefined ? {} : { has: stripFrameChain(expression.has) }),
        ...(expression.hasNot === undefined ? {} : { hasNot: stripFrameChain(expression.hasNot) }),
      };
    case 'index':
      return { ...expression, source: stripFrameChain(expression.source) };
    case 'union':
      return { kind: 'union', left: stripFrameChain(expression.left), right: stripFrameChain(expression.right) };
  }
}

function collectExpressionSelectors(expression: LocatorExpression, found = new Set<string>()): readonly string[] {
  switch (expression.kind) {
    case 'query':
      if (expression.scope !== undefined) collectExpressionSelectors(expression.scope, found);
      break;
    case 'filter':
      for (const inner of [expression.source, expression.has, expression.hasNot]) {
        if (inner !== undefined) collectExpressionSelectors(inner, found);
      }
      break;
    case 'index':
      collectExpressionSelectors(expression.source, found);
      break;
    case 'union':
      collectExpressionSelectors(expression.left, found);
      collectExpressionSelectors(expression.right, found);
      break;
    case 'custom':
      if (expression.type === 'selector' && typeof expression.value === 'string') found.add(expression.value);
      for (const inner of [expression.source, expression.scope]) {
        if (inner !== undefined) collectExpressionSelectors(inner, found);
      }
      break;
  }
  return [...found];
}

function simpleCandidateFilter(expression: LocatorExpression): AllCandidateFilter | undefined {
  if (expression.kind === 'index') return simpleCandidateFilter(expression.source);
  if (expression.kind === 'custom' && expression.type === 'selector' && expression.source === undefined && expression.scope === undefined) {
    return { kind: 'keep' };
  }
  if (expression.kind !== 'query' || expression.scope !== undefined) return undefined;
  const { query } = expression;
  switch (query.kind) {
    case 'testId':
    case 'label':
    case 'placeholder':
      return { kind: query.kind };
    case 'role':
      return query.value.kind === 'string' && query.value.value !== '' ? { kind: 'role', role: query.value.value } : undefined;
    default:
      return undefined;
  }
}

function observedLocation(href: string, shown: string, site: string | undefined): string {
  if (site !== undefined || !href.startsWith('file:') || documentOf(href) === documentOf(shown)) return shown;
  if (shown.startsWith('file:')) throw stale('the page moved to another file while it was read');
  return href;
}

function admitsFrame(url: string, site: string | undefined, mainDocument: string): boolean {
  return isOnSiteFrame(url, site) || documentOf(url) === mainDocument;
}

function documentOf(url: string): string {
  const end = url.search(url.startsWith('file:') ? /[?#]/ : /#/);
  return end === -1 ? url : url.slice(0, end);
}

function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}
