/**
 * A large screen folded to what a coding agent needs to see to act.
 *
 * A desktop app's screen can list over a thousand nodes (a file panel's
 * rows, a table's cells), and a coding agent's every later turn sends the
 * listing again with the conversation. Folding keeps the listing small and
 * leaves the rest to code, which reads anything it needs
 * (`allTextContents()`, `count()`, `screen.tree()`):
 *
 * - A node the app reports hidden (scrolled out, collapsed) is counted, not
 *   listed, with what is under it.
 * - A run of more than `FOLD_RUN` siblings of one role keeps its first
 *   `FOLD_HEAD` and its last `FOLD_TAIL`, and one line counts the rest. A
 *   member that holds the focus or a selection survives the fold, since the
 *   whole screen is the only place focus shows (diffs leave it out): the
 *   stretches on either side of it fold on their own. A state on more than
 *   `MAX_MARKED` visible nodes marks nothing (the desktop engine can report every
 *   cell of a focused outline focused), so it keeps nothing listed.
 * - A run of controls folds only past `FOLD_CONTROL_RUN`: each control is
 *   something to act on, and a keypad folded at twelve hides the keys.
 * - A run of compact navigation items (`treeitem` or `listitem` inside a
 *   `navigation`/`complementary` landmark or a root desktop `window`, with no
 *   feed content roles in `listitem` runs) with distinct visible labels folds
 *   only past `FOLD_NAV_RUN` while the listing's shared `MAX_NAV_RUN_LINES`
 *   budget lasts, so medium-sized sidebars stay readable without hiding
 *   navigation destinations or crowding out trailing controls, while multi-cell
 *   outline rows, web/mobile content lists, and huge lists still fold at
 *   `FOLD_RUN`.
 * - The whole listing stops at `MAX_LINES` lines or `MAX_CHARS` characters,
 *   with a line that counts the lines left out.
 *
 * Folding changes only what is shown. Node ids, the diffs later screens are
 * compared by, and locators read the whole listing. The structure is read off
 * the indentation, which `formatNode` caps at a depth: nodes past it read as
 * siblings of each other, so a run there can fold across levels.
 */

/** A run of siblings of one role longer than this is folded. */
const FOLD_RUN = 12;
/** A run of controls is folded only past this. */
const FOLD_CONTROL_RUN = 60;
/** A run of compact, distinctly labeled navigation items (`treeitem`, `listitem`) folds only past this. */
const FOLD_NAV_RUN = 30;
/** Most visible lines a single item in an unfolded compact navigation run may occupy. */
const MAX_NAV_ITEM_LINES = 5;
/** Most visible lines a whole compact navigation run may occupy without folding. */
const MAX_NAV_RUN_LINES = 120;
/** The roles of controls, which fold only in far longer runs. `key` is a key of the iOS soft keyboard, as the mobile engine lists it. */
const CONTROLS: ReadonlySet<string> = new Set([
  'button', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'disclosure', 'menubutton', 'colorwell', 'incrementor', 'key',
]);
/** Navigation item roles kept whole in medium-sized sidebars when each item is compact and distinctly labeled. */
const NAV_ITEMS: ReadonlySet<string> = new Set(['treeitem', 'listitem']);
/** Landmark roles whose compact `listitem` descendants represent navigation rather than a content feed. */
const NAV_LANDMARKS: ReadonlySet<string> = new Set(['navigation', 'complementary']);
/** Descendant roles that mark a `listitem` as a feed/card entry rather than a compact navigation destination. */
const CONTENT_FEED_ROLES: ReadonlySet<string> = new Set(['heading', 'paragraph', 'article']);
/** How many nodes of a folded run are listed at its start. */
const FOLD_HEAD = 6;
/** How many nodes of a folded run are listed at its end. */
const FOLD_TAIL = 2;
/** The most lines a folded listing has, its notes included. */
const MAX_LINES = 250;
/** The most characters a folded listing has: a line holds up to a few hundred characters of text. */
const MAX_CHARS = 24_000;

/** A node line: indent, id, and the token after the id, which is the role unless the node has none. */
const NODE_LINE = /^( *)#(\S+)(?: (\S+))?/;
/** The states bracket, always a line's last token. */
const STATES = /\[([^\]]*)\]$/;
/** A rendered developer identifier (`testid="..."`), excluded when judging whether navigation items carry distinct visible labels. */
const TEST_ID = /\btestid="(?:[^"\\]|\\.)*"/g;
/** A rendered column annotation (`column="..."`), identifying a tabular data cell inside an outline row. */
const COLUMN_ATTR = /\bcolumn="(?:[^"\\]|\\.)*"/;
/** Descendant roles that represent tabular data cells when repeated inside a `treeitem`. */
const DATA_CELL_ROLES: ReadonlySet<string> = new Set(['cell', 'textbox']);
/** States that keep a node of a folded run listed: where typing goes, and what the app has chosen. */
const MARKED_STATES: readonly string[] = ['focused', 'selected'];
/** A marking state carried by more visible nodes than this picks out none of them. */
const MAX_MARKED = 3;

interface ListedNode {
  readonly depth: number;
  readonly role: string;
  readonly line: string;
  readonly hidden: boolean;
  /** The marking states the node itself carries. */
  readonly marks: readonly string[];
  readonly children: ListedNode[];
}

/** What `foldListing` returns: the text to show, how many of the listing's nodes it shows, and whether the listing it was given passes the limits. */
export interface FoldedListing {
  readonly text: string;
  readonly shown: number;
  readonly total: number;
  readonly overLimit: boolean;
}

/**
 * The role a node line names: the token after the id, unless that token is
 * the name, a field, or the states (a role-less text holder lists none).
 */
function roleOf(token: string | undefined): string {
  if (token === undefined || token.startsWith('"') || token.startsWith('[') || token.includes('=')) return '';
  return token;
}

/** The node lines as a forest, and the lines that name no node (the truncation markers), in order. */
function parseListing(text: string): { readonly roots: ListedNode[]; readonly notes: string[] } {
  const roots: ListedNode[] = [];
  const notes: string[] = [];
  const stack: ListedNode[] = [];
  for (const line of text.split('\n')) {
    const match = NODE_LINE.exec(line);
    if (match === null) {
      if (line.trim() !== '') notes.push(line);
      continue;
    }
    const states = STATES.exec(line)?.[1]?.split(' ') ?? [];
    const node: ListedNode = {
      depth: match[1]?.length ?? 0,
      role: roleOf(match[3]),
      line,
      hidden: states.includes('hidden'),
      marks: MARKED_STATES.filter((state) => states.includes(state)),
      children: [],
    };
    while (stack.length > 0 && (stack.at(-1)?.depth ?? 0) >= node.depth) stack.pop();
    const parent = stack.at(-1);
    if (parent === undefined) roots.push(node);
    else parent.children.push(node);
    stack.push(node);
  }
  return { roots, notes };
}

/** The node and every node under it. */
function subtreeSize(node: ListedNode): number {
  let size = 1;
  for (const child of node.children) size += subtreeSize(child);
  return size;
}

/** How many lines a node renders after hidden descendants collapse into one summary line per parent. */
function visibleSubtreeSize(node: ListedNode): number {
  if (node.hidden) return 0;
  let size = 1;
  let hasHidden = false;
  for (const child of node.children) {
    if (child.hidden) hasHidden = true;
    else size += visibleSubtreeSize(child);
  }
  return size + (hasHidden ? 1 : 0);
}

/** Visible lines of a node without ids, developer testids, or states, to distinguish labeled navigation items from identical placeholders. */
function visibleSignature(node: ListedNode): string {
  const parts: string[] = [];
  const collect = (current: ListedNode): void => {
    if (current.hidden) return;
    parts.push(current.line.replace(/^\s*#\S+\s*/, '').replace(TEST_ID, '').replace(STATES, '').replace(/\s+/g, ' ').trim());
    for (const child of current.children) collect(child);
  };
  collect(node);
  return parts.join('\n');
}

/** Whether a visible subtree contains content-feed roles (`heading`, `paragraph`, `article`). */
function hasContentFeedRole(node: ListedNode): boolean {
  if (node.hidden) return false;
  return CONTENT_FEED_ROLES.has(node.role) || node.children.some(hasContentFeedRole);
}

/** Whether a `treeitem` carries multiple data cells (such as a 4-column file or job outline), not a single-label navigation item. */
function isMultiColumnRow(node: ListedNode): boolean {
  let cells = 0;
  const count = (current: ListedNode): boolean => {
    for (const child of current.children) {
      if (child.hidden) continue;
      if (COLUMN_ATTR.test(child.line) || DATA_CELL_ROLES.has(child.role)) {
        cells += 1;
        if (cells >= 2) return true;
        continue;
      }
      if (count(child)) return true;
    }
    return false;
  };
  return count(node);
}

/** Run length above which a sibling run of `role` folds, and how many lines of the shared navigation budget an unfolded run spends. */
function foldThreshold(
  role: string,
  run: readonly ListedNode[],
  inNavLandmark: boolean,
  inDesktopWindow: boolean,
  remainingNavLines: number,
): { readonly limit: number; readonly navLines: number } {
  if (CONTROLS.has(role)) return { limit: FOLD_CONTROL_RUN, navLines: 0 };
  if (!NAV_ITEMS.has(role) || run.length <= FOLD_RUN || run.length > FOLD_NAV_RUN) return { limit: FOLD_RUN, navLines: 0 };
  if (!inNavLandmark && !inDesktopWindow) return { limit: FOLD_RUN, navLines: 0 };
  if (role === 'listitem' && run.some(hasContentFeedRole)) return { limit: FOLD_RUN, navLines: 0 };
  if (role === 'treeitem' && run.some(isMultiColumnRow)) return { limit: FOLD_RUN, navLines: 0 };
  let totalLines = 0;
  const signatures = new Set<string>();
  for (const node of run) {
    const lines = visibleSubtreeSize(node);
    if (lines > MAX_NAV_ITEM_LINES) return { limit: FOLD_RUN, navLines: 0 };
    totalLines += lines;
    if (totalLines > remainingNavLines) return { limit: FOLD_RUN, navLines: 0 };
    signatures.add(visibleSignature(node));
  }
  return signatures.size > run.length / 2 ? { limit: FOLD_NAV_RUN, navLines: totalLines } : { limit: FOLD_RUN, navLines: 0 };
}

/** Whether the node or a shown node under it carries one of `marks`. */
function holdsMark(node: ListedNode, marks: ReadonlySet<string>): boolean {
  return node.marks.some((mark) => marks.has(mark)) || node.children.some((child) => !child.hidden && holdsMark(child, marks));
}

/** The marking states few enough visible nodes carry to pick them out. */
function markingStates(roots: readonly ListedNode[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  const count = (node: ListedNode): void => {
    if (node.hidden) return;
    for (const mark of node.marks) counts.set(mark, (counts.get(mark) ?? 0) + 1);
    for (const child of node.children) count(child);
  };
  for (const root of roots) count(root);
  return new Set([...counts].filter(([, carried]) => carried <= MAX_MARKED).map(([mark]) => mark));
}

function plural(count: number, word: string): string {
  return `${String(count)} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * The listing folded: hidden nodes counted, long runs of siblings cut to
 * their ends, and the whole capped. Lines that name no node (a truncation
 * marker) stay at the end.
 */
export function foldListing(text: string): FoldedListing {
  const { roots, notes } = parseListing(text);
  const marks = markingStates(roots);
  const out: { readonly line: string; readonly node: boolean }[] = [];
  let remainingNavLines = MAX_NAV_RUN_LINES;
  const pad = (depth: number): string => ' '.repeat(depth);
  /** Siblings at `depth`: the shown ones with their long runs cut, then a count of the hidden ones. */
  const renderSiblings = (siblings: readonly ListedNode[], depth: number, inNavLandmark: boolean, inDesktopWindow: boolean): void => {
    const shown = siblings.filter((sibling) => !sibling.hidden);
    let index = 0;
    while (index < shown.length) {
      const role = shown[index]?.role ?? '';
      let end = index;
      while (end < shown.length && shown[end]?.role === role) end += 1;
      const run = shown.slice(index, end);
      const { limit, navLines } = foldThreshold(role, run, inNavLandmark, inDesktopWindow, remainingNavLines);
      if (run.length > limit) {
        let folded: ListedNode[] = [];
        const flush = (): void => {
          if (folded.length === 0) return;
          const lines = folded.reduce((sum, node) => sum + subtreeSize(node), 0);
          out.push({ line: `${pad(depth)}… ${plural(folded.length, `more ${role === '' ? 'node' : role}`)} like these (${plural(lines, 'line')} folded)`, node: false });
          folded = [];
        };
        run.forEach((node, at) => {
          if (at < FOLD_HEAD || at >= run.length - FOLD_TAIL || holdsMark(node, marks)) {
            flush();
            render(node, inNavLandmark, inDesktopWindow);
          } else {
            folded.push(node);
          }
        });
        flush();
      } else {
        remainingNavLines -= navLines;
        for (const node of run) render(node, inNavLandmark, inDesktopWindow);
      }
      index = end;
    }
    const hidden = siblings.filter((sibling) => sibling.hidden).reduce((sum, sibling) => sum + subtreeSize(sibling), 0);
    if (hidden > 0) out.push({ line: `${pad(depth)}… ${plural(hidden, 'hidden node')} (scrolled out or collapsed)`, node: false });
  };
  const render = (node: ListedNode, inNavLandmark: boolean, inDesktopWindow: boolean): void => {
    out.push({ line: node.line, node: true });
    renderSiblings(
      node.children,
      node.depth + 1,
      inNavLandmark || NAV_LANDMARKS.has(node.role),
      inDesktopWindow || (node.depth === 0 && node.role === 'window'),
    );
  };
  renderSiblings(roots, 0, false, false);
  const total = roots.reduce((sum, root) => sum + subtreeSize(root), 0);
  // The cap line and the notes count toward the limits, so they are taken off the budget first.
  const capLine = (left: number): string => `… ${plural(left, 'more line')} not shown.`;
  const noteChars = notes.reduce((sum, note) => sum + note.length + 1, 0);
  const fits = (lines: number, chars: number): boolean => lines + notes.length <= MAX_LINES && chars + noteChars <= MAX_CHARS;
  let kept = 0;
  let chars = 0;
  while (kept < out.length && fits(kept + 1, chars + (out[kept]?.line.length ?? 0) + 1)) {
    chars += (out[kept]?.line.length ?? 0) + 1;
    kept += 1;
  }
  if (kept < out.length) {
    while (kept > 0 && !fits(kept + 1, chars + capLine(out.length - kept).length + 1)) {
      kept -= 1;
      chars -= (out[kept]?.line.length ?? 0) + 1;
    }
  }
  const listed = out.slice(0, kept);
  const lines = listed.map((entry) => entry.line);
  if (kept < out.length) lines.push(capLine(out.length - kept));
  return { text: [...lines, ...notes].join('\n'), shown: listed.filter((entry) => entry.node).length, total, overLimit: text.split('\n').length > MAX_LINES || text.length > MAX_CHARS };
}
