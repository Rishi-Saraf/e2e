/**
 * LocatorExpression evaluation over one projected snapshot: the location
 * capability's query language answered against the accessibility tree the
 * device just reported. One immediate pass, every match in document order;
 * polling, strictness, and staleness stay with the runner.
 */

import {
  EngineError,
  matchesText,
  type LocatorExpression,
  type SemanticNode,
  type SemanticQuery,
  type TextPattern,
} from '@e2e-dev/core/engine';
import { isWithin, type ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { compileSelector } from './selector.ts';

/** Resolves one expression to the nodes it currently matches; `platform` is the one agent-device selectors match for. */
export function resolveExpression(
  expression: LocatorExpression,
  index: readonly ProjectedNode[],
  platform: MobilePlatform,
): ProjectedNode[] {
  switch (expression.kind) {
    case 'union': {
      const matches = new Set([
        ...resolveExpression(expression.left, index, platform),
        ...resolveExpression(expression.right, index, platform),
      ]);
      return index.filter((entry) => matches.has(entry));
    }
    case 'query': {
      const candidates =
        expression.scope === undefined ? index : descendantsOf(resolveExpression(expression.scope, index, platform), index);
      const full = candidates.filter((entry) => matchesQuery(entry, expression.query, false));
      const matches =
        full.length === 0 && platform === 'android' && expression.query.kind === 'testId'
          ? candidates.filter((entry) => matchesQuery(entry, expression.query, true))
          : full;
      return ECHOED_QUERY_KINDS.has(expression.query.kind) ? innermostOnly(matches) : matches;
    }
    case 'filter': {
      const source = new Set(resolveExpression(expression.source, index, platform));
      return index.filter((entry, position) => {
        if (!source.has(entry)) return false;
        let descendants: ProjectedNode[] | undefined;
        /** Share the subtree across filters, skipping it when the node's own text decides the match. */
        const within = () => {
          if (descendants !== undefined) return descendants;
          // Projection visits children immediately after their parent.
          let end = position + 1;
          while (end < index.length && isWithin(index[end]!, entry)) end++;
          descendants = index.slice(position + 1, end);
          return descendants;
        };
        if (expression.hasText !== undefined && !subtreeHasText(entry, within, expression.hasText)) return false;
        if (expression.hasNotText !== undefined && subtreeHasText(entry, within, expression.hasNotText)) return false;
        if (expression.has !== undefined && resolveExpression(expression.has, within(), platform).length === 0) return false;
        if (expression.hasNot !== undefined && resolveExpression(expression.hasNot, within(), platform).length > 0) return false;
        return true;
      });
    }
    case 'index': {
      const source = resolveExpression(expression.source, index, platform);
      const { index: position } = expression;
      const edge = position === 'first' ? 0 : source.length - 1;
      const picked = source[typeof position === 'number' ? position : edge];
      return picked === undefined ? [] : [picked];
    }
    case 'custom': {
      if (expression.type !== 'selector' || typeof expression.value !== 'string' || expression.source !== undefined) {
        throw new EngineError('UNSUPPORTED_CAPABILITY', `a device surface resolves agent-device selectors only, not a custom "${expression.type}" node`, {
          retryable: false,
        });
      }
      const matcher = compileSelector(expression.value, platform);
      return matcher(
        expression.scope === undefined ? index : descendantsOf(resolveExpression(expression.scope, index, platform), index),
      );
    }
  }
}

/**
 * An Android resource id without its `<package>:id/` prefix. UIAutomator
 * reports a native `android:id` with the package of the resource table, the
 * build's namespace even when `applicationIdSuffix` renames the app, and a
 * .NET MAUI `AutomationId` as `<package>:id/<AutomationId>`. React Native,
 * Flutter, and Compose report the id the app set, and iOS never prefixes one,
 * so a test names its views by that id on both platforms. A query tries the
 * short form only when nothing matches the full id, so an app's own `clock`
 * wins over the status bar's `com.android.systemui:id/clock`. The framework's
 * own ids (`android:id/content`) keep their prefix, and two prefixed ids with
 * the same name are ambiguous to the runner's strictness check.
 */
const ANDROID_RESOURCE_ID = /^([A-Za-z][\w.]*):id\/(.+)$/;

/** Whether a test id matches `pattern` once its Android package prefix is left off. */
function matchesWithoutPackage(testId: string, pattern: TextPattern): boolean {
  const match = ANDROID_RESOURCE_ID.exec(testId);
  return match !== null && match[1] !== 'android' && match[2] !== undefined && matchesText(match[2], pattern);
}

/** The query kinds a device answers with the innermost match, because it echoes what they match on up the tree. */
const ECHOED_QUERY_KINDS: ReadonlySet<SemanticQuery['kind']> = new Set(['text', 'label']);

/**
 * Drops every match that contains another match, the way a browser's text
 * selector answers with the innermost element. A device tree echoes text and
 * labels upwards: iOS reports a React Native Text host view and its
 * StaticText child with the same label, a TextInput host view and the text
 * field inside it with the same label, and a container view inherits its
 * descendants' labels, so without this rule every `getByText` and
 * `getByLabel` on such a screen is ambiguous.
 */
function innermostOnly(matches: readonly ProjectedNode[]): ProjectedNode[] {
  // In depth-first order any matching descendant must precede the next match outside the subtree.
  return matches.filter((entry, position) => {
    const next = matches[position + 1];
    return next === undefined || !isWithin(next, entry);
  });
}

/** Strict descendants of any node in `ancestors`, in document order. */
function descendantsOf(ancestors: readonly ProjectedNode[], index: readonly ProjectedNode[]): ProjectedNode[] {
  if (ancestors.length === 0) return [];
  if (ancestors.length === 1) return index.filter((entry) => isWithin(entry, ancestors[0]!));
  const scopes = new Set(ancestors);
  return index.filter((entry) => {
    for (let parent = entry.parent; parent !== undefined; parent = parent.parent) {
      if (scopes.has(parent)) return true;
    }
    return false;
  });
}

/** Whether the node itself or any of its strict descendants contains the requested text. */
function subtreeHasText(
  entry: ProjectedNode,
  within: () => readonly ProjectedNode[],
  pattern: TextPattern,
): boolean {
  const ownTexts = [entry.node.name, entry.node.text, entry.node.value];
  if (ownTexts.some((text) => text !== undefined && matchesText(text, pattern))) return true;
  return within().some((child) =>
    [child.node.name, child.node.text, child.node.value].some((text) => text !== undefined && matchesText(text, pattern)),
  );
}

const STATE_KEYS = ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const;

/**
 * A node's value for a state a role query requires, as core's resolver reads
 * it: a missing `expanded` stays missing, since a node that cannot expand is
 * not collapsed either; the other states count a missing value as `false`.
 */
function roleState(node: SemanticNode, key: (typeof STATE_KEYS)[number]): boolean | undefined {
  return key === 'expanded' ? node.states?.expanded : (node.states?.[key] ?? false);
}

/**
 * One node against one semantic query. Role queries skip hidden nodes, as a
 * browser's role query does; the other kinds
 * answer with every node and leave visibility to the action or assertion,
 * unless the query says `visible`, which drops hidden nodes for every kind.
 * `withoutPackage` matches a test id by its short form (`ANDROID_RESOURCE_ID`).
 */
function matchesQuery(entry: ProjectedNode, query: SemanticQuery, withoutPackage: boolean): boolean {
  const node = entry.node;
  if (query.visible === true && node.states?.hidden === true) return false;
  switch (query.kind) {
    case 'role': {
      if (query.value.kind !== 'string') {
        throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
      }
      if ((node.role ?? '') !== query.value.value) return false;
      if (query.name !== undefined && !matchesText(node.name ?? '', query.name)) return false;
      if (node.states?.hidden === true) return false;
      const wanted = query.states ?? {};
      for (const key of STATE_KEYS) {
        const expected = wanted[key];
        if (expected !== undefined && roleState(node, key) !== expected) return false;
      }
      // A device tree reports no heading levels, so a level query matches nothing rather than everything.
      if (query.level !== undefined && node.level !== query.level) return false;
      return true;
    }
    case 'label':
      return node.name !== undefined && matchesText(node.name, query.value);
    case 'placeholder': {
      const placeholder = node.attributes?.['placeholder'];
      return placeholder !== undefined && matchesText(placeholder, query.value);
    }
    case 'text': {
      const shown = shownText(node);
      return shown !== undefined && matchesText(shown, query.value);
    }
    case 'displayValue':
      return node.value !== undefined && matchesText(node.value, query.value);
    case 'testId':
      return (
        node.testId !== undefined &&
        (withoutPackage ? matchesWithoutPackage(node.testId, query.value) : matchesText(node.testId, query.value))
      );
  }
}

/** What a `text` query reads, as core's `resolveExpression` does: the node's text, or its name when it has no text of its own. */
function shownText(node: Pick<SemanticNode, 'name' | 'text'>): string | undefined {
  return node.text !== undefined && /\S/u.test(node.text) ? node.text : node.name;
}
