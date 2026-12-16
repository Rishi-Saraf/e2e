/**
 * The native driver's snapshot tree projected onto the contract's semantic
 * nodes. The driver speaks one closed role and state vocabulary (the one
 * agent-desktop defined, which the engine was first built on); this maps
 * it onto the ARIA names `screen.getByRole` and the agent use on every
 * other engine, so `getByRole('textbox')` means the same field in a
 * browser, on a phone, and in a desktop app.
 */

import { OBSERVED_NAME_LIMIT, type SemanticNode, type ViewportSize } from '@e2e-dev/core/engine';

/** A rectangle in screen points, as the driver reports bounds. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One node of a driver snapshot. */
export interface RawNode {
  readonly ref_id?: string;
  readonly role: string;
  readonly name?: string;
  readonly value?: string;
  readonly description?: string;
  readonly hint?: string;
  /** A heading's level, from the app's `AXHeadingLevel`. */
  readonly level?: number;
  readonly placeholder?: string;
  readonly native_id?: { readonly kind: string; readonly value: string };
  readonly states?: readonly string[];
  readonly available_actions?: readonly string[];
  /** The axes a node offered `Scroll` scrolls along; the driver sends them whenever it offers `Scroll`. */
  readonly scroll_axes?: readonly string[];
  readonly bounds?: Rect;
  readonly subtree_truncated?: boolean;
  /** How many children the element has, when the read stopped at the depth limit and listed none of them. */
  readonly children_count?: number;
  /** How many children of a long list the read left out because each lies wholly out of view, so none is drawn. */
  readonly elided?: number;
  readonly children?: readonly RawNode[];
}

/** The `data` of a driver `snapshot`. */
export interface RawSnapshot {
  readonly app?: string;
  readonly snapshot_id: string;
  readonly complete?: boolean;
  /** The deadline stopped the read, as opposed to a stall or a limit. */
  readonly timed_out?: boolean;
  /** The app did not answer for the window itself: the tree is a bare window, no window read yet. */
  readonly root_unread?: boolean;
  readonly truncated?: boolean;
  readonly tree: RawNode;
  /** The window read; absent from a read of the app's status items. */
  readonly window?: { readonly id: string; readonly title?: string };
}

/** The longest accessible name a node carries as its `label` attribute, far past any control's. */
const MAX_LABEL_CHARS = 1_000;

/** The observation root's id: one window, the same id across observations, as the contract requires. */
export const ROOT_ID = 'root';

/** What an action needs to know about a node, kept beside the node the harness sees. */
export interface NodeBinding {
  readonly id: string;
  /** The driver's snapshot-qualified ref (`@s8f3k2p9:e3`); absent for a node it gives none, such as static text. */
  readonly ref?: string;
  readonly role?: string;
  readonly name?: string;
  readonly states: SemanticNode['states'];
  /** The actions the driver says the element takes (`Click`, `SetValue`, `Expand`, ...). */
  readonly actions: readonly string[];
  /** The window the snapshot read the node in. */
  readonly windowId?: string;
  /** The node's box in the window, which finds it again where its id cannot (a look-alike's). */
  readonly rect?: Rect;
  /** Whether the id comes from the node's identity and every ancestor's, and so names it in the next snapshot too; a look-alike's, or one inside a look-alike, is new in every snapshot. */
  readonly stable: boolean;
  /**
   * How many look-alikes the node and each of its ancestors have among their
   * siblings, root first (`/1/2/1`): a look-alike found again by its role and
   * place is the same one only if no twin around it came or went.
   */
  readonly likeness: string;
  /** The developer id (`AXIdentifier`), which a look-alike found again by its place must still carry. */
  readonly testId?: string;
  /** Read with `-i`, whose ids and look-alike counts a check of the same control must read the same way to compare. */
  readonly interactive: boolean;
  /** Read with the out-of-view items of long lists listed (a locator's read), which a check of the same control must read the same way to compare. */
  readonly offscreenItems: boolean;
  /**
   * Hidden only because a scroll area holds it out of view, which a scroll into view can undo; one in a minimized
   * window, under a hidden ancestor, or with no size stays hidden whatever scrolls.
   */
  readonly scrolledOut?: true;
}

/** A snapshot as the engine keeps it: the tree the harness sees, and a binding for every node in it. */
export interface ProjectedScreen {
  readonly root: SemanticNode;
  readonly bindings: ReadonlyMap<string, NodeBinding>;
  /** The window, in screen points: the viewport every node's rect is measured from. */
  readonly window: Rect;
  readonly viewport: ViewportSize;
  /** Rects of the secure fields, in the viewport's points, for masking. Undefined when a secure field has no bounds to mask. */
  readonly secureRects: readonly Rect[] | undefined;
  readonly truncated: boolean;
  /** A long list in the window lists only some of its items: the rest lie out of view, so the read still holds everything the window shows. */
  readonly elided: boolean;
  /** The read was cut short by its deadline, a stall, or the node budget (`complete: false`, `truncated`), which the next read may not be; a tree cut only at its depth limit is cut the same way every time. */
  readonly cutShort: boolean;
  /** The window as it was read, before the app's status items joined it: a screenshot is of the window alone, so only its own read says whether it can be masked. */
  readonly windowRead?: ProjectedScreen;
  /** The deadline stopped the read: the caller's time ran out before the window was read whole. */
  readonly timedOut: boolean;
  /** The app did not answer for the window itself (`root_unread`). */
  readonly rootUnread: boolean;
  readonly windowId?: string;
  /** Set by the surface: the sheet on the window that held its focus when the window was read (see `sheetKey`). */
  readonly sheet?: string;
  readonly title?: string;
  /** The first scrollable node along each axis, which the observation root's swipe in that direction scrolls. */
  readonly scrollTargets?: { readonly vertical?: string; readonly horizontal?: string };
}

/**
 * ARIA's name for each driver role that has one. A role missing here
 * keeps the driver's own token: it is still one closed vocabulary, just
 * not one a browser shares.
 */
const ROLE_MAP: Readonly<Record<string, string>> = {
  alert: 'alert',
  alertdialog: 'alertdialog',
  application: 'application',
  article: 'article',
  banner: 'banner',
  button: 'button',
  cell: 'cell',
  checkbox: 'checkbox',
  column: 'columnheader',
  combobox: 'combobox',
  complementary: 'complementary',
  contentinfo: 'contentinfo',
  definition: 'definition',
  dialog: 'dialog',
  disclosure: 'button',
  document: 'document',
  form: 'form',
  grid: 'grid',
  group: 'group',
  heading: 'heading',
  image: 'image',
  incrementor: 'spinbutton',
  link: 'link',
  list: 'list',
  listbox: 'listbox',
  log: 'log',
  main: 'main',
  marquee: 'marquee',
  math: 'math',
  menu: 'menu',
  menubar: 'menubar',
  menubutton: 'button',
  menuitem: 'menuitem',
  navigation: 'navigation',
  note: 'note',
  option: 'option',
  outline: 'tree',
  paragraph: 'paragraph',
  popover: 'dialog',
  progressbar: 'progressbar',
  radiobutton: 'radio',
  radiogroup: 'radiogroup',
  region: 'region',
  row: 'row',
  scrollbar: 'scrollbar',
  search: 'search',
  separator: 'separator',
  sheet: 'dialog',
  slider: 'slider',
  statictext: 'text',
  status: 'status',
  switch: 'switch',
  tab: 'tab',
  tablist: 'tablist',
  tabpanel: 'tabpanel',
  table: 'table',
  term: 'term',
  textfield: 'textbox',
  timer: 'timer',
  toolbar: 'toolbar',
  tooltip: 'tooltip',
  treeitem: 'treeitem',
  webarea: 'document',
  window: 'window',
};

/** Roles whose checked state is a fact whenever it is not stated: an unchecked box reports no `checked`. */
const CHECKABLE_ROLES = new Set(['checkbox', 'switch', 'radiobutton']);

/** Roles whose name labels what they hold, so it is never their text. */
const INPUT_ROLES = new Set(['textfield', 'combobox', 'slider', 'incrementor', 'datefield', 'timefield', 'colorwell']);

/** Roles the driver reads text into `value`, which the contract calls `text`. */
const TEXT_ROLES = new Set(['statictext', 'heading']);

/** Roles the driver names by the text inside them when they have no name of their own. */
const CONTENT_ROLES = new Set(['row', 'cell', 'treeitem', 'option', 'listitem']);

/** Raw roles of containers whose rows align cells under `columnheader` nodes. */
const TABLE_ROLES = new Set(['table', 'grid', 'outline', 'tree']);

/** Raw roles of rows whose direct cell children map to enclosing column headers. */
const ROW_ROLES = new Set(['row', 'treeitem']);

/** Raw roles of column header nodes inside a table, grid, or outline. */
const COLUMN_HEADER_ROLES = new Set(['column', 'columnheader']);

/** Raw roles that may sit between a table/outline and its rows without starting a new table. */
const TABLE_WRAPPER_ROLES = new Set(['group', 'rowgroup', 'scrollarea']);

/** Raw roles that are never data cells of a row (nested rows, headers, chrome, wrappers). */
const NON_CELL_ROLES = new Set([
  'row',
  'treeitem',
  'column',
  'columnheader',
  'disclosure',
  'image',
  'scrollbar',
  'splitter',
  'separator',
  'group',
  'table',
  'grid',
  'outline',
  'tree',
]);

/** Raw roles of containers whose non-interactive static text children may be reordered into visual reading order. */
const SUMMARY_GROUP_ROLES = new Set(['group', 'region', 'status']);

/** One column header extracted from a table, grid, or outline. */
interface ColumnHeader {
  readonly name: string | undefined;
  readonly bounds: Rect | undefined;
}

const STATE_NAMES = ['focused', 'disabled', 'secure', 'expanded', 'selected', 'hidden', 'pressed'] as const;

/**
 * A label: a whitespace-only one is no label. Nothing is cut here: `locate`
 * answers single-node reads, which carry the whole value, and the harness
 * cuts what it shows the agent.
 */
function label(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

/** What a text node shows: its value, which the app may name otherwise (a `5` named `Words`). */
function shownText(node: RawNode): string | undefined {
  return label(node.value ?? node.name);
}

/** A control collapsed to no width or height draws nothing. Only a leaf: a container with no box can still hold drawn children, listed or cut off at the depth limit. */
function collapsed(node: RawNode): boolean {
  return node.bounds !== undefined && (node.bounds.width <= 0 || node.bounds.height <= 0) && (node.children ?? []).length === 0 && (node.children_count ?? 0) === 0 && (node.elided ?? 0) === 0;
}

/** Whether a node, and so everything inside it, is off screen by its own account, whatever its ancestors are. */
function concealed(node: RawNode): boolean {
  return node.states?.includes('offscreen') === true || node.states?.includes('hidden') === true || collapsed(node);
}

/**
 * What a row or a cell shows: every text inside it in reading order, joined
 * by spaces, as the driver joins the names of those texts into its name. The
 * two differ when a text inside has a name of its own, and then the name is
 * not text the row shows. A heading with no text of its own gives the text
 * inside it. A row on screen shows only the text inside it that is on screen
 * too, so text scrolled out of it is no visible match through the row; a row
 * that is itself hidden (`hidden`) keeps all of it, which is what a query
 * finds it by to scroll to. `undefined` with no text to show.
 */
function contentText(node: RawNode, hidden: boolean): string | undefined {
  const texts: string[] = [];
  const collect = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (!hidden && concealed(child)) continue;
      const shown = TEXT_ROLES.has(child.role) ? shownText(child) : undefined;
      if (shown === undefined) collect(child);
      else texts.push(shown.trim());
    }
  };
  collect(node);
  return label(texts.join(' '));
}

/** A node the driver reports but nothing reads: a wrapper with no name, value, id, ref, or text of its own. */
function transparent(raw: RawNode): boolean {
  // A secure node is never dropped: its bounds are what a screenshot masks.
  if (raw.ref_id !== undefined || raw.native_id !== undefined || raw.states?.includes('secure') === true) return false;
  if (label(raw.name) !== undefined || label(raw.value) !== undefined) return false;
  return raw.role === 'group' || raw.role === 'unknown' || raw.role === 'layoutitem' || raw.role === 'matte' || raw.role === 'splitter';
}

/**
 * What makes a node the same node in the next snapshot, among its parent's
 * children: its role and its developer id, else its role and name (or, for
 * static text, its text). A field's value is not part of it, so a field
 * keeps its id while it is typed into, and a status with a developer id
 * keeps its id while its text changes. `named` adds the name to the
 * developer id, for siblings a toolkit gives one id (AppKit menu items share
 * `menuItemSelected:`).
 */
function identityOf(node: RawNode, named = false): string {
  const name = node.name ?? (TEXT_ROLES.has(node.role) ? node.value : undefined) ?? '';
  const id = node.native_id?.value;
  // A tagged tuple, so no id or name, whatever characters it holds, can spell another kind's key.
  if (id === undefined) return JSON.stringify(['name', node.role, name]);
  return JSON.stringify(named ? ['id+name', node.role, id, name] : ['id', node.role, id]);
}

/** What `projectSnapshot` takes beside the snapshot and the ids. */
export interface ProjectOptions {
  readonly minimized?: boolean;
  readonly interactive?: boolean;
  readonly offscreenItems?: boolean;
  /** Reorder out-of-order static-text summary groups into visual row reading order (used for observations, never locators). */
  readonly visualSummaryOrder?: boolean;
  readonly origin?: Rect;
  readonly onLookAlike?: (identity: string) => void;
  readonly priorIdOf?: (identity: string) => string | undefined;
}

/**
 * Projects one snapshot. `idFor` turns a node's identity (its parent's id,
 * and its own role and developer id or name) into the id the harness sees:
 * the caller hands out the same id for the same identity across
 * observations, so a control keeps its id for as long as it exists, as the
 * contract asks. A node with a look-alike sibling has no identity
 * (`undefined`) and gets a new id, which no later snapshot gives out again.
 * The window is always `root`.
 * Wrappers nothing reads (anonymous groups) are dropped
 * and their children lifted, so the model reads the controls, not the
 * scaffolding (the driver leaves the window's title-bar buttons out). Every node
 * of a `minimized` window is hidden: accessibility still reads its controls,
 * but nothing of it is on screen. `interactive` marks the bindings of a read
 * the driver pruned (`interactive`), whose tree, and so whose ids and look-alike
 * counts, differ from a whole read's; `offscreenItems` marks those of a read
 * that listed the items of long lists out of view, which an observation leaves
 * out. `onLookAlike` hears each identity a
 * look-alike sibling made shared, for a caller that must retire it, keyed by
 * the id the parent held before (`priorIdOf` looks it up without handing one
 * out), since a read cut short gives that parent a fresh one. `origin` is
 * the point every rect is measured from, where it is not the tree's own
 * root: the window a read of the status items is shown beside.
 */
export function projectSnapshot(
  raw: RawSnapshot,
  idFor: (identity: string | undefined) => string,
  {
    minimized = false,
    interactive = false,
    offscreenItems = false,
    visualSummaryOrder = false,
    origin,
    onLookAlike,
    priorIdOf,
  }: ProjectOptions = {},
): ProjectedScreen {
  const window = origin ?? raw.tree.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  const bindings = new Map<string, NodeBinding>();
  const secureRects: Rect[] = [];
  let unmaskable = false;
  const scrollTargets: { vertical?: string; horizontal?: string } = {};

  // `hiddenAbove`: an ancestor is hidden, a wrapper left out included, so nothing under it is on screen; the resolver reads each node's own state only. `scrolled` when a scroll area is all that hides it, which a scroll into view of the node can undo, else `other`.
  // `prior`: the id the node held before, which a cut gave it a fresh one in place of; look-alikes under it are reported against that id, which their identities are kept under.
  const project = (
    node: RawNode,
    id: string,
    stable: boolean,
    likeness: string,
    hiddenAbove: false | 'scrolled' | 'other',
    prior: string | undefined,
    activeColumns: readonly ColumnHeader[] = [],
    assignedColumn?: string,
  ): SemanticNode => {
    const rawStates = new Set(node.states ?? []);
    const role = ROLE_MAP[node.role] ?? (node.role === 'unknown' ? undefined : node.role);
    const secure = rawStates.has('secure');
    const states: Record<string, boolean> = {};
    for (const state of STATE_NAMES) if (rawStates.has(state)) states[state] = true;
    if (rawStates.has('offscreen') || minimized || hiddenAbove !== false) states.hidden = true;
    // A collapsed control draws nothing, and the driver will not act on it.
    const drawsNothing = id !== ROOT_ID && collapsed(node);
    if (drawsNothing) states.hidden = true;
    const scrolledOut = (rawStates.has('offscreen') || hiddenAbove === 'scrolled') && !minimized && hiddenAbove !== 'other' && !drawsNothing;
    // A mixed checkbox is neither checked nor unchecked: no state, so check() and uncheck() always reach the control.
    if (CHECKABLE_ROLES.has(node.role) && !rawStates.has('indeterminate')) states.checked = rawStates.has('checked') || node.value === '1';
    else if (rawStates.has('checked')) states.checked = true;
    // A status item with a menu says so while the menu is closed too.
    if (rawStates.has('collapsed')) states.expanded = false;
    if (node.role === 'combobox' || node.role === 'disclosure' || node.role === 'menubutton' || node.role === 'treeitem') {
      if (node.available_actions?.includes('Expand') === true || node.available_actions?.includes('Collapse') === true) states.expanded = rawStates.has('expanded');
    }
    // The driver marks a text field whose value cannot be set `readonly`, and offers SetValue on one whose value can. A combo box takes text only when its value can be set; a pop-up menu takes none, which is not read-only, so it gets no state, as on a device.
    const settable = node.available_actions?.includes('SetValue') === true;
    if (node.role === 'textfield' && (settable || rawStates.has('readonly'))) states.readonly = !settable;
    else if (node.role === 'combobox' && settable) states.readonly = false;
    const isText = TEXT_ROLES.has(node.role);
    const name = label(node.name ?? (isText ? node.value : undefined));
    // A control shows its name (a button's title) as its text, as on a device; an input's name is a label, not what it holds.
    const text = isText ? shownText(node) : INPUT_ROLES.has(node.role) ? undefined : ((CONTENT_ROLES.has(node.role) ? contentText(node, states.hidden === true) : undefined) ?? name);
    // A checkbox's value is its state ("0", "1"), already in `checked`; a secure field's is never reported.
    // A snapshot may leave out the value of an empty text field; it is the empty string, as inputValue() reads it, so getByDisplayValue('') finds the field.
    const value = secure || isText || CHECKABLE_ROLES.has(node.role) ? undefined : node.role === 'textfield' ? (node.value ?? '') : node.value;
    const rect = node.bounds === undefined ? undefined : { x: node.bounds.x - window.x, y: node.bounds.y - window.y, width: node.bounds.width, height: node.bounds.height };
    if (secure) {
      // A box with no area masks nothing, so it proves nothing about a field that may still show.
      if (rect === undefined || rect.width <= 0 || rect.height <= 0) unmaskable = true;
      else secureRects.push(rect);
    }
    const attributes: Record<string, string> = {};
    // Under the names a device node uses: the accessible name, and the developer's identifier, which is also the test id. A text's
    // name is its text, which textContent reads, and attributes are not cut as name and text are: a paragraph would ride along whole
    // in every observation, so text, and a name longer than any control's, get no label.
    if (name !== undefined && !secure && !isText && name.length <= MAX_LABEL_CHARS) attributes.label = name;
    if (node.native_id !== undefined) attributes.identifier = node.native_id.value;
    const placeholder = label(node.placeholder);
    if (placeholder !== undefined) attributes.placeholder = placeholder;
    if (assignedColumn !== undefined && assignedColumn !== name && assignedColumn.length <= OBSERVED_NAME_LIMIT) attributes.column = assignedColumn;
    const hint = label(node.hint);
    if (hint !== undefined) attributes.hint = hint;
    const description = label(node.description);
    if (description !== undefined) attributes.description = description;
    if (node.native_id !== undefined) attributes['native-id-kind'] = node.native_id.kind;
    // A swipe on the window scrolls the first node the driver offers Scroll along the swipe's axis, which it scrolls only then and only while visible and enabled: a list with no scroll mechanism, a pane off screen, or a carousel for a swipe down would refuse it.
    if (node.ref_id !== undefined && node.available_actions?.includes('Scroll') === true && states.hidden !== true && states.disabled !== true) {
      const axes = node.scroll_axes ?? [];
      if (scrollTargets.vertical === undefined && axes.includes('vertical')) scrollTargets.vertical = id;
      if (scrollTargets.horizontal === undefined && axes.includes('horizontal')) scrollTargets.horizontal = id;
    }
    bindings.set(id, {
      id,
      ...(node.ref_id === undefined ? {} : { ref: node.ref_id }),
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      states,
      actions: node.available_actions ?? [],
      ...(raw.window === undefined ? {} : { windowId: raw.window.id }),
      ...(rect === undefined ? {} : { rect }),
      stable,
      likeness,
      interactive,
      offscreenItems,
      ...(scrolledOut ? { scrolledOut } : {}),
      ...(node.native_id === undefined || node.native_id.value === '' ? {} : { testId: node.native_id.value }),
    });
    const kept: RawNode[] = [];
    const underHidden = new Map<RawNode, 'scrolled' | 'other'>();
    // Whether a wrapper left out had children the read cut off: its unread children are this node's, and one could be a twin of a listed one.
    let wrapperCut = false;
    const collect = (child: RawNode, throughHidden: false | 'scrolled' | 'other', target: RawNode[]): void => {
      if (transparent(child)) {
        if (childrenCut(child)) wrapperCut = true;
        const hiddenWrapper = throughHidden === 'other' || child.states?.includes('hidden') === true ? 'other' : throughHidden === 'scrolled' || child.states?.includes('offscreen') === true ? 'scrolled' : false;
        const lifted: RawNode[] = [];
        for (const grandchild of child.children ?? []) collect(grandchild, hiddenWrapper, lifted);
        const ordered = visualSummaryOrder && child.role === 'group' ? orderStaticSummaryChildren(lifted) : lifted;
        target.push(...ordered);
      } else {
        target.push(child);
        if (throughHidden !== false) underHidden.set(child, throughHidden);
      }
    };
    for (const child of node.children ?? []) collect(child, false, kept);
    const orderedKept = visualSummaryOrder && SUMMARY_GROUP_ROLES.has(node.role) ? orderStaticSummaryChildren(kept) : kept;
    const tableColumns = TABLE_ROLES.has(node.role) ? extractColumnHeaders(orderedKept) : undefined;
    const rowCells = ROW_ROLES.has(node.role) && activeColumns.length > 0 ? mapRowCells(orderedKept, activeColumns) : undefined;
    const propagatedColumns = tableColumns ?? (TABLE_WRAPPER_ROLES.has(node.role) ? activeColumns : []);
    // A row read without its content (`unread`) has lost the name its content gives it, so it could take the identity
    // another row held while that one was the scrolled-out row: it gets none. It still counts toward its siblings'
    // look-alikes, so a sibling it shares an identity with does not take that identity over while it is unread.
    const unread = (child: RawNode): boolean => child.states?.includes('unread') === true;
    const tally = (named: boolean): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const child of orderedKept) counts.set(identityOf(child, named), (counts.get(identityOf(child, named)) ?? 0) + 1);
      return counts;
    };
    const plain = tally(false);
    const named = tally(true);
    // Siblings sharing a developer id tell themselves apart by name. A
    // look-alike that still matches has no identity: if the first of two
    // "Delete" buttons goes, the second must not take over its id, so each
    // look-alike gets a new id every snapshot.
    // A node whose children the read cut off lists only some of them: one that looks unique may have a twin the read did not reach, so none takes an id.
    const cut = childrenCut(node) || wrapperCut;
    const children = orderedKept.map((child) => {
      const seen = unread(child) ? undefined : plain.get(identityOf(child)) === 1 ? identityOf(child) : named.get(identityOf(child, true)) === 1 ? identityOf(child, true) : undefined;
      const identity = cut ? undefined : seen;
      // An identity two siblings share may pass on to neither, even where their names tell them apart now.
      if (prior !== undefined && (plain.get(identityOf(child)) ?? 0) > 1) onLookAlike?.(`${prior}/${identityOf(child)}`);
      if (prior !== undefined && (named.get(identityOf(child, true)) ?? 0) > 1) onLookAlike?.(`${prior}/${identityOf(child, true)}`);
      // A child's id is built on its parent's: under a look-alike, whose id is new every snapshot, so is the child's, and no identity is kept for it.
      const childStable = stable && identity !== undefined;
      const childId = idFor(childStable ? `${id}/${identity}` : undefined);
      const childPrior = childStable ? childId : prior !== undefined && seen !== undefined ? priorIdOf?.(`${prior}/${seen}`) : undefined;
      const childColumns = ROW_ROLES.has(node.role) && ROW_ROLES.has(child.role) ? activeColumns : propagatedColumns;
      return project(
        child,
        childId,
        childStable,
        `${likeness}/${plain.get(identityOf(child)) ?? 1}`,
        states.hidden === true ? (scrolledOut ? 'scrolled' : 'other') : (underHidden.get(child) ?? false),
        childPrior,
        childColumns,
        rowCells?.get(child),
      );
    });
    return {
      ref: { id, revision: '' },
      ...(role === undefined ? {} : { role }),
      ...(name === undefined ? {} : { name }),
      ...(text === undefined ? {} : { text }),
      ...(value === undefined ? {} : { value }),
      ...(node.native_id === undefined || node.native_id.value === '' ? {} : { testId: node.native_id.value }),
      ...(secure ? { inputPurpose: 'password' as const } : {}),
      ...(Object.keys(states).length === 0 ? {} : { states }),
      ...(node.role === 'heading' ? headingLevel(node) : {}),
      ...(Object.keys(attributes).length === 0 ? {} : { attributes }),
      ...(rect === undefined ? {} : { rect }),
      ...(node.elided === undefined || node.elided <= 0 ? {} : { childrenOutOfView: node.elided }),
      ...(children.length === 0 ? {} : { children }),
    };
  };

  const root = project(raw.tree, ROOT_ID, true, '', false, ROOT_ID);
  const title = label(raw.tree.name) ?? label(raw.window?.title);
  return {
    root,
    bindings,
    window,
    viewport: { width: window.width, height: window.height },
    secureRects: unmaskable ? undefined : secureRects,
    truncated: raw.complete === false || raw.truncated === true || hasTruncatedSubtree(raw.tree),
    elided: hasElided(raw.tree),
    cutShort: raw.complete === false || raw.truncated === true,
    timedOut: raw.timed_out === true,
    rootUnread: raw.root_unread === true,
    ...(raw.window === undefined ? {} : { windowId: raw.window.id }),
    // The window's accessibility root carries its title; the window server's is the app's name without Screen Recording permission.
    ...(title === undefined ? {} : { title }),
    ...(scrollTargets.vertical === undefined && scrollTargets.horizontal === undefined ? {} : { scrollTargets }),
  };
}

/**
 * A window's screen with the app's status items beside it: their `menubar`
 * is the last child of the window, and their nodes keep bindings with no
 * window. A read of either cut short cuts the screen short, and a list
 * either left out items of makes the screen one that did.
 */
export function withStatusItems(screen: ProjectedScreen, items: ProjectedScreen): ProjectedScreen {
  const bindings = new Map(screen.bindings);
  for (const [id, binding] of items.bindings) if (id !== ROOT_ID) bindings.set(id, binding);
  // An open popover can scroll on an axis the window has nothing for: a swipe on the screen then scrolls it.
  const vertical = screen.scrollTargets?.vertical ?? items.scrollTargets?.vertical;
  const horizontal = screen.scrollTargets?.horizontal ?? items.scrollTargets?.horizontal;
  return {
    ...screen,
    ...(vertical === undefined && horizontal === undefined
      ? {}
      : { scrollTargets: { ...(vertical === undefined ? {} : { vertical }), ...(horizontal === undefined ? {} : { horizontal }) } }),
    windowRead: screen,
    root: { ...screen.root, children: [...(screen.root.children ?? []), ...(items.root.children ?? [])] },
    bindings,
    truncated: screen.truncated || items.truncated,
    elided: screen.elided || items.elided,
    cutShort: screen.cutShort || items.cutShort,
    timedOut: screen.timedOut || items.timedOut,
  };
}

/** A heading's level: the one the app reports, else one its description names (`heading level 2`). */
function headingLevel(node: RawNode): { level?: number } {
  if (node.level !== undefined) return { level: node.level };
  const match = /\blevel (\d)\b/i.exec(node.description ?? '');
  return match === null ? {} : { level: Number(match[1]) };
}

/**
 * Whether the read listed only some of a node's children: it cut them off,
 * or left out items of a long list that are out of view. Either way, one
 * that looks unique may have a twin the read did not list.
 */
function childrenCut(node: RawNode): boolean {
  return cutOff(node) || (node.elided ?? 0) > 0;
}

/** Whether the read cut a node's children off: the driver flags the node, or counts more children than it listed at the depth limit. */
function cutOff(node: RawNode): boolean {
  return node.subtree_truncated === true || (node.children_count !== undefined && node.children_count > (node.children?.length ?? 0));
}

/** Whether the read cut off part of the tree, which can hold what the window shows. Items left out of view are not a cut. */
function hasTruncatedSubtree(node: RawNode): boolean {
  return cutOff(node) || (node.children ?? []).some(hasTruncatedSubtree);
}

/** Whether the read left out items of a long list out of view anywhere in the tree. */
function hasElided(node: RawNode): boolean {
  return (node.elided ?? 0) > 0 || (node.children ?? []).some(hasElided);
}

/** Raw roles of containers whose children represent data rows/cells/controls rather than a column header label. */
const HEADER_EXCLUDED_ROLES = new Set([
  'row',
  'treeitem',
  'cell',
  'textfield',
  'combobox',
  'checkbox',
  'switch',
  'radiobutton',
  'table',
  'grid',
  'outline',
  'tree',
]);

/** Whether a node carries horizontal bounds that can be aligned against column headers. */
function hasHorizontalSpan(bounds: Rect | undefined): bounds is Rect {
  return bounds !== undefined && bounds.width > 0;
}

/**
 * Extracts a header control (`columnheader` or `button`) or a single header text
 * leaf from inside a column header node, ignoring data cells, rows, and inputs
 * (macOS `AXColumn` often exposes all data cells in the column as `AXChildren`).
 */
function headerChildLabel(node: RawNode): { readonly name: string; readonly bounds: Rect | undefined } | undefined {
  let singleText: { readonly name: string; readonly bounds: Rect | undefined } | undefined;
  let textCount = 0;
  let hasDataChild = false;

  const visit = (parent: RawNode): { readonly name: string; readonly bounds: Rect | undefined } | undefined => {
    for (const child of parent.children ?? []) {
      if (concealed(child)) continue;
      if (HEADER_EXCLUDED_ROLES.has(child.role)) {
        hasDataChild = true;
        continue;
      }
      if (child.role === 'button' || COLUMN_HEADER_ROLES.has(child.role)) {
        const controlName = normalizeColumnName(label(child.name) ?? contentText(child, false));
        if (controlName !== undefined) {
          return { name: controlName, bounds: hasHorizontalSpan(child.bounds) ? child.bounds : undefined };
        }
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const text = normalizeColumnName(shownText(child));
        if (text !== undefined) {
          textCount += 1;
          if (textCount === 1) {
            singleText = { name: text, bounds: hasHorizontalSpan(child.bounds) ? child.bounds : undefined };
          }
        }
        continue;
      }
      if (child.role === 'group') {
        const nested = visit(child);
        if (nested !== undefined) return nested;
      }
    }
    return undefined;
  };

  const control = visit(node);
  if (control !== undefined) return control;
  return !hasDataChild && textCount === 1 ? singleText : undefined;
}

/** Normalizes a column header label to a single trimmed line within the observed name limit. */
function normalizeColumnName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized === '' || normalized.length > OBSERVED_NAME_LIMIT ? undefined : normalized;
}

/** One extracted column header, keeping unnamed slots in order so positional fallback stays aligned. */
function toColumnHeader(node: RawNode): ColumnHeader {
  const ownName = normalizeColumnName(label(node.name));
  const childHeader = ownName === undefined ? headerChildLabel(node) : undefined;
  const name = ownName ?? childHeader?.name;
  const bounds = !concealed(node) && hasHorizontalSpan(node.bounds) ? node.bounds : childHeader?.bounds;
  return { name, bounds };
}

/** Whether a node or its direct header wrappers contain column header roles (so a header row is not treated as a data row). */
function containsColumnHeaders(node: RawNode): boolean {
  for (const child of node.children ?? []) {
    if (COLUMN_HEADER_ROLES.has(child.role)) return true;
    if ((child.role === 'group' || child.role === 'row') && containsColumnHeaders(child)) return true;
  }
  return false;
}

/** Collects `column`/`columnheader` nodes under a table's header group or header row without crossing into nested tables. */
function collectHeaderNodes(node: RawNode, out: ColumnHeader[]): void {
  for (const child of node.children ?? []) {
    if (COLUMN_HEADER_ROLES.has(child.role)) {
      out.push(toColumnHeader(child));
    } else if (child.role === 'group' || child.role === 'row') {
      collectHeaderNodes(child, out);
    }
  }
}

/** Vertical top edge of the first visible bounded data row (or its direct cells) inside a table/outline. */
function dataRowBoundsSummary(children: readonly RawNode[]): { readonly hasDataRows: boolean; readonly minRowTop: number | undefined } {
  let hasDataRows = false;
  let minRowTop: number | undefined;
  const considerTop = (bounds: Rect | undefined): void => {
    if (bounds === undefined || bounds.height <= 0) return;
    if (minRowTop === undefined || bounds.y < minRowTop) minRowTop = bounds.y;
  };
  for (const child of children) {
    if (!ROW_ROLES.has(child.role) || concealed(child) || containsColumnHeaders(child)) continue;
    hasDataRows = true;
    if (child.bounds !== undefined && child.bounds.height > 0) {
      considerTop(child.bounds);
    } else {
      for (const cell of child.children ?? []) {
        if (!concealed(cell) && !NON_CELL_ROLES.has(cell.role)) considerTop(cell.bounds);
      }
    }
  }
  return { hasDataRows, minRowTop };
}

interface HeaderButton {
  readonly name: string;
  readonly bounds: Rect;
  readonly fromHeaderGroup: boolean;
}

/** Collects visible header button labels (such as AppKit `NSTableHeaderView` sort buttons) above data rows. */
function collectHeaderButtons(children: readonly RawNode[], minRowTop: number | undefined): readonly HeaderButton[] {
  const buttons: HeaderButton[] = [];
  const pushButton = (node: RawNode, fromHeaderGroup: boolean): void => {
    if (node.role !== 'button' || concealed(node) || !hasHorizontalSpan(node.bounds) || node.bounds.height <= 0) return;
    if (minRowTop !== undefined && centerY(node.bounds) >= minRowTop) return;
    const name = normalizeColumnName(label(node.name) ?? contentText(node, false));
    if (name !== undefined) buttons.push({ name, bounds: node.bounds, fromHeaderGroup });
  };
  for (const child of children) {
    if (child.role === 'button') {
      pushButton(child, false);
    } else if (child.role === 'group' && !concealed(child)) {
      const groupChildren = child.children ?? [];
      if (groupChildren.length > 0 && groupChildren.every((entry) => entry.role === 'button' || COLUMN_HEADER_ROLES.has(entry.role))) {
        for (const entry of groupChildren) pushButton(entry, true);
      }
    }
  }
  return buttons;
}

/** Picks a single non-overlapping horizontal header strip of buttons when `AXColumn` leaves were pruned (e.g. interactive mode). */
function headersFromButtons(buttons: readonly HeaderButton[], hasDataRows: boolean, minRowTop: number | undefined): readonly ColumnHeader[] {
  if (!hasDataRows || buttons.length === 0) return [];
  const grouped = buttons.filter((button) => button.fromHeaderGroup);
  const pool = grouped.length > 0 ? grouped : minRowTop !== undefined ? buttons : [];
  if (pool.length === 0) return [];
  // Require at least two buttons for bare sibling buttons so an isolated action button is not mistaken for a header.
  const minCount = grouped.length > 0 ? 1 : 2;
  const rows: HeaderButton[][] = [];
  for (const button of pool.toSorted((a, b) => centerY(a.bounds) - centerY(b.bounds) || a.bounds.x - b.bounds.x)) {
    const existing = rows.find((row) => sameVisualRow(row[0]!.bounds, button.bounds));
    if (existing !== undefined) existing.push(button);
    else rows.push([button]);
  }
  for (const row of rows) {
    if (row.length < minCount) continue;
    const sorted = row.toSorted((a, b) => a.bounds.x - b.bounds.x);
    let disjoint = true;
    for (let index = 1; index < sorted.length; index += 1) {
      const prev = sorted[index - 1]!.bounds;
      const curr = sorted[index]!.bounds;
      if (curr.x < prev.x + prev.width - 2) {
        disjoint = false;
        break;
      }
    }
    if (disjoint) return sorted.map((button) => ({ name: button.name, bounds: button.bounds }));
  }
  return [];
}

/**
 * Extracts ordered column headers from a table, grid, or outline's children
 * (directly, as macOS `AXOutline` lists `AXColumn` at the end, or inside a
 * header `group`/`row`). When `AXColumn` nodes carry bounds without titles,
 * aligns them with visible header buttons (`NSTableHeaderView` sort buttons);
 * when interactive pruning drops unnamed `AXColumn` leaves, derives columns
 * from the surviving header button strip. Returns empty when none carry a
 * usable name.
 */
function extractColumnHeaders(children: readonly RawNode[]): readonly ColumnHeader[] {
  const headers: ColumnHeader[] = [];
  for (const child of children) {
    if (COLUMN_HEADER_ROLES.has(child.role)) {
      headers.push(toColumnHeader(child));
    } else if (child.role === 'group' || child.role === 'row') {
      collectHeaderNodes(child, headers);
    }
  }
  const { hasDataRows, minRowTop } = dataRowBoundsSummary(children);
  if (headers.length === 0) {
    return headersFromButtons(collectHeaderButtons(children, minRowTop), hasDataRows, minRowTop);
  }
  if (headers.some((header) => header.name === undefined && hasHorizontalSpan(header.bounds))) {
    const buttons = collectHeaderButtons(children, minRowTop);
    if (buttons.length > 0) {
      for (let index = 0; index < headers.length; index += 1) {
        const header = headers[index]!;
        if (header.name !== undefined || !hasHorizontalSpan(header.bounds)) continue;
        const left = header.bounds.x;
        const right = left + header.bounds.width;
        const headerBottom = header.bounds.height > 0 ? header.bounds.y + header.bounds.height : undefined;
        let bestFromGroup = false;
        let bestVerticalOverlap = false;
        let bestOverlap = 0;
        let bestName: string | undefined;
        for (const button of buttons) {
          if (headerBottom !== undefined && button.bounds.y >= headerBottom) continue;
          const overlap = Math.min(right, button.bounds.x + button.bounds.width) - Math.max(left, button.bounds.x);
          if (overlap <= 0) continue;
          const verticalOverlap =
            headerBottom !== undefined &&
            Math.min(headerBottom, button.bounds.y + button.bounds.height) - Math.max(header.bounds.y, button.bounds.y) > 0;
          const better =
            bestName === undefined ||
            (button.fromHeaderGroup && !bestFromGroup) ||
            (button.fromHeaderGroup === bestFromGroup && verticalOverlap && !bestVerticalOverlap) ||
            (button.fromHeaderGroup === bestFromGroup && verticalOverlap === bestVerticalOverlap && overlap > bestOverlap);
          if (better) {
            bestFromGroup = button.fromHeaderGroup;
            bestVerticalOverlap = verticalOverlap;
            bestOverlap = overlap;
            bestName = button.name;
          }
        }
        if (bestName !== undefined) headers[index] = { name: bestName, bounds: header.bounds };
      }
    }
  }
  return headers.some((header) => header.name !== undefined) ? headers : [];
}

/**
 * Maps a row or outline item's direct cell children to their column header
 * names: by largest horizontal bounds overlap when both carry positive width,
 * then falling back to column index for cells where at least one side lacks
 * bounds whenever cell count equals header count and geometric matches agree
 * with positional indices.
 */
function mapRowCells(children: readonly RawNode[], columns: readonly ColumnHeader[]): ReadonlyMap<RawNode, string> {
  const matched = new Map<RawNode, string>();
  const candidates = children.filter((child) => !NON_CELL_ROLES.has(child.role));
  if (candidates.length === 0) return matched;

  const matchedColumnIndex = new Map<number, number>();
  if (columns.some((column) => hasHorizontalSpan(column.bounds))) {
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      if (!hasHorizontalSpan(candidate.bounds)) continue;
      const left = candidate.bounds.x;
      const right = left + candidate.bounds.width;
      let bestOverlap = 0;
      let bestColumnIndex: number | undefined;
      for (let colIndex = 0; colIndex < columns.length; colIndex += 1) {
        const column = columns[colIndex]!;
        if (!hasHorizontalSpan(column.bounds)) continue;
        const overlap = Math.min(right, column.bounds.x + column.bounds.width) - Math.max(left, column.bounds.x);
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestColumnIndex = colIndex;
        }
      }
      if (bestColumnIndex !== undefined) {
        matchedColumnIndex.set(index, bestColumnIndex);
        const name = columns[bestColumnIndex]?.name;
        if (name !== undefined) matched.set(candidate, name);
      }
    }
  }

  if (candidates.length === columns.length) {
    let positionallyConsistent = true;
    for (const [cellIndex, colIndex] of matchedColumnIndex) {
      if (cellIndex !== colIndex) {
        positionallyConsistent = false;
        break;
      }
    }
    if (positionallyConsistent) {
      for (let index = 0; index < candidates.length; index += 1) {
        if (matchedColumnIndex.has(index)) continue;
        const candidate = candidates[index]!;
        const column = columns[index]!;
        // Both sides carry horizontal bounds and did not overlap: the cell sits outside this column.
        if (hasHorizontalSpan(candidate.bounds) && hasHorizontalSpan(column.bounds)) continue;
        if (column.name !== undefined) matched.set(candidate, column.name);
      }
    }
  }

  return matched;
}

type BoundedNode = RawNode & { readonly bounds: Rect };

/** Whether a node is a non-interactive static display leaf with a non-empty on-screen box. */
function isStaticSummaryChild(node: RawNode): node is BoundedNode {
  return (
    node.ref_id === undefined &&
    (node.available_actions?.length ?? 0) === 0 &&
    (node.children?.length ?? 0) === 0 &&
    (node.children_count ?? 0) === 0 &&
    (node.elided ?? 0) === 0 &&
    node.subtree_truncated !== true &&
    (TEXT_ROLES.has(node.role) || node.role === 'image') &&
    node.bounds !== undefined &&
    node.bounds.width > 0 &&
    node.bounds.height > 0
  );
}

/** Vertical midpoint of a rectangle. */
function centerY(rect: Rect): number {
  return rect.y + rect.height / 2;
}

/** Whether two boxes share one visual row (at least half the shorter box's height overlaps vertically). */
function sameVisualRow(a: Rect, b: Rect): boolean {
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return overlap >= Math.min(a.height, b.height) * 0.5;
}

/** Whether bounded children already sit in top-to-bottom, left-to-right visual reading order. */
function isVisualReadingOrder(nodes: readonly BoundedNode[]): boolean {
  for (let index = 1; index < nodes.length; index += 1) {
    const prev = nodes[index - 1]!.bounds;
    const curr = nodes[index]!.bounds;
    if (sameVisualRow(prev, curr)) {
      if (curr.x < prev.x) return false;
    } else if (centerY(curr) < centerY(prev)) {
      return false;
    }
  }
  return true;
}

/**
 * Reorders a non-interactive static-text summary group into top-to-bottom,
 * left-to-right visual reading order when accessibility order scrambles labels
 * and values (such as Activity Monitor's CPU footer). Text nodes alone decide
 * whether reordering is needed and form the visual row bands so a tall icon
 * cannot collapse multiple rows together. Leaves interactive containers,
 * non-leaf headings, unbounded children, and already-ordered groups untouched.
 */
function orderStaticSummaryChildren(nodes: readonly RawNode[]): readonly RawNode[] {
  if (nodes.length < 2) return nodes;
  const texts: { readonly node: BoundedNode; readonly index: number }[] = [];
  const images: { readonly node: BoundedNode; readonly index: number }[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index]!;
    if (!isStaticSummaryChild(node)) return nodes;
    if (TEXT_ROLES.has(node.role)) texts.push({ node, index });
    else images.push({ node, index });
  }
  if (texts.length < 2 || isVisualReadingOrder(texts.map((entry) => entry.node))) return nodes;

  const byY = texts.toSorted(
    (a, b) => centerY(a.node.bounds) - centerY(b.node.bounds) || a.node.bounds.x - b.node.bounds.x || a.index - b.index,
  );
  const textBands: { readonly anchor: Rect; readonly items: { readonly node: BoundedNode; readonly index: number }[] }[] = [];
  for (const entry of byY) {
    const current = textBands.at(-1);
    if (current !== undefined && sameVisualRow(current.anchor, entry.node.bounds)) {
      current.items.push(entry);
    } else {
      textBands.push({ anchor: entry.node.bounds, items: [entry] });
    }
  }
  const orderedBands = [
    ...textBands.map((band) => {
      const sorted = band.items.toSorted(
        (a, b) => a.node.bounds.x - b.node.bounds.x || a.node.bounds.y - b.node.bounds.y || a.index - b.index,
      );
      return {
        y: Math.min(...sorted.map((entry) => entry.node.bounds.y)),
        x: sorted[0]!.node.bounds.x,
        index: sorted[0]!.index,
        nodes: sorted.map((entry) => entry.node),
      };
    }),
    ...images.map((entry) => ({
      y: entry.node.bounds.y,
      x: entry.node.bounds.x,
      index: entry.index,
      nodes: [entry.node],
    })),
  ].toSorted((a, b) => a.y - b.y || a.x - b.x || a.index - b.index);
  return orderedBands.flatMap((band) => band.nodes);
}
