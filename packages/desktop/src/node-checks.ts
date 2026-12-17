/**
 * What the surface asks of the nodes of a read: whether one is the node a
 * binding names, what takes a press at a point, and the tree as the harness
 * is handed it.
 */

import { OBSERVED_NAME_LIMIT, OBSERVED_TEXT_LIMIT, resolveExpression, type LocatorExpression, type SemanticNode } from '@e2e-dev/core/engine';
import type { NodeBinding, Rect } from './nodes.ts';

/**
 * Whether a node of a fresh read is the one a binding names: by its id when
 * that comes from its identity, else by its role, name, developer id, place,
 * and as many twins around it as before.
 */
export function sameNode(candidate: NodeBinding, binding: NodeBinding): boolean {
  return binding.stable
    ? candidate.id === binding.id
    : candidate.role === binding.role && candidate.name === binding.name && candidate.testId === binding.testId && sameRect(candidate.rect, binding.rect) && candidate.likeness === binding.likeness;
}

/** Roles whose `Click` may be a selection (`AXSelected`), not a press of their own. */
const SELECTED_BY_CLICK = new Set(['row', 'cell', 'treeitem', 'option', 'tab']);

/** Semantic roles whose controls take a pointer press of their own, matching native hit-testing. */
const PRESSABLE_ROLES = new Set(['button', 'checkbox', 'switch', 'radio', 'combobox', 'link', 'slider', 'spinbutton', 'textbox', 'searchbox', 'menuitem']);

/** Whether a node takes a press of its own, as the driver's hit test judges an element under the pointer. */
export function pressable(binding: NodeBinding): boolean {
  return binding.actions.includes('Click') && !SELECTED_BY_CLICK.has(binding.role ?? '');
}

/**
 * Whether a node takes a pointer press of its own (by its `Click` action or an interactive control role).
 * Non-pressable content such as a static text label that only carries a ref for `ScrollTo` returns false.
 */
export function takesPress(binding: NodeBinding): boolean {
  return pressable(binding) || (binding.role !== undefined && PRESSABLE_ROLES.has(binding.role));
}

/** The ids of the nodes above the node `id` in a tree, from the root down; none when the tree does not hold it. */
export function ancestors(root: SemanticNode, id: string): string[] {
  const above = (node: SemanticNode): string[] | undefined => {
    if (node.ref.id === id) return [];
    for (const child of node.children ?? []) {
      const below = above(child);
      if (below !== undefined) return [node.ref.id, ...below];
    }
    return undefined;
  };
  return above(root) ?? [];
}

/** Whether a rect holds a point. */
export function holds(rect: Rect, point: { readonly x: number; readonly y: number }): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height;
}

/**
 * An observation tree with each field cut at the contract's limit, the end
 * dropped: a name at `OBSERVED_NAME_LIMIT`, text, a value, and a selection at
 * `OBSERVED_TEXT_LIMIT`. The harness reads a field exactly at its limit as
 * one that may have been cut (and redacts a secret it may end with), and one
 * long label can no longer crowd the controls after it out of what the agent
 * reads. `locate` matches on the whole tree, and single-node reads carry the
 * whole value.
 */
export function bounded(node: SemanticNode): SemanticNode {
  const cut = (text: string | undefined, limit: number): { readonly text?: string } => (text === undefined ? {} : { text: text.length > limit ? text.slice(0, limit) : text });
  const name = cut(node.name, OBSERVED_NAME_LIMIT).text;
  const text = cut(node.text, OBSERVED_TEXT_LIMIT).text;
  const value = cut(node.value, OBSERVED_TEXT_LIMIT).text;
  const selection = cut(node.selection, OBSERVED_TEXT_LIMIT).text;
  return {
    ...node,
    ...(name === undefined ? {} : { name }),
    ...(text === undefined ? {} : { text }),
    ...(value === undefined ? {} : { value }),
    ...(selection === undefined ? {} : { selection }),
    ...(node.children === undefined ? {} : { children: node.children.map(bounded) }),
  };
}

/** Whether two rects are the same; two missing rects are not. */
export function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  return a !== undefined && b !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Whether two lists of secure-field rects are the same, in order. */
export function sameRects(a: readonly Rect[] | undefined, b: readonly Rect[]): boolean {
  return a !== undefined && a.length === b.length && a.every((rect, index) => {
    const other = b[index]!;
    return rect.x === other.x && rect.y === other.y && rect.width === other.width && rect.height === other.height;
  });
}

/**
 * Whether a locator's matches in a read that left out items of a long list
 * out of view (`childrenOutOfView`) are all it would match in the whole
 * window. Every item left out is hidden, so an expression whose matches are
 * never hidden (a role query, or one asked to be `visible`) misses none of
 * them, when its scope, if any, is whole too: a scope's missed match could
 * change which nodes the query searches (the first match of a text scope
 * could be an item left out). Nor does an index or a union of such
 * expressions miss one. A filter on what a
 * node holds is whole only when none of its candidates holds a list with
 * items left out. Any other expression (a text or test id query, which match
 * hidden nodes, or a selector) could miss one.
 */
export function wholeInReadWithItemsOutOfView(expression: LocatorExpression, root: SemanticNode): boolean {
  switch (expression.kind) {
    case 'query':
      return (
        (expression.query.kind === 'role' || expression.query.visible === true) &&
        (expression.scope === undefined || wholeInReadWithItemsOutOfView(expression.scope, root))
      );
    case 'index':
      return wholeInReadWithItemsOutOfView(expression.source, root);
    case 'union':
      return wholeInReadWithItemsOutOfView(expression.left, root) && wholeInReadWithItemsOutOfView(expression.right, root);
    case 'filter': {
      if (!wholeInReadWithItemsOutOfView(expression.source, root)) return false;
      const conditions = [expression.has, expression.hasNot, expression.hasText, expression.hasNotText].some((condition) => condition !== undefined);
      return !conditions || !resolveExpression(expression.source, [root]).some(holdsItemsOutOfView);
    }
    default:
      return false;
  }
}

/** Whether a node, or a node under it, left out children out of view. */
function holdsItemsOutOfView(node: SemanticNode): boolean {
  return (node.childrenOutOfView ?? 0) > 0 || (node.children ?? []).some(holdsItemsOutOfView);
}
