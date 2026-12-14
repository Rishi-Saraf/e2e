/**
 * An intake is one engine's way of reaching a page: it loads a URL in its own
 * browser and reads it once through that engine's reader and host projection.
 * Adding an engine to the comparison is one more entry in `INTAKES`
 * (`intakes.ts`).
 */

import type { LocatorExpression, SemanticNode } from '@e2e-dev/core/engine';

/** One raw node as the in-page reader answered it. Each engine types its own; here it is data. */
export type RawNode = Readonly<Record<string, unknown>>;

/** One read of a page. */
export interface Observation {
  /**
   * The raw node list of every document the read entered, before any host
   * projection: the page's first, then each frame's in the order the engine
   * walked into it.
   */
  readonly documents: readonly (readonly RawNode[])[];
  /** The tree the engine's host projection built from those documents. */
  readonly tree: SemanticNode;
}

export interface IntakeSession {
  /** Loads `url` and reads the page once it loaded. */
  read(url: string): Promise<Observation>;
  /** Loads `url` and resolves each expression the same way the engine's `locate` does for `screen.getBy...` locators. */
  locate(url: string, expressions: readonly LocatorExpression[]): Promise<(readonly SemanticNode[])[]>;
  close(): Promise<void>;
}

export interface Intake {
  readonly name: string;
  /** `site` is the origin the fixtures are served from. */
  open(site: string): Promise<IntakeSession>;
}

export const VIEWPORT = { width: 1280, height: 720 } as const;
export const TEST_ID_ATTRIBUTE = 'data-testid';
/** The cap both engines read at (`MAX_OBSERVED_NODES` in each), so a page past it is cut the same way on every intake. */
export const NODE_BUDGET = 3_000;
export const READ_TIMEOUT_MS = 30_000;
