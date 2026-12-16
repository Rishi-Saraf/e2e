/**
 * The native driver's snapshot tree projected onto the contract's semantic
 * nodes. The driver speaks one closed role and state vocabulary (the one
 * agent-desktop defined, which the engine was first built on); this maps
 * it onto the ARIA names `screen.getByRole` and the agent use on every
 * other engine, so `getByRole('textbox')` means the same field in a
 * browser, on a phone, and in a desktop app.
 */

import type { SemanticNode, ViewportSize } from '@e2e-dev/core/engine';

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
  /** Whether the id comes from the node's own intrinsic identity and every ancestor's, without look-alike disambiguation, so `sameNode` trusts the id alone even if the box moved; false for a look-alike or anything inside one. */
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

/** Item-container roles that can be told apart by static display content when unnamed. */
const DISPLAY_CONTAINER_ROLES = new Set(['group', 'row', 'cell', 'treeitem', 'option', 'listitem', 'layoutitem']);

/** Most display leaves examined when building an item container's display label. */
const MAX_DISPLAY_LEAVES = 8;

/** Layout pane roles whose structural landmarks identify the pane even when status text inside changes. */
const LAYOUT_PANE_ROLES = new Set(['scrollarea', 'splitgroup', 'tabpanel', 'region', 'main', 'navigation', 'complementary']);

/** Collection roles whose own presence is a landmark without walking their dynamic items. */
const COLLECTION_ROLES = new Set(['outline', 'table', 'list', 'listbox', 'grid', 'browser', 'tablist', 'menubar', 'toolbar', 'menu']);

/** Non-interactive leaf roles eligible for count-and-order disambiguation when look-alike siblings. */
const NON_INTERACTIVE_LEAF_ROLES = new Set([
  'unknown',
  'scrollbar',
  'separator',
  'splitter',
  'progressbar',
  'levelindicator',
  'relevanceindicator',
  'matte',
  'layoutitem',
  'paragraph',
  'tooltip',
  'helptag',
]);

/** Interactive action roles whose presence in an unnamed group disqualifies it from landmark-only matching over dynamic content. */
const ACTION_ROLES = new Set(['button', 'link', 'menuitem', 'menubutton']);

/** Driver actions that only scroll or reveal a node without activating a control or mutating state. */
const PASSIVE_ACTIONS = new Set(['Scroll', 'ScrollTo']);

/** Most nodes examined and deepest nesting walked when extracting a container's landmark signature. */
const MAX_LANDMARK_NODES = 64;
const MAX_LANDMARK_DEPTH = 4;

/** Most nodes examined and deepest nesting walked when extracting a small container's content signature. */
const MAX_CONTENT_SIG_NODES = 32;
const MAX_CONTENT_SIG_DEPTH = 4;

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

/** Whether a node has neither a developer identifier nor a non-empty accessible name. */
function isUnnamed(node: RawNode): boolean {
  return node.native_id === undefined && label(node.name) === undefined;
}

/**
 * The static display signature of a small, display-only item container (such
 * as an unnamed Finder Icon View tile wrapping an icon image and filename
 * text). Keeps both text and image names in order so clickable tiles with
 * distinct image names cannot swap or inherit each other's ids when their
 * status text swaps or matches. Returns `undefined` if the container is not an
 * item role, was cut short, contains any non-display descendant, has too many
 * leaves, or carries no visible text or image name.
 */
function displayLabel(node: RawNode): string | undefined {
  if (!DISPLAY_CONTAINER_ROLES.has(node.role) || childrenCut(node)) return undefined;
  const parts: string[] = [];
  let leaves = 0;
  let totalChars = 0;
  let valid = true;
  const pushPart = (kind: 'text' | 'image', value: string): void => {
    const token = JSON.stringify([kind, value]);
    totalChars += token.length;
    if (totalChars > MAX_LABEL_CHARS) {
      valid = false;
      return;
    }
    parts.push(token);
  };
  const walk = (parent: RawNode): void => {
    for (const child of parent.children ?? []) {
      if (!valid) return;
      if (child.states?.includes('unread') === true || childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child);
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const shown = shownText(child);
        if (shown !== undefined) {
          leaves += 1;
          if (leaves > MAX_DISPLAY_LEAVES) {
            valid = false;
            return;
          }
          pushPart('text', shown);
        }
        if ((child.children?.length ?? 0) > 0) walk(child);
        continue;
      }
      if (child.role === 'image' && (child.children?.length ?? 0) === 0) {
        leaves += 1;
        if (leaves > MAX_DISPLAY_LEAVES) {
          valid = false;
          return;
        }
        const imageName = label(child.name);
        if (imageName !== undefined) pushPart('image', imageName);
        continue;
      }
      valid = false;
      return;
    }
  };
  walk(node);
  if (!valid || parts.length === 0) return undefined;
  return JSON.stringify(parts);
}

/**
 * Whether a node is a non-interactive leaf (such as a TextEdit ruler marker
 * offering only `ScrollTo`, or a scrollbar) eligible for count-and-order
 * disambiguation among look-alike siblings. Interactive controls and
 * containers with children never take a positional id, so reordering or
 * replacing items at the same count cannot silently redirect an action to
 * another control.
 */
function isNonInteractiveLeaf(node: RawNode): boolean {
  if (!NON_INTERACTIVE_LEAF_ROLES.has(node.role)) return false;
  if ((node.children?.length ?? 0) > 0 || childrenCut(node)) return false;
  const actions = node.available_actions;
  return actions === undefined || actions.every((action) => PASSIVE_ACTIONS.has(action));
}

/**
 * Structural landmarks inside a look-alike container (such as System Settings
 * sibling scroll areas and form sections, or Finder's sidebar vs icon grid).
 * Stops at collection roles (outline, table, list, ...) and display-only item
 * tiles, and ignores image names and static text so dynamic list items and
 * file labels never churn an enclosing pane's id. Tracks `hasContent`,
 * `hasInput`, `hasAction`, and `capped` so unnamed groups holding named
 * images, collections, static text with action buttons, or truncated walks
 * fall through to the full content signature instead of rebinding replacement
 * controls.
 */
function landmarkSignature(node: RawNode): {
  readonly key: string;
  readonly headings: readonly string[];
  readonly hasContent: boolean;
  readonly hasInput: boolean;
  readonly hasAction: boolean;
  readonly capped: boolean;
} | undefined {
  if ((node.children?.length ?? 0) === 0 || childrenCut(node)) return undefined;
  const tokens: string[] = [];
  const seenTokens = new Set<string>();
  const headings: string[] = [];
  const seenHeadings = new Set<string>();
  let visited = 0;
  let valid = true;
  let hasContent = false;
  let hasInput = false;
  let hasAction = false;
  let capped = false;
  const addToken = (token: string): void => {
    if (seenTokens.has(token)) return;
    seenTokens.add(token);
    tokens.push(token);
  };
  const walk = (parent: RawNode, depth: number): void => {
    if (!valid) return;
    if (depth > MAX_LANDMARK_DEPTH) {
      capped = true;
      return;
    }
    for (const child of parent.children ?? []) {
      if (!valid) return;
      if (visited >= MAX_LANDMARK_NODES) {
        capped = true;
        return;
      }
      visited += 1;
      if (child.states?.includes('unread') === true) {
        valid = false;
        return;
      }
      if (COLLECTION_ROLES.has(child.role)) {
        hasContent = true;
        addToken(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
        continue;
      }
      if (childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child, depth);
        continue;
      }
      if (child.role === 'heading') {
        const headingText = shownText(child) ?? '';
        const token = JSON.stringify(['heading', headingText]);
        addToken(token);
        if (headingText !== '' && !seenHeadings.has(token)) {
          seenHeadings.add(token);
          headings.push(token);
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'statictext') {
        if (shownText(child) !== undefined) hasContent = true;
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'image') {
        if (label(child.name) !== undefined) hasContent = true;
        continue;
      }
      if (isUnnamed(child) && DISPLAY_CONTAINER_ROLES.has(child.role) && displayLabel(child) !== undefined) {
        hasContent = true;
        addToken(JSON.stringify([child.role, '', '']));
        continue;
      }
      if (INPUT_ROLES.has(child.role) || child.role === 'search') {
        hasInput = true;
        addToken(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
        continue;
      }
      if (ACTION_ROLES.has(child.role)) hasAction = true;
      const childName = label(child.name);
      const childId = child.native_id?.value;
      if (childId !== undefined || childName !== undefined) {
        addToken(JSON.stringify([child.role, childId ?? '', childName ?? '']));
      } else if ((child.children?.length ?? 0) > 0) {
        addToken(JSON.stringify([child.role, '', '']));
      }
      if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  if (!valid) return undefined;
  return { key: JSON.stringify(tokens), headings, hasContent, hasInput, hasAction, capped };
}

/**
 * Full content-and-control signature of a small look-alike container (such as
 * an interactive card or list item holding a label and action buttons).
 * Includes visible static text and image names alongside control roles and
 * names, so reordering preserves each item's id and replacing an item at the
 * same sibling count retires the old id instead of passing it on. Returns
 * `undefined` if the subtree is cut, unread, too large, or carries no
 * identifying text or image label.
 */
function contentSignature(node: RawNode): string | undefined {
  if ((node.children?.length ?? 0) === 0 || childrenCut(node)) return undefined;
  const parts: string[] = [];
  let visited = 0;
  let valid = true;
  let hasTextOrImage = false;
  let totalChars = 0;
  const pushPart = (part: string): void => {
    totalChars += part.length;
    if (totalChars > MAX_LABEL_CHARS) {
      valid = false;
      return;
    }
    parts.push(part);
  };
  const walk = (parent: RawNode, depth: number): void => {
    if (!valid || depth > MAX_CONTENT_SIG_DEPTH) {
      valid = false;
      return;
    }
    for (const child of parent.children ?? []) {
      if (!valid) return;
      visited += 1;
      if (visited > MAX_CONTENT_SIG_NODES || child.states?.includes('unread') === true || childrenCut(child)) {
        valid = false;
        return;
      }
      if (transparent(child)) {
        walk(child, depth);
        continue;
      }
      if (TEXT_ROLES.has(child.role)) {
        const shown = shownText(child);
        if (shown !== undefined) {
          hasTextOrImage = true;
          pushPart(JSON.stringify([child.role, shown]));
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      if (child.role === 'image') {
        const imageName = label(child.name);
        if (imageName !== undefined) {
          hasTextOrImage = true;
          pushPart(JSON.stringify(['image', imageName]));
        }
        if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
        continue;
      }
      pushPart(JSON.stringify([child.role, child.native_id?.value ?? '', label(child.name) ?? '']));
      if ((child.children?.length ?? 0) > 0) walk(child, depth + 1);
    }
  };
  walk(node, 0);
  if (!valid || !hasTextOrImage || parts.length === 0) return undefined;
  return JSON.stringify(parts);
}

/** What `projectSnapshot` takes beside the snapshot and the ids. */
export interface ProjectOptions {
  readonly minimized?: boolean;
  readonly interactive?: boolean;
  readonly offscreenItems?: boolean;
  readonly origin?: Rect;
  readonly onLookAlike?: (identity: string, nthGroup?: string) => void;
  readonly onCompleteParent?: (prior: string, disambiguated: boolean) => void;
  readonly onPriorSeen?: (identity: string) => void;
  readonly priorIdOf?: (identity: string) => string | undefined;
}

/**
 * Projects one snapshot. `idFor` turns a node's identity (its parent's id,
 * and its own role and developer id or name) into the id the harness sees:
 * the caller hands out the same id for the same identity across
 * observations, so a control keeps its id for as long as it exists, as the
 * contract asks. Under a complete (non-cut) keyed parent, look-alike siblings
 * with no unread twin are disambiguated so unchanged trees keep stable ids
 * without passing ids across reordered or replaced controls: small display-only
 * item containers key on their unique static label (across both singleton and
 * multi-item reads), other look-alike containers key on unique structural
 * landmarks or full content-and-control signatures, and non-interactive leaves
 * (such as ruler markers or scrollbars) key on group count and order.
 * Disambiguated look-alikes and their descendants keep `stable: false` so
 * ref-less pointer checks still verify box and likeness. Interactive look-alike
 * leaves and indistinguishable interactive containers keep no persistent id.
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
 * look-alike sibling made shared (and, when look-alikes share both developer id
 * and name, the `${prior}/${namedKey}` group of their count-keyed identities),
 * while `onCompleteParent` hears every parent whose children were read without
 * truncation, so a caller can retire stale count-keyed identities (including
 * when a group shrinks to one or zero) in linear time. Both are keyed by the
 * id the parent held before (`priorIdOf` looks it up without handing one out),
 * since a read cut short gives that parent a fresh one. `origin` is the point
 * every rect is measured from, where it is not the tree's own root: the window
 * a read of the status items is shown beside.
 */
export function projectSnapshot(
  raw: RawSnapshot,
  idFor: (identity: string | undefined) => string,
  {
    minimized = false,
    interactive = false,
    offscreenItems = false,
    origin,
    onLookAlike,
    onCompleteParent,
    onPriorSeen,
    priorIdOf,
  }: ProjectOptions = {},
): ProjectedScreen {
  const window = origin ?? raw.tree.bounds ?? { x: 0, y: 0, width: 0, height: 0 };
  const bindings = new Map<string, NodeBinding>();
  const secureRects: Rect[] = [];
  let unmaskable = false;
  const scrollTargets: { vertical?: string; horizontal?: string } = {};

  // `hiddenAbove`: an ancestor is hidden, a wrapper left out included, so nothing under it is on screen; the resolver reads each node's own state only. `scrolled` when a scroll area is all that hides it, which a scroll into view of the node can undo, else `other`.
  // `keyed`: whether this node received a persistent identity key (including disambiguated look-alikes), so its children can derive persistent ids from it without leaking under unkeyed cut/unread nodes.
  // `stable`: whether this node and every ancestor were intrinsically unique (no look-alike disambiguation), so `sameNode` trusts the id alone.
  // `prior`: the id the node held before, which a cut gave it a fresh one in place of; look-alikes under it are reported against that id, which their identities are kept under.
  const project = (node: RawNode, id: string, keyed: boolean, stable: boolean, likeness: string, hiddenAbove: false | 'scrolled' | 'other', prior: string | undefined): SemanticNode => {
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
    const collect = (child: RawNode, throughHidden: false | 'scrolled' | 'other'): void => {
      if (transparent(child)) {
        if (childrenCut(child)) wrapperCut = true;
        const hiddenWrapper = throughHidden === 'other' || child.states?.includes('hidden') === true ? 'other' : throughHidden === 'scrolled' || child.states?.includes('offscreen') === true ? 'scrolled' : false;
        for (const grandchild of child.children ?? []) collect(grandchild, hiddenWrapper);
      } else {
        kept.push(child);
        if (throughHidden !== false) underHidden.set(child, throughHidden);
      }
    };
    for (const child of node.children ?? []) collect(child, false);
    // A row read without its content (`unread`) has lost the name its content gives it, so it could take the identity
    // another row held while that one was the scrolled-out row: it gets none. It still counts toward its siblings'
    // look-alikes, so a sibling it shares an identity with does not take that identity over while it is unread.
    const unread = (child: RawNode): boolean => child.states?.includes('unread') === true;
    const tally = (named: boolean): Map<string, number> => {
      const counts = new Map<string, number>();
      for (const child of kept) counts.set(identityOf(child, named), (counts.get(identityOf(child, named)) ?? 0) + 1);
      return counts;
    };
    const plain = tally(false);
    const named = tally(true);
    // Look-alike sibling groups sharing `identityOf(child, true)`. A group with an unread sibling cannot be stabilized
    // because the unread row lost its content-derived name. Display-only item containers key on their unique static
    // text and image signature (and carry that key across a singleton transition only when it already existed from an
    // earlier multi-item read, so standalone singletons keep plainKey across in-place text edits); unnamed layout
    // panes and unnamed groups with no content (or a sibling-unique heading paired with an input and no action
    // buttons) key on unique structural landmarks; remaining look-alike containers key on full content-and-control
    // signatures; named text leaves with distinct values key on their displayed text; only non-interactive leaves
    // fall back to count and order.
    const namedUnread = new Set<string>();
    const contentLabels = new Map<RawNode, string>();
    const contentCounts = new Map<string, number>();
    const textKeys = new Map<RawNode, string>();
    const textCounts = new Map<string, number>();
    const landmarks = new Map<
      RawNode,
      {
        readonly key: string;
        readonly headings: readonly string[];
        readonly hasContent: boolean;
        readonly hasInput: boolean;
        readonly hasAction: boolean;
        readonly capped: boolean;
      }
    >();
    const landmarkCounts = new Map<string, number>();
    const headingCounts = new Map<string, number>();
    const contentSigs = new Map<RawNode, string>();
    const contentSigCounts = new Map<string, number>();
    for (const child of kept) {
      const namedKey = identityOf(child, true);
      const namedCount = named.get(namedKey) ?? 0;
      if (unread(child)) {
        if (namedCount > 1) namedUnread.add(namedKey);
        continue;
      }
      if (namedCount <= 1) {
        if (isUnnamed(child) && DISPLAY_CONTAINER_ROLES.has(child.role)) {
          const display = displayLabel(child);
          if (display !== undefined) {
            contentLabels.set(child, display);
            const contentKey = JSON.stringify(['content', namedKey, display]);
            contentCounts.set(contentKey, (contentCounts.get(contentKey) ?? 0) + 1);
          }
        }
        continue;
      }
      if (TEXT_ROLES.has(child.role) && (child.children?.length ?? 0) === 0 && !childrenCut(child)) {
        const shown = shownText(child);
        if (shown !== undefined && shown.length <= MAX_LABEL_CHARS) {
          const textKey = JSON.stringify(['text', namedKey, shown]);
          textKeys.set(child, textKey);
          textCounts.set(textKey, (textCounts.get(textKey) ?? 0) + 1);
        }
        continue;
      }
      const display = displayLabel(child);
      if (display !== undefined) {
        contentLabels.set(child, display);
        const contentKey = JSON.stringify(['content', namedKey, display]);
        contentCounts.set(contentKey, (contentCounts.get(contentKey) ?? 0) + 1);
        continue;
      }
      const lm = landmarkSignature(child);
      if (lm !== undefined) {
        landmarks.set(child, lm);
        const landmarkKey = JSON.stringify(['landmarks', namedKey, lm.key]);
        landmarkCounts.set(landmarkKey, (landmarkCounts.get(landmarkKey) ?? 0) + 1);
        for (const heading of lm.headings) {
          const headingKey = `${namedKey}\0${heading}`;
          headingCounts.set(headingKey, (headingCounts.get(headingKey) ?? 0) + 1);
        }
      }
      const cs = contentSignature(child);
      if (cs !== undefined) {
        contentSigs.set(child, cs);
        const contentSigKey = JSON.stringify(['content-sig', namedKey, cs]);
        contentSigCounts.set(contentSigKey, (contentSigCounts.get(contentSigKey) ?? 0) + 1);
      }
    }
    const namedCursor = new Map<string, number>();
    // A node whose children the read cut off lists only some of them: one that looks unique may have a twin the read did not reach, so none takes an id.
    const cut = childrenCut(node) || wrapperCut;
    if (prior !== undefined && !cut) onCompleteParent?.(prior, !stable);
    const children = kept.map((child) => {
      const plainKey = identityOf(child);
      const namedKey = identityOf(child, true);
      const plainCount = plain.get(plainKey) ?? 0;
      const namedCount = named.get(namedKey) ?? 0;
      const namedIndex = namedCursor.get(namedKey) ?? 0;
      namedCursor.set(namedKey, namedIndex + 1);
      const display = contentLabels.get(child);
      const contentKey = display === undefined ? undefined : JSON.stringify(['content', namedKey, display]);
      const textKey = textKeys.get(child);
      const lm = landmarks.get(child);
      const landmarkKey = lm === undefined ? undefined : JSON.stringify(['landmarks', namedKey, lm.key]);
      const canUseLandmarks =
        lm !== undefined &&
        landmarkKey !== undefined &&
        isUnnamed(child) &&
        landmarkCounts.get(landmarkKey) === 1 &&
        (LAYOUT_PANE_ROLES.has(child.role) ||
          (child.role === 'group' &&
            !lm.capped &&
            ((!lm.hasContent && lm.key !== '[]') ||
              (lm.hasInput && !lm.hasAction && lm.headings.some((heading) => headingCounts.get(`${namedKey}\0${heading}`) === 1)))));
      const cs = contentSigs.get(child);
      const contentSigKey = cs === undefined ? undefined : JSON.stringify(['content-sig', namedKey, cs]);
      let seen: string | undefined;
      let intrinsic = false;
      if (!unread(child)) {
        if (plainCount === 1) {
          if (contentKey !== undefined && prior !== undefined && priorIdOf?.(`${prior}/${contentKey}`) !== undefined) {
            seen = contentKey;
          } else {
            seen = plainKey;
            intrinsic = true;
          }
        } else if (namedCount === 1) {
          seen = namedKey;
          intrinsic = true;
        } else if (!namedUnread.has(namedKey)) {
          if (contentKey !== undefined && contentCounts.get(contentKey) === 1) {
            seen = contentKey;
          } else if (textKey !== undefined && textCounts.get(textKey) === 1) {
            seen = textKey;
          } else if (canUseLandmarks) {
            seen = landmarkKey;
          } else if (contentSigKey !== undefined && contentSigCounts.get(contentSigKey) === 1) {
            seen = contentSigKey;
          } else if (isNonInteractiveLeaf(child)) {
            seen = JSON.stringify(['nth', namedKey, namedCount, namedIndex]);
          }
        }
      }
      const identity = cut ? undefined : seen;
      // An identity two siblings share may pass on to neither, even where their names or content tell them apart now.
      if (prior !== undefined && plainCount > 1) onLookAlike?.(`${prior}/${plainKey}`);
      if (prior !== undefined && namedCount > 1) {
        const namedIdentity = `${prior}/${namedKey}`;
        onLookAlike?.(namedIdentity, namedIdentity);
        const hasUnread = namedUnread.has(namedKey);
        if (contentKey !== undefined && (hasUnread || (contentCounts.get(contentKey) ?? 0) > 1)) onLookAlike?.(`${prior}/${contentKey}`);
        if (textKey !== undefined && (hasUnread || (textCounts.get(textKey) ?? 0) > 1)) onLookAlike?.(`${prior}/${textKey}`);
        if (landmarkKey !== undefined && (hasUnread || (landmarkCounts.get(landmarkKey) ?? 0) > 1)) onLookAlike?.(`${prior}/${landmarkKey}`);
        if (contentSigKey !== undefined && (hasUnread || (contentSigCounts.get(contentSigKey) ?? 0) > 1)) onLookAlike?.(`${prior}/${contentSigKey}`);
      }
      // A child's id is built on its parent's: under an unkeyed parent (cut or unread), no identity is kept so reads never pile them up.
      const childKeyed = keyed && identity !== undefined;
      const childStable = stable && intrinsic && identity !== undefined;
      const childId = idFor(childKeyed ? `${id}/${identity}` : undefined);
      if (!childKeyed && prior !== undefined && !cut && seen !== undefined) onPriorSeen?.(`${prior}/${seen}`);
      const childPrior = childKeyed ? childId : prior !== undefined && seen !== undefined ? priorIdOf?.(`${prior}/${seen}`) : undefined;
      return project(child, childId, childKeyed, childStable, `${likeness}/${plainCount || 1}`, states.hidden === true ? (scrolledOut ? 'scrolled' : 'other') : (underHidden.get(child) ?? false), childPrior);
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

  const root = project(raw.tree, ROOT_ID, true, true, '', false, ROOT_ID);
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
