/**
 * The one JSON-safety walker. Anything crossing a boundary that demands plain
 * JSON — fixture evaluation arguments and results, `agent.act` params — validates
 * here, so cycle detection, plain-prototype checks, and secret rejection
 * cannot drift between call sites.
 */

import { isSecret } from '../secrets.ts';
import { ConfigurationError, TestError } from './errors.ts';

export interface JsonValueRules {
  /** Raised on a Secret value; the default denies with POLICY_DENIED. */
  readonly onSecret?: (label: string) => never;
  /** Maximum object/array nesting depth; unlimited when omitted. */
  readonly maxDepth?: number;
}

/** Validates that a value is JSON-safe, throwing a labeled TestError otherwise. */
export function validateJsonValue(value: unknown, label: string, rules: JsonValueRules = {}): void {
  walkJsonValue(value, label, rules, false);
}

/** Capture launch options during validation so an accessor cannot change what the engine receives. */
export function snapshotJsonOptions(value: object, label: string): object {
  return walkJsonValue(value, label, {}, true) as object;
}

function walkJsonValue(value: unknown, label: string, rules: JsonValueRules, snapshot: boolean): unknown {
  if (value === undefined) return;
  const onSecret =
    rules.onSecret ??
    ((at: string): never => {
      throw new ConfigurationError('POLICY_DENIED', `${at} must not contain a Secret`);
    });
  // The ancestor path of the value being visited. Only an object that
  // contains itself is a cycle; the same object reachable twice by different
  // paths is an ordinary, serializable DAG.
  const ancestors = new Set<unknown>();
  const visit = (item: unknown, depth = 0): unknown => {
    if (rules.maxDepth !== undefined && depth > rules.maxDepth) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `${label} exceeds ${rules.maxDepth} levels of nesting`,
      );
    }
    if (item === null) return null;
    switch (typeof item) {
      case 'string':
      case 'boolean':
        return item;
      case 'number':
        if (!Number.isFinite(item)) {
          throw new TestError('INVALID_ARGUMENT', `${label} contains a non-finite number`);
        }
        return item;
      case 'object': {
        if (isSecret(item)) {
          onSecret(label);
        }
        if (ancestors.has(item)) {
          throw new TestError('INVALID_ARGUMENT', `${label} contains a cycle`);
        }
        if (
          !Array.isArray(item) &&
          Object.getPrototypeOf(item) !== Object.prototype &&
          Object.getPrototypeOf(item) !== null
        ) {
          throw new TestError('INVALID_ARGUMENT', `${label} must be JSON-safe`);
        }
        ancestors.add(item);
        try {
          if (!snapshot) {
            const entries = Array.isArray(item) ? item : Object.values(item);
            for (const entry of entries) visit(entry, depth + 1);
            return;
          }
          if (Array.isArray(item)) return Array.from(item, (entry) => visit(entry, depth + 1));
          return Object.fromEntries(Object.entries(item)
            .filter(([, entry]) => entry !== undefined)
            .map(([key, entry]) => [key, visit(entry, depth + 1)]));
        } finally {
          ancestors.delete(item);
        }
      }
      default:
        throw new TestError('INVALID_ARGUMENT', `${label} must be JSON-safe, found ${typeof item}`);
    }
  };
  return visit(value);
}

/**
 * Validates every entry of an array that crosses as JSON, holes included:
 * `JSON.stringify` writes a hole or an `undefined` entry as `null`, and
 * `forEach` never visits a hole, so each index is checked here. `label`
 * names an entry by its index.
 */
export function validateJsonEntries(entries: readonly unknown[], label: (index: number) => string): void {
  for (let index = 0; index < entries.length; index += 1) {
    if (!Object.hasOwn(entries, index) || entries[index] === undefined) {
      throw new TestError('INVALID_ARGUMENT', `${label(index)} is missing: every entry must be a JSON value`);
    }
    validateJsonValue(entries[index], label(index));
  }
}
