/**
 * Deterministic locator and pointer action dispatch over CDP `Input.*` and
 * isolated-world `NodeOps`, with full actionability polling, iframe coordinate
 * translation, file chooser interception, and sensitive fill redaction.
 */

import path from 'node:path';
import type { Protocol } from 'devtools-protocol';
import {
  Deadline,
  EngineError,
  parseKey,
  pollCondition,
  sleep,
  TestError,
  withTimeout,
  type EngineCall,
  type LocatorAction,
  type Momentum,
  type NodeRef,
  type PointerAction,
  type ScrollDirection,
  type ScrollEdge,
  type ViewportPoint,
} from '@e2e-dev/core/engine';
import { isClassified, message, statPath } from '../support.ts';
import type { MouseButton } from './cdp/input.ts';
import { hasKey } from './cdp/input.ts';
import { GONE_PATTERN, notActionable, stale, translateCdpError, translateInputError, unsupported } from './errors.ts';
import { nextFrame, viewportSize, type NodeOps, type Readiness } from './in-page/node-ops.ts';
import type { CdpPage } from './page-target.ts';
import type { CdpRefStore } from './read.ts';

const DEFAULT_LONG_PRESS_MS = 500;
const RELEASE_MARGIN_MS = 100;
const SWIPE_TO_MS = 300;
const FRAME_MS = 16;
const WHEEL_SHARE: Readonly<Record<Momentum, number>> = { none: 0.5, slow: 0.75, fast: 1.5 };
const INERT_REASONS = new Set(['activeModalDialog', 'inertElement']);

type ReadinessCheck = { [K in keyof NodeOps]: ReturnType<NodeOps[K]> extends Readiness ? K : never }[keyof NodeOps];

interface ResolvedTarget {
  readonly page: CdpPage;
  readonly frameId: string;
  readonly backendNodeId: number;
  readonly deadline: Deadline;
  readonly operation: EngineCall;
  readonly refs: CdpRefStore;
  readonly projectRoot: string;
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Dispatches one `LocatorAction` on a located or observed node of `page`. */
export async function performLocatorAction(
  page: CdpPage,
  refs: CdpRefStore,
  ref: NodeRef,
  action: LocatorAction,
  operation: EngineCall,
  projectRoot: string,
): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  const resolved = await resolveRef(page, refs, ref);
  const step: ResolvedTarget = {
    page,
    frameId: resolved.frameId,
    backendNodeId: resolved.backendNodeId,
    deadline,
    operation,
    refs,
    projectRoot,
  };
  try {
    switch (action.kind) {
      case 'tap':
      case 'doubleTap':
      case 'secondaryTap':
      case 'multiTap':
        await tapAction(step, action);
        return;
      case 'hover': {
        const point = await actionablePoint(step, false);
        operation.signal.throwIfAborted();
        await page.mouse.move(point.x, point.y);
        return;
      }
      case 'longPress': {
        const point = await actionablePoint(step, true);
        await longPressAt(page, point, action.durationMs ?? DEFAULT_LONG_PRESS_MS, deadline, operation.signal);
        return;
      }
      case 'focus':
        await focusAction(step);
        return;
      case 'blur':
        await waitReady(step, 'checkConnected');
        operation.signal.throwIfAborted();
        await page.callNodeOp(step.frameId, step.backendNodeId, 'blur');
        return;
      case 'scrollIntoView':
        await scrollIntoViewAction(step);
        return;
      case 'fill':
      case 'clear':
        await fillAction(step, action.kind === 'fill' ? action.value : '');
        return;
      case 'check':
      case 'uncheck':
        await checkAction(step, action.kind === 'check');
        return;
      case 'press':
        await pressAction(step, action.key);
        return;
      case 'selectOption':
        await selectOptionAction(step, action.value);
        return;
      case 'setInputFiles':
        await setInputFilesAction(step, action.paths);
        return;
      case 'setInputFilePayloads':
        await setInputFilePayloadsAction(step, action.files);
        return;
      case 'dragTo':
        await dragToAction(step, action.target);
        return;
      case 'swipe':
        await swipeNodeAction(step, action.direction, action.momentum ?? 'none');
        return;
      case 'scrollTo':
        await scrollToEdgeAction(step, action.edge);
        return;
    }
  } catch (cause) {
    throw classifyActionFailure(cause, action);
  }
}

/** Dispatches one `PointerAction` at a bare viewport point in CSS pixels. */
export async function performPointerAction(
  page: CdpPage,
  at: ViewportPoint,
  action: PointerAction,
  operation: EngineCall,
): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  const point = whole(at);
  try {
    switch (action.kind) {
      case 'tap':
        await page.mouse.click(point.x, point.y, 'left', 1);
        return;
      case 'doubleTap':
        await page.mouse.click(point.x, point.y, 'left', 2);
        return;
      case 'secondaryTap':
        await page.mouse.click(point.x, point.y, 'right', 1);
        return;
      case 'hover':
        await page.mouse.move(point.x, point.y);
        return;
      case 'longPress':
        await longPressAt(page, point, action.durationMs ?? DEFAULT_LONG_PRESS_MS, deadline, operation.signal);
        return;
      case 'dragTo':
        await dragGesture(page, point, () => Promise.resolve(whole(action.target)), undefined, operation.signal);
        return;
      case 'swipeTo':
        await dragGesture(page, point, () => Promise.resolve(whole(action.target)), action.durationMs ?? SWIPE_TO_MS, operation.signal);
        return;
      case 'swipe': {
        const size = await page.viewport();
        await wheelSwipe(page, point, size, action.direction, action.momentum ?? 'none');
        return;
      }
    }
  } catch (cause) {
    throw translateInputError(cause, `${action.kind} at point`);
  }
}

/** Performs a viewport-level wheel swipe from the viewport center. */
export async function swipeViewport(page: CdpPage, direction: ScrollDirection, momentum: Momentum): Promise<void> {
  const size = await page.viewport();
  await wheelSwipe(page, whole({ x: size.width / 2, y: size.height / 2 }), size, direction, momentum);
}

/** Scrolls the main document (or container under viewport center) to `edge`, looping for lazy-growing lists. */
export async function scrollViewportToEdge(page: CdpPage, edge: ScrollEdge, operation: EngineCall): Promise<void> {
  const deadline = new Deadline(operation.timeoutMs);
  for (;;) {
    operation.signal.throwIfAborted();
    if (deadline.expired()) throw new EngineError('OPERATION_TIMEOUT', `scrollTo ${edge} timed out`, { retryable: false });
    const step = await page.evaluateIsolated(
      (targetEdge: ScrollEdge) => {
        const vertical = targetEdge === 'top' || targetEdge === 'bottom';
        const canScroll = (el: Element): boolean => {
          const style = getComputedStyle(el);
          const overflow = vertical ? style.overflowY : style.overflowX;
          const scrollable = el === document.scrollingElement || overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';
          if (!scrollable) return false;
          return vertical ? el.scrollHeight > el.clientHeight + 1 : el.scrollWidth > el.clientWidth + 1;
        };
        let container: Element | null = document.scrollingElement ?? document.documentElement;
        if (container !== null && !canScroll(container)) {
          let hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
          while (hit !== null && !canScroll(hit)) hit = hit.parentElement;
          if (hit !== null) container = hit;
        }
        if (container === null) return { moved: false };
        const before = vertical ? container.scrollTop : container.scrollLeft;
        const maxScroll = vertical ? Math.max(0, container.scrollHeight - container.clientHeight) : Math.max(0, container.scrollWidth - container.clientWidth);
        const target = targetEdge === 'top' || targetEdge === 'left' ? 0 : maxScroll;
        container.scrollTo({ ...(vertical ? { top: target } : { left: target }), behavior: 'instant' });
        const after = vertical ? container.scrollTop : container.scrollLeft;
        return { moved: Math.abs(after - before) > 0.5 };
      },
      [edge],
    );
    await page.evaluateIsolated(nextFrame, []);
    if (!step.moved) return;
  }
}

/** Types text into whatever holds focus (checking editability first for handle `keyboard.type`). */
export async function typeFocusedText(page: CdpPage, text: string, replace: boolean, signal: AbortSignal): Promise<void> {
  if (!(await page.hasEditableFocus())) {
    throw notActionable('nothing that takes keystrokes has focus: the typed text would reach no field. Tap the field first, or type into a listed input by id.');
  }
  signal.throwIfAborted();
  if (replace) {
    await page.keyboard.press('ControlOrMeta+KeyA');
    signal.throwIfAborted();
    await page.keyboard.press('Delete');
    signal.throwIfAborted();
  }
  await typePacedText(page, text, 0, signal);
}

/** Types `text` key by key with optional `delayMs` between characters, respecting `signal`. */
export async function typePacedText(page: CdpPage, text: string, delayMs: number, signal: AbortSignal): Promise<void> {
  let first = true;
  for (const ch of text) {
    signal.throwIfAborted();
    if (!first && delayMs > 0) await sleep(delayMs, signal);
    first = false;
    await page.keyboard.typeChar(ch);
  }
}

/** Presses one contract-grammar key or chord on `page`. */
export async function pressContractKey(page: CdpPage, key: string): Promise<void> {
  const parsed = parseKey(key);
  if (parsed === undefined) throw unsupported(`${JSON.stringify(key)} is not a key of the contract grammar`);
  const name = parsed.key.kind === 'char' ? parsed.key.char : parsed.key.name;
  if (!hasKey(name)) throw unsupported(`the keyboard cannot press ${JSON.stringify(name)}`);
  await withModifiers(page, parsed.modifiers, () => page.keyboard.press(name));
}

// --- Internal helpers ---

async function resolveRef(page: CdpPage, refs: CdpRefStore, ref: NodeRef): Promise<{ readonly frameId: string; readonly backendNodeId: number }> {
  const entry = refs.get(ref.id);
  if (entry === undefined) throw stale(`unknown node reference ${ref.id}`);
  if (entry.generation !== page.generation) throw stale(`node reference ${ref.id} belongs to a previous document`);
  const backendNodeId = await page.backendNodeOf(entry.frameId, entry.registryId);
  return { frameId: entry.frameId, backendNodeId };
}

async function isInertBlocked(step: ResolvedTarget): Promise<boolean> {
  const session = step.page.sessionForFrame(step.frameId);
  try {
    const { nodes } = await session.send('Accessibility.getPartialAXTree', {
      backendNodeId: step.backendNodeId,
      fetchRelatives: false,
    });
    return nodes[0]?.ignoredReasons?.some((r) => INERT_REASONS.has(r.name)) === true;
  } catch {
    return false;
  }
}

async function waitReady<K extends ReadinessCheck>(step: ResolvedTarget, check: K, ...args: Parameters<NodeOps[K]>): Promise<void> {
  let reason = '';
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      const state: Readiness = await step.page.callNodeOp(step.frameId, step.backendNodeId, check, ...args);
      if (state.ok && (check === 'checkConnected' || !(await isInertBlocked(step)))) return true;
      reason = state.ok ? 'it is inert (a modal or the app blocks it)' : state.reason;
      return false;
    },
    onTimeout: () => notActionable(`the element cannot take the action: ${reason}`),
  });
}

async function contentBox(step: ResolvedTarget): Promise<Box | undefined> {
  const session = step.page.sessionForFrame(step.frameId);
  const { quads } = await session.send('DOM.getContentQuads', { backendNodeId: step.backendNodeId }).catch((cause: unknown) => {
    if (cause instanceof Error && GONE_PATTERN.test(cause.message)) throw cause;
    return { quads: [] as number[][] };
  });
  return quads.map(boxOfQuad).find((b) => b.width * b.height > 0);
}

async function actionablePoint(step: ResolvedTarget, enabled: boolean): Promise<ViewportPoint> {
  const session = step.page.sessionForFrame(step.frameId);
  let reason = 'it never became actionable';
  let point: ViewportPoint | undefined;
  let covered = false;

  const probe = async (): Promise<ViewportPoint | string> => {
    const state = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'checkEnabled', enabled);
    if (!state.ok) return state.reason;
    if (await isInertBlocked(step)) return 'it is inert (a modal or the app blocks it)';
    if (covered) {
      await step.page.callNodeOp(step.frameId, step.backendNodeId, 'scrollIntoView');
    } else {
      await session
        .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: step.backendNodeId })
        .catch(() => step.page.callNodeOp(step.frameId, step.backendNodeId, 'scrollIntoView'));
    }
    const stable = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'stableBox');
    if (stable.moving) return 'element is not stable';
    const rawBox =
      stable.box ??
      (await contentBox(step)) ??
      pointToBox(await step.page.callNodeOp(step.frameId, step.backendNodeId, 'labelPoint'));
    if (rawBox === undefined) return 'element is not visible';
    const frameSize = await step.page.evaluateIsolated(viewportSize, [], step.frameId);
    const shown = clipBox(rawBox, frameSize.width, frameSize.height);
    if (shown === undefined) return 'element is outside of the viewport';
    const localCentre = whole({ x: shown.x + shown.width / 2, y: shown.y + shown.height / 2 });
    const hit = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'hitTest', localCentre.x, localCentre.y);
    covered = !hit.ok;
    if (!hit.ok) return hit.reason;
    const frameOffset = await step.page.frameViewportOffset(step.frameId);
    return whole({ x: localCentre.x + frameOffset.x, y: localCentre.y + frameOffset.y });
  };

  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      const found = await probe();
      if (typeof found === 'string') {
        reason = found;
        return false;
      }
      point = found;
      return true;
    },
    onTimeout: () => notActionable(`action did not become actionable in time: ${reason}`),
  });
  if (point === undefined) throw notActionable(`action did not become actionable in time: ${reason}`);
  return point;
}

async function tapAction(
  step: ResolvedTarget,
  action: Extract<LocatorAction, { kind: 'tap' | 'doubleTap' | 'secondaryTap' | 'multiTap' }>,
): Promise<void> {
  const point = await actionablePoint(step, true);
  step.operation.signal.throwIfAborted();
  const button: MouseButton = action.kind === 'secondaryTap' ? 'right' : 'left';
  const clickCount = action.kind === 'doubleTap' ? 2 : action.kind === 'multiTap' ? action.count : 1;
  await withModifiers(step.page, action.modifiers ?? [], () => step.page.mouse.click(point.x, point.y, button, clickCount));
}

async function focusAction(step: ResolvedTarget): Promise<void> {
  await waitReady(step, 'checkConnected');
  step.operation.signal.throwIfAborted();
  const result = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'focus');
  if (result === 'moved') {
    throw notActionable('focus moved to another element when focusing the target');
  }
}

async function scrollIntoViewAction(step: ResolvedTarget): Promise<void> {
  const session = step.page.sessionForFrame(step.frameId);
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      await session
        .send('DOM.scrollIntoViewIfNeeded', { backendNodeId: step.backendNodeId })
        .catch(() => step.page.callNodeOp(step.frameId, step.backendNodeId, 'scrollIntoView'));
      return (await contentBox(step)) !== undefined;
    },
    onTimeout: () => notActionable('the element cannot be scrolled into view: it has no box on screen'),
  });
}

async function fillAction(step: ResolvedTarget, value: string): Promise<void> {
  const controlId = await step.page.followLabel(step.frameId, step.backendNodeId);
  const control: ResolvedTarget = { ...step, backendNodeId: controlId };
  await waitReady(control, 'checkEditable');
  step.operation.signal.throwIfAborted();
  const set = await step.page.callNodeOp(control.frameId, control.backendNodeId, 'setValue', value);
  if (set !== null) {
    if (!set.ok) throw notActionable(set.reason);
    return;
  }
  const selected = await step.page.callNodeOp(control.frameId, control.backendNodeId, 'selectContents');
  if (selected === 'moved') throw notActionable('focus moved away from the input before text could be filled');
  if (value !== '') await step.page.keyboard.insertText(value);
  else if (selected === 'selected') await step.page.keyboard.press('Delete');
}

async function readCheckedState(step: ResolvedTarget): Promise<boolean | null> {
  const own = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'readChecked');
  if (own !== null) return own;
  const session = step.page.sessionForFrame(step.frameId);
  try {
    const { nodes } = await session.send('Accessibility.getPartialAXTree', {
      backendNodeId: step.backendNodeId,
      fetchRelatives: false,
    });
    const checked = nodes[0]?.properties?.find((p) => p.name === 'checked')?.value.value;
    return checked === undefined ? null : checked === true || checked === 'true';
  } catch {
    return null;
  }
}

async function checkAction(step: ResolvedTarget, want: boolean): Promise<void> {
  const verb = want ? 'check' : 'uncheck';
  const controlId = await step.page.followLabel(step.frameId, step.backendNodeId);
  const control: ResolvedTarget = { ...step, backendNodeId: controlId };
  const now = await readCheckedState(control);
  if (now === null) throw notActionable(`the element has no checked state to ${verb}`);
  if (now === want) return;
  if (!want && (await step.page.callNodeOp(control.frameId, control.backendNodeId, 'isNativeRadio'))) {
    throw notActionable('uncheck cannot clear a radio button; select another radio in its group');
  }
  if (control.backendNodeId !== step.backendNodeId) await waitReady(control, 'checkControlEnabled');
  const point = await actionablePoint(step, true);
  step.operation.signal.throwIfAborted();
  await step.page.mouse.click(point.x, point.y, 'left', 1);

  let firstRead = true;
  await pollCondition({
    deadline: step.deadline,
    signal: step.operation.signal,
    negated: false,
    evaluate: async () => {
      const first = firstRead;
      firstRead = false;
      try {
        return (await readCheckedState(control)) === want;
      } catch (cause) {
        if (!isNodeGone(cause)) throw cause;
        if (first) {
          const left = await step.page.callNodeOp(control.frameId, control.backendNodeId, 'readCheckedAsLeft').catch(() => null);
          if (left !== !want) return true;
        }
        throw notActionable(`${verb} clicked the control but its checked state did not change`);
      }
    },
    onTimeout: () => notActionable(`${verb} clicked the control but its checked state did not change`),
  });
}

async function pressAction(step: ResolvedTarget, key: string): Promise<void> {
  const parsed = parseKey(key);
  if (parsed === undefined) throw unsupported(`${JSON.stringify(key)} is not a key of the contract grammar`);
  const name = parsed.key.kind === 'char' ? parsed.key.char : parsed.key.name;
  if (!hasKey(name)) throw unsupported(`the keyboard cannot press ${JSON.stringify(name)}`);
  await waitReady(step, 'checkConnected');
  step.operation.signal.throwIfAborted();
  await step.page.callNodeOp(step.frameId, step.backendNodeId, 'focus');
  await withModifiers(step.page, parsed.modifiers, () => step.page.keyboard.press(name));
}

async function selectOptionAction(
  step: ResolvedTarget,
  value: Extract<LocatorAction, { kind: 'selectOption' }>['value'],
): Promise<void> {
  const wanted = typeof value === 'string' ? { label: value } : value;
  await waitReady(step, 'checkSelect', wanted);
  step.operation.signal.throwIfAborted();
  const outcome = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'selectOption', wanted);
  if (!outcome.ok) throw notActionable(outcome.reason);
}

async function setInputFilesAction(step: ResolvedTarget, paths: readonly string[]): Promise<void> {
  const files = paths.map((file) => path.resolve(step.projectRoot, file));
  let directory = false;
  for (const file of files) {
    const stats = statPath(file);
    if (stats instanceof Error) {
      throw new TestError('INVALID_ARGUMENT', `setInputFiles path does not exist or is under a directory the runner cannot search: ${stats.message}`);
    }
    if (stats.isDirectory() && files.length === 1) directory = true;
    else if (stats.isDirectory()) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${file} is a directory; pass one directory alone or individual files`);
  }
  const session = step.page.sessionForFrame(step.frameId);
  await attachFiles(step, files.length, (backendNodeId) => session.send('DOM.setFileInputFiles', { files, backendNodeId }), directory);
}

async function setInputFilePayloadsAction(
  step: ResolvedTarget,
  payloads: Extract<LocatorAction, { kind: 'setInputFilePayloads' }>['files'],
): Promise<void> {
  const encoded = payloads.map((file) => ({
    name: file.name,
    mimeType: file.mimeType,
    base64: Buffer.from(file.buffer.buffer, file.buffer.byteOffset, file.buffer.byteLength).toString('base64'),
  }));
  await attachFiles(step, encoded.length, (backendNodeId, inDocument) =>
    step.page.callNodeOp(step.frameId, backendNodeId, 'setFiles', encoded, inDocument),
  );
}

async function attachFiles(
  step: ResolvedTarget,
  count: number,
  attach: (backendNodeId: number, inDocument: boolean) => Promise<unknown>,
  directory = false,
): Promise<void> {
  const isInput = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'isFileInput');
  if (isInput) {
    await waitReady(step, 'checkFileInput');
    const takes = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'takesFiles', count);
    if (!takes.ok) throw new TestError('INVALID_ARGUMENT', `setInputFiles: ${takes.reason}`);
    await checkFolderUpload(step, step.backendNodeId, count, directory);
    step.operation.signal.throwIfAborted();
    if (count === 0) await step.page.callNodeOp(step.frameId, step.backendNodeId, 'clearFiles', true);
    else await attach(step.backendNodeId, true);
    return;
  }
  // Intercept native file chooser opened by clicking a trigger control.
  const session = step.page.session;
  let resolveChooser!: (event: Protocol.Page.FileChooserOpenedEvent) => void;
  const chooser = new Promise<Protocol.Page.FileChooserOpenedEvent>((resolve) => {
    resolveChooser = resolve;
  });
  const off = session.on('Page.fileChooserOpened', (event) => resolveChooser(event));
  await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    const point = await actionablePoint(step, true);
    step.operation.signal.throwIfAborted();
    await step.page.mouse.click(point.x, point.y, 'left', 1);
    const { backendNodeId, mode } = await withTimeout(chooser, Math.max(1, step.deadline.remaining()), () =>
      notActionable('upload clicked the control but it opened no file chooser'),
    );
    if (backendNodeId === undefined) throw notActionable('the file chooser opened by the control belongs to no input');
    if (count > 1 && mode !== 'selectMultiple') throw new TestError('INVALID_ARGUMENT', `setInputFiles: the file chooser takes one file, not ${count}`);
    await checkFolderUpload(step, backendNodeId, count, directory);
    step.operation.signal.throwIfAborted();
    if (count === 0) await step.page.callNodeOp(step.frameId, backendNodeId, 'clearFiles', false);
    else await attach(backendNodeId, false);
  } finally {
    off();
    await session.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => undefined);
  }
}

async function checkFolderUpload(step: ResolvedTarget, backendNodeId: number, count: number, directory: boolean): Promise<void> {
  if (count === 0) return;
  const takesDir = await step.page.callNodeOp(step.frameId, backendNodeId, 'takesDirectory');
  if (directory && !takesDir) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: file input does not have webkitdirectory');
  if (!directory && takesDir) throw new TestError('INVALID_ARGUMENT', 'setInputFiles: file input requires a directory (webkitdirectory)');
}

async function dragToAction(step: ResolvedTarget, targetRef: NodeRef): Promise<void> {
  const targetResolved = await resolveRef(step.page, step.refs, targetRef);
  const from = await actionablePoint(step, true);
  step.operation.signal.throwIfAborted();
  await dragGesture(
    step.page,
    from,
    () =>
      actionablePoint({ ...step, frameId: targetResolved.frameId, backendNodeId: targetResolved.backendNodeId }, false).catch((cause: unknown) => {
        if (cause instanceof EngineError && cause.code === 'NOT_ACTIONABLE') {
          throw new EngineError('ACTION_MAY_HAVE_COMMITTED', `drop target was not actionable after source was pressed: ${cause.message}`, {
            retryable: false,
            cause,
          });
        }
        throw cause;
      }),
    undefined,
    step.operation.signal,
  );
}

async function swipeNodeAction(step: ResolvedTarget, direction: ScrollDirection, momentum: Momentum): Promise<void> {
  const point = await actionablePoint(step, false);
  const box = (await step.page.callNodeOp(step.frameId, step.backendNodeId, 'box')) ?? (await contentBox(step));
  if (box === null || box === undefined) throw notActionable('the element has no box on screen to swipe');
  await wheelSwipe(step.page, point, box, direction, momentum);
}

async function scrollToEdgeAction(step: ResolvedTarget, edge: ScrollEdge): Promise<void> {
  await waitReady(step, 'checkConnected');
  for (;;) {
    step.operation.signal.throwIfAborted();
    if (step.deadline.expired()) throw new EngineError('OPERATION_TIMEOUT', `scrollTo ${edge} timed out`, { retryable: false });
    const outcome = await step.page.callNodeOp(step.frameId, step.backendNodeId, 'scrollToEdge', edge);
    await step.page.evaluateIsolated(nextFrame, [], step.frameId);
    if (!outcome.moved) return;
  }
}

async function longPressAt(
  page: CdpPage,
  at: ViewportPoint,
  durationMs: number,
  deadline: Deadline,
  signal: AbortSignal,
): Promise<void> {
  await page.mouse.move(at.x, at.y);
  await page.mouse.down('left', 1);
  const held = Math.min(durationMs, Math.max(0, deadline.remaining() - RELEASE_MARGIN_MS));
  try {
    await sleep(held, signal);
  } finally {
    await page.mouse.up('left', 1).catch(() => undefined);
  }
  if (held < durationMs) {
    throw new EngineError('OPERATION_TIMEOUT', `longPress was released after ${Math.round(held)}ms of ${durationMs}ms`, { retryable: false });
  }
}

async function dragGesture(
  page: CdpPage,
  from: ViewportPoint,
  targetPoint: () => Promise<ViewportPoint>,
  durationMs: number | undefined,
  signal: AbortSignal,
): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down('left', 1);
  try {
    const to = await targetPoint();
    const steps = durationMs === undefined ? 2 : Math.max(2, Math.round(durationMs / FRAME_MS));
    for (let i = 1; i <= steps; i += 1) {
      signal.throwIfAborted();
      await page.mouse.move(
        Math.round(from.x + ((to.x - from.x) * i) / steps),
        Math.round(from.y + ((to.y - from.y) * i) / steps),
      );
      if (durationMs !== undefined) await sleep(durationMs / steps, signal);
    }
    await page.mouse.move(to.x, to.y);
  } finally {
    await page.mouse.up('left', 1).catch(() => undefined);
  }
}

async function wheelSwipe(
  page: CdpPage,
  at: ViewportPoint,
  box: { readonly width: number; readonly height: number },
  direction: ScrollDirection,
  momentum: Momentum,
): Promise<void> {
  const extent = direction === 'up' || direction === 'down' ? box.height : box.width;
  const distance = Math.max(1, Math.round(extent * WHEEL_SHARE[momentum]));
  const [deltaX, deltaY] =
    direction === 'down' ? [0, distance] : direction === 'up' ? [0, -distance] : direction === 'right' ? [distance, 0] : [-distance, 0];
  await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(deltaX, deltaY);
  await page.evaluateIsolated(nextFrame, []);
}

async function withModifiers(page: CdpPage, modifiers: readonly string[], run: () => Promise<void>): Promise<void> {
  const pressed: string[] = [];
  try {
    for (const mod of modifiers) {
      if (!page.keyboard.holds(mod)) {
        await page.keyboard.down(mod);
        pressed.push(mod);
      }
    }
    await run();
  } finally {
    for (const mod of pressed.toReversed()) {
      await page.keyboard.up(mod).catch(() => undefined);
    }
  }
}

function classifyActionFailure(rawCause: unknown, action: LocatorAction): Error {
  if (action.kind === 'scrollTo' && rawCause instanceof EngineError) return rawCause;
  const sensitive = action.kind === 'fill' && action.sensitive;
  const redact = (text: string): string => (sensitive && action.value.length > 0 ? text.replaceAll(action.value, '[redacted]') : text);
  if (rawCause instanceof EngineError && rawCause.code === 'OPERATION_TIMEOUT') {
    return new EngineError(
      'ACTION_MAY_HAVE_COMMITTED',
      `${action.kind} timed out before the page answered; its input may have been dispatched`,
      { retryable: false, ...(sensitive ? {} : { cause: rawCause }) },
    );
  }
  if (isClassified(rawCause)) {
    if (!sensitive) return rawCause;
    if (rawCause instanceof EngineError) return new EngineError(rawCause.code, redact(rawCause.message), { retryable: rawCause.retryable });
    if (rawCause instanceof TestError) return new TestError(rawCause.code, redact(rawCause.message));
    return new Error(redact(rawCause.message));
  }
  const text = redact(message(rawCause));
  const causeOpt = sensitive ? {} : { cause: rawCause };
  if (GONE_PATTERN.test(text)) return stale(text, sensitive ? undefined : rawCause);
  return translateCdpError(new Error(text, causeOpt), action.kind);
}

function isNodeGone(cause: unknown): boolean {
  return (cause instanceof EngineError && cause.code === 'NODE_STALE') || GONE_PATTERN.test(message(cause));
}

function whole(point: ViewportPoint): ViewportPoint {
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

function boxOfQuad(quad: readonly number[]): Box {
  const xs = [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0];
  const ys = [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function pointToBox(point: ViewportPoint | null): Box | undefined {
  return point === null ? undefined : { x: point.x - 0.5, y: point.y - 0.5, width: 1, height: 1 };
}

function clipBox(box: Box, width: number, height: number): Box | undefined {
  const left = Math.max(0, box.x);
  const top = Math.max(0, box.y);
  const right = Math.min(width, box.x + box.width);
  const bottom = Math.min(height, box.y + box.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : undefined;
}
