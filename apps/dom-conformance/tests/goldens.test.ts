/**
 * Golden observations: every fixture page read through each engine's intake.
 *
 * - `goldens/<page>.json` is the reference intake's semantics of a page, the
 *   raw nodes its reader answered and the tree its projection built. A run
 *   fails on any change to them.
 * - `expected/<intake>.txt` lists how another intake's semantics differ from
 *   the reference's, one difference per line with the reason it is there. A
 *   run fails on a difference the file does not list and on a listed one
 *   that no longer happens.
 * - `boxes/<platform>/<intake>.json` is every box an intake read, compared
 *   only on the platform it was written on (see `src/normalize.ts`).
 * - `expected/<intake>.locators.txt` lists the locator queries from
 *   `src/queries.ts` where another intake returns different nodes or order
 *   than the reference, checked the same way as the expected files.
 *
 * `E2E_DOM_GOLDENS_UPDATE=1` rewrites all four from the run; a new line of
 * an expected file is marked `TODO` and fails until someone writes its
 * reason. `E2E_DOM_INTAKES=web,bidi-chromium` runs only the intakes named,
 * and the reference always.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diffExpectations, readExpectations, TODO_REASON, writeExpectations } from '../../../packages/web/tests/crosscheck/expectations.ts';
import { compare, type Difference } from '../src/compare.ts';
import { PAGES } from '../src/fixtures.ts';
import type { IntakeSession, Observation } from '../src/intake.ts';
import { INTAKES } from '../src/intakes.ts';
import { labelOf, normalize, serialize, serializePages, type Normalized } from '../src/normalize.ts';
import { queriesOf } from '../src/queries.ts';
import { serveFixtures, type FixtureServer } from '../src/server.ts';

const ROOT = path.join(import.meta.dirname, '..');
const UPDATE = process.env['E2E_DOM_GOLDENS_UPDATE'] === '1';
const SELECTED = process.env['E2E_DOM_INTAKES']?.split(',');
const REFERENCE = INTAKES[0];
const unknownIntakes = SELECTED?.filter((name) => !INTAKES.some((intake) => intake.name === name)) ?? [];
// A misspelt name would run the reference alone and pass having compared nothing.
if (unknownIntakes.length > 0) throw new Error(`E2E_DOM_INTAKES names no intake: ${unknownIntakes.join(', ')}. The intakes are ${INTAKES.map((intake) => intake.name).join(', ')}.`);
const HINT = 'rerun with E2E_DOM_GOLDENS_UPDATE=1 and review the diff';

const slug = (name: string): string => name.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').replaceAll(/^-|-$/g, '');
const goldenFile = (page: string): string => path.join(ROOT, 'goldens', `${slug(page)}.json`);
const boxesFile = (intake: string): string => path.join(ROOT, 'boxes', process.platform, `${intake}.json`);
const expectedFile = (intake: string): string => path.join(ROOT, 'expected', `${intake}.txt`);
const locatorsFile = (intake: string): string => path.join(ROOT, 'expected', `${intake}.locators.txt`);

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** One difference as a line of an expected file, without its reason. */
function keyOf(page: string, intake: string, difference: Difference, count: number): string {
  return [
    page,
    `${difference.scope} ${difference.field}`,
    count === 1 ? difference.node : `${difference.node} (${count} nodes)`,
    `under ${difference.under}`,
    `${REFERENCE.name} ${difference.reference}`,
    `${intake} ${difference.other}`,
  ].join(' | ').replaceAll('\n', ' ');
}

/** Fails if `file` has stale entries or misses differences seen in this run, or rewrites `file` when updating. */
function checkExpected(file: string, header: string, seen: ReadonlySet<string>, pages: ReadonlySet<string>): void {
  const expected = existsSync(file) ? readExpectations(file) : new Map<string, string>();
  // A page taken out of the fixtures never runs, so its lines would never go stale.
  const orphaned = [...expected.keys()].filter((key) => !PAGES.some((page) => key.startsWith(`${page.name} | `)));
  if (UPDATE) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeExpectations(file, header, new Map([...expected].filter(([key]) => !orphaned.includes(key))), seen, pages);
    return;
  }
  const { unexpected, stale } = diffExpectations(expected, seen, pages);
  const todo = [...expected].filter(([, reason]) => reason === TODO_REASON).map(([key]) => key);
  expect({ unexpected, stale, orphaned, todo }, `${HINT} of ${path.relative(ROOT, file)}`).toEqual({ unexpected: [], stale: [], orphaned: [], todo: [] });
}

let server: FixtureServer;
/** What the reference read, by page, for the intakes after it. */
const reference = new Map<string, Normalized>();
/** Reference locator matches by page, in the order `queriesOf` returns them. */
const referenceMatches = new Map<string, readonly string[]>();

beforeAll(async () => {
  server = await serveFixtures(PAGES);
});

afterAll(async () => {
  await server?.close();
});

it('keeps a golden file for a fixture page only', () => {
  const files = existsSync(path.join(ROOT, 'goldens')) ? readdirSync(path.join(ROOT, 'goldens')) : [];
  const wanted = new Set(PAGES.map((page) => `${slug(page.name)}.json`));
  expect(files.filter((file) => !wanted.has(file)), 'delete the golden files of pages the fixtures no longer hold').toEqual([]);
});

for (const intake of INTAKES) {
  // The reference always runs: every other intake is compared with what it read in this run.
  describe.skipIf(intake !== REFERENCE && SELECTED !== undefined && !SELECTED.includes(intake.name))(intake.name, () => {
    let session: IntakeSession;
    const read = new Map<string, Normalized>();
    const seen = new Set<string>();
    const pages = new Set<string>();
    const located = new Set<string>();
    const locatedPages = new Set<string>();

    beforeAll(async () => {
      session = await intake.open(server.origin);
    });

    afterAll(async () => {
      await session?.close();
    });

    for (const [index, page] of PAGES.entries()) {
      it(page.name, async () => {
        const observe = async (): Promise<Observation> => {
          const observation = await session.read(server.urlOf(index));
          // Each intake listens for the engine's read at a private seam; a renamed call would otherwise look like a reader that answers nothing.
          if (observation.documents.length === 0) throw new Error(`the ${intake.name} intake saw no document of the read: it no longer listens where the engine reads`);
          return observation;
        };
        const first = normalize(await observe(), server.origin);
        const again = normalize(await observe(), server.origin);
        expect(again, 'the page read differently the second time it loaded').toEqual(first);
        read.set(page.name, first);
        if (intake === REFERENCE) {
          reference.set(page.name, first);
          const text = serialize(first.semantics);
          if (UPDATE) write(goldenFile(page.name), text);
          else expect(text, `${HINT} of goldens/${slug(page.name)}.json`).toBe(existsSync(goldenFile(page.name)) ? readFileSync(goldenFile(page.name), 'utf8') : '');
          return;
        }
        const counts = new Map<string, number>();
        const golden = reference.get(page.name);
        if (golden === undefined) throw new Error(`${REFERENCE.name} has no read of this page to compare with: its own test of the page failed or did not run`);
        const differences = compare(golden.semantics, first.semantics);
        const sameNode = (difference: Difference): string => keyOf(page.name, intake.name, difference, 1);
        for (const difference of differences) counts.set(sameNode(difference), (counts.get(sameNode(difference)) ?? 0) + 1);
        for (const difference of differences) seen.add(keyOf(page.name, intake.name, difference, counts.get(sameNode(difference))!));
        pages.add(page.name);
      });
    }

    for (const [index, page] of PAGES.entries()) {
      it(`locators on ${page.name}`, async () => {
        const golden = reference.get(page.name);
        if (golden === undefined) throw new Error(`${REFERENCE.name} has no read of this page to make its queries of: its own test of the page failed or did not run`);
        const queries = queriesOf(golden.semantics, page.labels ?? []);
        const resolved = await session.locate(server.urlOf(index), queries.map(({ expression }) => expression));
        const own = read.get(page.name);
        if (own === undefined) throw new Error(`${intake.name} has no read of this page to place its matches in: its own test of the page failed`);
        // Keep the engine's match order because `first()` and `nth()` depend on it. A node with the same role and name as another is told apart by its
        // test id, else by its place among them in the engine's own tree, found by its box: one engine reads a page's boxes the same every time.
        const identify = (node: SemanticNode): string => {
          if (node.testId !== undefined) return `${labelOf(node)} #${node.testId}`;
          const twins = own.boxes.tree.filter((boxes) => boxes['node'] === labelOf(node));
          if (twins.length < 2) return labelOf(node);
          const at = twins.findIndex((boxes) => JSON.stringify(boxes['rect']) === JSON.stringify(node.rect));
          return `${labelOf(node)} (${at === -1 ? '?' : at + 1} of ${twins.length})`;
        };
        const matches = resolved.map((nodes) => (nodes.length === 0 ? 'no match' : nodes.map(identify).join(', ')));
        if (intake === REFERENCE) {
          referenceMatches.set(page.name, matches);
          return;
        }
        const ours = referenceMatches.get(page.name);
        if (ours === undefined) throw new Error(`${REFERENCE.name} has no matches of this page to compare with: its own test of the page failed or did not run`);
        for (const [at, query] of queries.entries()) {
          if (matches[at] !== ours[at]) located.add([page.name, query.call, `${REFERENCE.name} ${ours[at]}`, `${intake.name} ${matches[at]}`].join(' | ').replaceAll('\n', ' '));
        }
        locatedPages.add(page.name);
      });
    }

    it.skipIf(intake === REFERENCE)(`differs from ${REFERENCE.name} only as expected/${intake.name}.txt lists`, () => {
      const header = [
        `# How ${intake.name} reads the fixture pages differently from ${REFERENCE.name}, one difference per line:`,
        `# page | raw or tree, and the field | role "name" | under its parent | ${REFERENCE.name} <value> | ${intake.name} <value> | reason`,
        '# Generated by E2E_DOM_GOLDENS_UPDATE=1; edit only the reasons. See tests/goldens.test.ts.',
      ].join('\n');
      checkExpected(expectedFile(intake.name), header, seen, pages);
    });

    it.skipIf(intake === REFERENCE)(`matches ${REFERENCE.name} locators except as listed in expected/${intake.name}.locators.txt`, () => {
      const header = [
        `# The locator queries ${intake.name} resolves to other nodes than ${REFERENCE.name} on the fixture pages, one query per line:`,
        `# page | query | ${REFERENCE.name} <matches> | ${intake.name} <matches> | reason`,
        '# Generated by E2E_DOM_GOLDENS_UPDATE=1; edit only the reasons. See tests/goldens.test.ts.',
      ].join('\n');
      checkExpected(locatorsFile(intake.name), header, located, locatedPages);
    });

    it(`reads the boxes of boxes/${process.platform}/${intake.name}.json`, (context) => {
      const text = serializePages(new Map([...read].map(([page, normalized]) => [page, normalized.boxes])));
      const file = boxesFile(intake.name);
      if (UPDATE) write(file, text);
      // Boxes follow the host's fonts: a platform nobody recorded has none to compare with.
      else if (!existsSync(file)) context.skip();
      else expect(text, `${HINT} of boxes/${process.platform}/${intake.name}.json`).toBe(readFileSync(file, 'utf8'));
    });
  });
}
