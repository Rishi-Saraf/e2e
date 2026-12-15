/**
 * What of an observation is compared, and how. An observation is split in
 * two: its `semantics`, which must be the same on every host and are diffed
 * between engines, and its `boxes`, which belong to one engine on one
 * platform and are only ever compared with that engine's own earlier read.
 *
 * Every normalization, with the reason it does not hide a difference in what
 * a reader says about a page:
 *
 * 1. The fixture server's origin becomes `http://fixtures`. It listens on a
 *    free port, so the absolute `href` a link reads changes with every run.
 * 2. A box (`rect`, `origin`, a frame's `frameInset`) is `"box"` in the
 *    semantics and its numbers go to `boxes`. Whether a node has a box is the
 *    reader's decision. The numbers are the layout engine's: they follow the
 *    host's fonts (macOS and the Linux of CI lay text out differently), the
 *    browser (Firefox and Chromium disagree on nearly every text box), and the
 *    engine's launch (on one Chromium build Playwright's page falls back to
 *    `Times` and the bidi engine's to `Times New Roman`, which moves 116 of
 *    the 402 boxes by up to a few pixels).
 * 3. A tree node's `ref` is dropped. Its id is a number the read stamped from
 *    a seed the session counts up, or the root's minted id; the tree's shape
 *    is kept by each node's depth instead. Raw nodes carry no id: the reader
 *    answers ids in a list of their own, which is not compared.
 *
 * Nothing is rounded: a page read twice on one engine gives the same numbers,
 * which the suite checks on every run.
 */

import type { SemanticNode } from '@e2e-dev/core/engine';
import type { Observation, RawNode } from './intake.ts';

/** A value as JSON holds it. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

/** One node of the semantics: a raw node, or a tree node with its `depth`. */
export type Entry = Readonly<Record<string, Json>>;

/** A node's boxes, under the node's label so a changed line names its node. */
export type Boxes = Readonly<Record<string, Json>>;

export interface Semantics {
  readonly documents: readonly (readonly Entry[])[];
  readonly tree: readonly Entry[];
}

export interface Normalized {
  readonly semantics: Semantics;
  readonly boxes: { readonly documents: readonly (readonly Boxes[])[]; readonly tree: readonly Boxes[] };
}

const FIXTURE_ORIGIN = 'http://fixtures';
const BOX_FIELDS = ['rect', 'origin', 'frameInset'] as const;

/** `role "name"`, how a node is named wherever one is listed. */
export function labelOf(node: { readonly role?: unknown; readonly name?: unknown }): string {
  return `${typeof node.role === 'string' ? node.role : 'none'} ${JSON.stringify(typeof node.name === 'string' ? node.name : '')}`;
}

function split(node: Entry): { entry: Entry; boxes: Boxes } {
  const entry: Record<string, Json> = { ...node };
  const boxes: Record<string, Json> = { node: labelOf(node) };
  for (const field of BOX_FIELDS) {
    const box = node[field];
    if (box === undefined || box === null) continue;
    entry[field] = 'box';
    boxes[field] = box;
  }
  return { entry, boxes };
}

function flatten(node: SemanticNode, depth: number, into: Entry[]): Entry[] {
  const { ref: _ref, children, ...rest } = node;
  into.push({ depth, ...(rest as Record<string, Json>) });
  for (const child of children ?? []) flatten(child, depth + 1, into);
  return into;
}

export function normalize(observation: Observation, origin: string): Normalized {
  const { documents, tree } = JSON.parse(JSON.stringify(observation).replaceAll(origin, FIXTURE_ORIGIN)) as { documents: RawNode[][]; tree: SemanticNode };
  const raw = documents.map((nodes) => nodes.map((node) => split(node as Entry)));
  const flat = flatten(tree, 0, []).map(split);
  return {
    semantics: { documents: raw.map((nodes) => nodes.map(({ entry }) => entry)), tree: flat.map(({ entry }) => entry) },
    boxes: { documents: raw.map((nodes) => nodes.map(({ boxes }) => boxes)), tree: flat.map(({ boxes }) => boxes) },
  };
}

interface Page {
  readonly documents: readonly (readonly Json[])[];
  readonly tree: readonly Json[];
}

/** A golden file's text: one node per line, so a changed node is one changed line. */
export function serialize(value: Page): string {
  const lines = (nodes: readonly Json[], indent: string): string => nodes.map((node) => `${indent}${JSON.stringify(node)}`).join(',\n');
  const documents = value.documents.map((nodes) => `    [\n${lines(nodes, '      ')}\n    ]`).join(',\n');
  return `{\n  "documents": [\n${documents}\n  ],\n  "tree": [\n${lines(value.tree, '    ')}\n  ]\n}\n`;
}

/** The same, for a file that holds every page under its name. */
export function serializePages(pages: ReadonlyMap<string, Page>): string {
  return `{\n${[...pages].map(([name, page]) => `${JSON.stringify(name)}: ${serialize(page).trimEnd()}`).join(',\n')}\n}\n`;
}
