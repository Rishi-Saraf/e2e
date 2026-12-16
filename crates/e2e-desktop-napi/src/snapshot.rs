//! One window's accessibility tree, read into the raw snapshot shape
//! `nodes.ts` projects: a node per element, a ref for every control, and the
//! tree cut where the depth limit, the node budget, or the deadline stops it.
//! The items of a long list that are out of view are read last (`deferred`).
//! `status_items.rs` reads the app's status items with the same walk.

use crate::ax::{self, Element, Value};
use crate::failure::{Failure, Outcome, codes};
use crate::refs::{self, Entry, Home};
use crate::roles;
use crate::windows::{self, Rect};
use serde::Serialize;
use std::collections::HashSet;
use std::hash::Hash;
use std::time::Instant;

mod chrome;
mod deferred;
use chrome::{system_title_bar_control, title_bar_band, window_chrome};
use deferred::Deferred;

/// The most nodes one snapshot reads; a window with more is read in part (`truncated`).
const MAX_NODES: usize = 8_000;

/// The most children read under one node; the rest are left out, and the node says so. As many as a snapshot reads in
/// all, so a long list costs only what the node budget already bounds, and a window cut short is one too large to read.
pub(crate) const MAX_CHILDREN: usize = MAX_NODES;

/// Hard cap on raw accessibility nesting depth (including transparent wrappers that do not spend `max_depth`),
/// guarding against cyclic or pathological accessibility hierarchies while failing closed.
const MAX_RAW_DEPTH: usize = 128;

/// Every attribute one request reads of a node.
const ATTRIBUTES: [&str; 19] = [
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXValue",
    "AXIdentifier",
    "AXEnabled",
    "AXFocused",
    "AXSelected",
    "AXExpanded",
    "AXPosition",
    "AXSize",
    "AXPlaceholderValue",
    "AXHelp",
    "AXTitleUIElement",
    "AXVerticalScrollBar",
    "AXHorizontalScrollBar",
    "AXHeadingLevel",
    "AXDisclosing",
];

#[derive(Serialize)]
pub struct NativeId {
    kind: &'static str,
    value: String,
}

/// One node of a snapshot, as `nodes.ts` reads it.
#[derive(Default, Serialize)]
pub struct RawNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ref_id: Option<String>,
    pub(crate) role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hint: Option<String>,
    /// A heading's level, 1-based, from `AXHeadingLevel` (macOS 26), else from the number a web view reports as the
    /// heading's value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) placeholder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) native_id: Option<NativeId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) states: Vec<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) available_actions: Vec<&'static str>,
    /// The axes a node offered `Scroll` scrolls along: `vertical`, `horizontal`, or both.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) scroll_axes: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) bounds: Option<Rect>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) subtree_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) children_count: Option<usize>,
    /// How many children of a long list the read left out because they are out of view (`deferred`): not drawn, so not
    /// a cut in what the window shows.
    #[serde(skip_serializing_if = "is_zero")]
    pub(crate) elided: usize,
    /// The deferred children this node waits for, by their place in `Walk::deferred`.
    #[serde(skip)]
    pub(crate) deferred: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) children: Vec<RawNode>,
}

fn is_zero(count: &usize) -> bool {
    *count == 0
}

#[derive(Serialize)]
pub struct WindowRef {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

/// A snapshot, as `snapshot` answers.
#[derive(Serialize)]
pub struct RawSnapshot {
    snapshot_id: String,
    /// False when the read missed part of the window: the deadline stopped it, or the app did not answer for an
    /// element that still exists. What it did not reach may be there.
    complete: bool,
    /// True when the deadline stopped the read: it is incomplete because the caller's time ran out, not because the
    /// app stalled or a limit cut it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    timed_out: bool,
    /// True when the app did not answer for the window itself: the tree is a bare window, which is no window read yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    root_unread: bool,
    /// True when the node budget stopped the read.
    truncated: bool,
    /// True when a subtree was cut structurally (raw depth cap, `MAX_CHILDREN`, or an unreadable/inconsistent container)
    /// independently of any transient stall or deadline.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    subtree_cut: bool,
    ref_count: usize,
    tree: RawNode,
    /// The window read; none for a read of the app's status items.
    #[serde(skip_serializing_if = "Option::is_none")]
    window: Option<WindowRef>,
}

/// What a snapshot is asked for.
pub struct Request {
    pub pid: i32,
    pub max_depth: usize,
    /// Keep only controls and the nodes that hold them.
    pub interactive: bool,
    /// Read the items of a long list that are out of view, after the rest of the window, while the node budget and the
    /// deadline allow; without it they are left out (`elided`).
    pub offscreen_items: bool,
    pub deadline: Instant,
}

pub(crate) struct Walk {
    pid: i32,
    /// Where the elements being read are, which their refs carry.
    home: Home,
    /// Elements the walk does not go into, as if their parent did not list them.
    left_out: Vec<Element>,
    snapshot: String,
    max_depth: usize,
    interactive: bool,
    offscreen_items: bool,
    deadline: Instant,
    focused: Option<Element>,
    /// The app did not answer which element holds its focus in time: no node reads as focused, and the read is
    /// incomplete, never filled in from each element's own `AXFocused` (a table's cells report the table's focus).
    focus_unknown: bool,
    /// The window's own title-bar buttons, as it names them (`AXCloseButton`, ...); `None` when it names none.
    chrome: Option<Vec<Element>>,
    /// The band of the screen, top to bottom, the window's title-bar buttons sit in; `None` when it names none.
    title_bar: Option<(f64, f64)>,
    /// What macOS draws over the window's title bar as windows of the app's own (`windows::drawn_over_title_bar`), read
    /// only when a menu button sits in the title-bar band: listing every window on screen is not free.
    drawn: Option<Vec<Rect>>,
    nodes: usize,
    complete: bool,
    /// Whether the deadline stopped the read.
    timed_out: bool,
    /// Whether the app did not answer for the window itself.
    root_unread: bool,
    /// How many reads of an element that still exists failed; a parent whose subtree lost one is truncated.
    lost: usize,
    truncated: bool,
    /// Whether any subtree hit a structural cut independently of transient stalls or the deadline.
    subtree_cut: bool,
    refs: Vec<(String, Entry)>,
    /// The text of every text node read so far, in reading order, pruned ones too: a row or cell with no name of its
    /// own takes it from the text inside it.
    content: Vec<String>,
    /// The children of long lists left for the end of the read, in the order the walk met the lists.
    deferred: Vec<Deferred>,
}

/// Whether a failed read leaves a hole: the app did not answer in time (it stalled), so an element that is there was
/// not read. Any other error is the element's own answer (gone, no such value, a SwiftUI element that answers
/// `kAXErrorFailure`), which a read of it again would give too, so it is left out as before.
fn missed(error: ax::AXError) -> bool {
    error == ax::AX_CANNOT_COMPLETE
}

fn label(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

/// What a node's attributes say, read in one request.
struct Read {
    role: &'static str,
    ax_role: String,
    subrole: Option<String>,
    title: Option<String>,
    description: Option<String>,
    value: Option<Value>,
    identifier: Option<String>,
    enabled: Option<bool>,
    focused: Option<bool>,
    selected: Option<bool>,
    expanded: Option<bool>,
    disclosing: Option<bool>,
    bounds: Option<Rect>,
    placeholder: Option<String>,
    help: Option<String>,
    title_element: Option<Element>,
    /// A vertical scroll bar, listed as an attribute.
    vertical_bar: bool,
    /// A horizontal scroll bar, listed as an attribute.
    horizontal_bar: bool,
    heading_level: Option<u32>,
}

fn read(element: &Element) -> Result<Read, ax::AXError> {
    let mut values = element.attributes(&ATTRIBUTES)?;
    let mut take = |index: usize| values[index].take();
    let ax_role = take(0).and_then(|value| value.text().map(str::to_owned)).unwrap_or_default();
    let subrole = take(1).and_then(|value| value.text().map(str::to_owned));
    let title = label(take(2).and_then(|value| value.text().map(str::to_owned)));
    let description = label(take(3).and_then(|value| value.text().map(str::to_owned)));
    let value = take(4);
    let identifier = label(take(5).and_then(|value| value.text().map(str::to_owned)));
    let enabled = take(6).and_then(|value| value.boolean());
    let focused = take(7).and_then(|value| value.boolean());
    let selected = take(8).and_then(|value| value.boolean());
    let expanded = take(9).and_then(|value| value.boolean());
    let disclosing = take(18).and_then(|value| value.boolean());
    let bounds = match (take(10), take(11)) {
        (Some(Value::Point(x, y)), Some(Value::Size(width, height))) => Some(Rect { x, y, width, height }),
        _ => None,
    };
    let placeholder = label(take(12).and_then(|value| value.text().map(str::to_owned)));
    let help = label(take(13).and_then(|value| value.text().map(str::to_owned)));
    let title_element = take(14).and_then(|value| value.element().cloned());
    // Only an element is a scroll bar: macOS may answer an attribute the area does not support with null.
    let vertical_bar = matches!(take(15), Some(Value::Element(_)));
    let horizontal_bar = matches!(take(16), Some(Value::Element(_)));
    let heading_level = level_of(take(17));
    let role = roles::role(&ax_role, subrole.as_deref());
    Ok(Read {
        role,
        ax_role,
        subrole,
        title,
        description,
        value,
        identifier,
        enabled,
        focused,
        selected,
        expanded,
        disclosing,
        bounds,
        placeholder,
        help,
        title_element,
        vertical_bar,
        horizontal_bar,
        heading_level,
    })
}

/// A heading level an app answered: a whole number from 1 up. Anything else is no level.
fn level_of(value: Option<Value>) -> Option<u32> {
    match value {
        Some(Value::Number(number)) if number.fract() == 0.0 && (1.0..=f64::from(u32::MAX)).contains(&number) => Some(number as u32),
        _ => None,
    }
}

/// The value a node shows as text. A web view reports a heading's level as its value, a number, and the heading's text
/// as its title, so a heading's number is its level and never its text.
fn shown_value(role: &str, value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::Number(_)) if role == "heading" => None,
        value => value.and_then(Value::display),
    }
}

/// The text of the element that labels another (`AXTitleUIElement`).
/// `Err` for a read the app did not answer in time: a name it may have had.
pub(crate) fn label_of(element: &Element) -> Result<Option<String>, ax::AXError> {
    let values = match element.attributes(&["AXValue", "AXTitle"]) {
        Ok(values) => values,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => return Ok(None),
    };
    Ok(values.into_iter().flatten().find_map(|value| label(value.text().map(str::to_owned))))
}

/// The part of the screen a node's children can show in, from the node's own `clip`. What a scroll area shows is its
/// own frame: its children outside it are scrolled out of view. An open menu and a popover float above the window, so
/// their items are not cut by the window's frame.
fn inner_clip(role: &str, bounds: Option<Rect>, clip: Option<Rect>) -> Option<Rect> {
    match (role, bounds) {
        ("scrollarea", Some(bounds)) => clip.map(|clip| intersect(clip, bounds)).or(Some(bounds)),
        _ if floats(role) => None,
        _ => clip,
    }
}

/// Roles that float above their window: an open menu and a popover.
fn floats(role: &str) -> bool {
    matches!(role, "menu" | "popover")
}

/// Whether a node shows as expanded. A disclosure triangle shows its state as its value, and an outline row says
/// whether its children show as `AXDisclosing`; neither has `AXExpanded`, which wins when an element has both.
fn expanded(role: &str, expanded: Option<bool>, disclosing: Option<bool>, toggle: Option<u8>) -> bool {
    expanded.or(disclosing) == Some(true) || (role == "disclosure" && toggle == Some(1))
}

/// Whether a node can be expanded or collapsed: an expandable role with an `AXPress` action or settable
/// `AXExpanded` or `AXDisclosing` (outline rows expose `AXDisclosing` only).
fn can_expand(role: &str, has_press: bool, mut settable: impl FnMut(&str) -> bool) -> bool {
    roles::expandable(role) && (has_press || settable("AXExpanded") || settable("AXDisclosing"))
}

/// Whether a node shows as selected. A menu reports its highlighted item as selected: that is where the pointer is, not
/// a choice.
fn selected(role: &str, selected: Option<bool>, toggle: Option<u8>) -> bool {
    // An AppKit tab (an AXRadioButton with the AXTabButton subrole) says it is the active one by its value, as a radio
    // button says it is checked.
    (selected == Some(true) && role != "menuitem") || (role == "tab" && toggle == Some(1))
}

/// The state a box's value shows: off, on, or mixed, from a number, a boolean, or the words toolkits use.
pub(crate) fn parse_toggle(value: Option<&Value>) -> Option<u8> {
    match value? {
        Value::Number(number) => Some(*number as u8),
        Value::Bool(value) => Some(*value as u8),
        Value::Text(text) => match text.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "checked" => Some(1),
            "0" | "false" | "off" | "unchecked" => Some(0),
            "2" | "mixed" | "indeterminate" => Some(2),
            _ => None,
        },
        _ => None,
    }
}

/// The overlap of two rectangles, empty when they do not meet.
fn intersect(a: Rect, b: Rect) -> Rect {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    Rect { x, y, width: (right - x).max(0.0), height: (bottom - y).max(0.0) }
}

/// The most ancestors `placement` walks up from an element to its window.
const MAX_ANCESTORS: usize = 256;

/// Where an element is, as far as showing it goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Placement {
    /// In its window and every scroll area it is in.
    Shown,
    /// Outside a scroll area it is in, or its window: a scroll into view can bring it back.
    ScrolledOut,
    /// In a minimized window: no scroll shows it.
    Minimized,
    /// A control with no width or height and nothing inside it: it draws nothing, wherever it is.
    Collapsed,
}

/// Where an element is now, by the test the snapshot reads `offscreen` with: its frame against the window and every
/// scroll area it is in, up to a menu or popover, which floats above the window. A minimized window shows nothing,
/// whatever its frames say. An element with no frame has no place to judge, and shows. `Err` when the app did not
/// answer in time, or with `AX_INVALID_ELEMENT` when the element or an ancestor is gone: a gone element shows nowhere.
pub(crate) fn placement(element: &Element) -> Result<Placement, ax::AXError> {
    // Every frame is read so that a stall fails the placement: a frame the app did not answer is no proof it shows.
    let frame = element.read_frame()?;
    if let Some((_, _, width, height)) = frame
        && (width <= 0.0 || height <= 0.0)
    {
        // A count the app did not answer in time is no proof the control holds nothing.
        let empty = match element.count("AXChildren") {
            Ok(count) => count == 0,
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => return Err(error),
            Err(_) => true,
        };
        if empty {
            return Ok(Placement::Collapsed);
        }
    }
    let mut clip: Option<Rect> = None;
    // A parent the app did not answer in time may be a scroll area that hides the element: a stall fails, never ends
    // the walk as if the window were reached.
    let parent_of = |element: &Element| match element.attribute("AXParent") {
        Ok(Value::Element(parent)) => Ok(Some(parent)),
        Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => Err(error),
        _ => Ok(None),
    };
    let mut next = parent_of(element)?;
    for _ in 0..MAX_ANCESTORS {
        let Some(parent) = next else { break };
        let role = match parent.attribute("AXRole") {
            Ok(value) => value.text().unwrap_or_default().to_owned(),
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => return Err(error),
            Err(_) => String::new(),
        };
        if floats(roles::role(&role, None)) {
            break;
        }
        if role == "AXWindow" {
            match parent.attribute("AXMinimized") {
                Ok(Value::Bool(true)) => return Ok(Placement::Minimized),
                Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                _ => {}
            }
        }
        if matches!(role.as_str(), "AXScrollArea" | "AXWindow")
            && let Some((x, y, width, height)) = parent.read_frame()?
        {
            let frame = Rect { x, y, width, height };
            clip = Some(clip.map_or(frame, |clip| intersect(clip, frame)));
        }
        if role == "AXWindow" {
            break;
        }
        next = parent_of(&parent)?;
    }
    let outside_clip = match (frame, clip) {
        (Some((x, y, width, height)), Some(clip)) => outside(Rect { x, y, width, height }, clip),
        _ => false,
    };
    Ok(if outside_clip { Placement::ScrolledOut } else { Placement::Shown })
}

/// Whether a row is scrolled out of its list and the list draws none of it (`AXVisibleChildren` empty), so its content
/// is not read. A SwiftUI `List` lists every row but builds an undrawn row's cells only when they are read, at tens of
/// milliseconds each, which made one read of a 200-row list take seconds. A row that answers no `AXVisibleChildren`, or
/// that stalls, is read whole.
fn undrawn_row(ax_role: &str, offscreen: bool, visible_children: impl FnOnce() -> Result<usize, ax::AXError>) -> bool {
    ax_role == "AXRow" && offscreen && visible_children() == Ok(0)
}

/// Whether `inner` lies wholly outside `outer`.
fn outside(inner: Rect, outer: Rect) -> bool {
    // A node with no size has no place to judge: an open menu reports a zero frame while its items have real ones.
    if inner.width <= 0.0 || inner.height <= 0.0 {
        return false;
    }
    outer.width <= 0.0
        || outer.height <= 0.0
        || inner.x + inner.width <= outer.x
        || inner.x >= outer.x + outer.width
        || inner.y + inner.height <= outer.y
        || inner.y >= outer.y + outer.height
}

/// Whether `nodes.ts` drops this wrapper and lifts its children into its parent.
/// Such a wrapper adds no level to the projected tree, so it does not spend `max_depth`,
/// while `MAX_RAW_DEPTH` and `MAX_NODES` still bound the walk.
fn transparent_wrapper(node: &RawNode) -> bool {
    if node.ref_id.is_some() || node.native_id.is_some() || node.states.contains(&"secure") {
        return false;
    }
    if node.name.is_some() || node.value.as_deref().is_some_and(|text| !text.trim().is_empty()) {
        return false;
    }
    matches!(node.role, "group" | "unknown" | "layoutitem" | "matte" | "splitter")
}

/// Why depth bounds stop descending below a node.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DepthStop {
    Continue,
    /// Reached the caller-configured semantic `max_depth` (report `children_count` so `maxDepth` can be raised).
    MaxDepth,
    /// Reached the hard raw nesting guard `MAX_RAW_DEPTH` (report `subtree_truncated`, not `maxDepth`).
    RawDepthCap,
}

/// The semantic level `node` sits at and whether depth limits stop before its children.
/// Transparent wrappers keep their parent's semantic level so deeply nested anonymous containers
/// do not exhaust `max_depth` on small windows; `MAX_RAW_DEPTH` still caps raw nesting against cycles.
fn depth_at(parent_level: usize, raw_depth: usize, max_depth: usize, root: bool, node: &RawNode) -> (usize, DepthStop) {
    let level = if !root && transparent_wrapper(node) { parent_level } else { parent_level + 1 };
    let stop = if level >= max_depth {
        DepthStop::MaxDepth
    } else if raw_depth >= MAX_RAW_DEPTH {
        DepthStop::RawDepthCap
    } else {
        DepthStop::Continue
    };
    (level, stop)
}

/// Collapses transparent anonymous wrapper children into their parent before NAPI serialization,
/// matching `nodes.ts`'s wrapper-lifting rules so deeply nested anonymous containers do not exceed
/// NAPI's JSON nesting depth limit.
fn collapse_transparent(node: &mut RawNode) {
    let mut kept = Vec::with_capacity(node.children.len());
    for mut child in std::mem::take(&mut node.children) {
        collapse_transparent(&mut child);
        if transparent_wrapper(&child) && child.children_count.is_none() && child.elided == 0 {
            if child.subtree_truncated {
                node.subtree_truncated = true;
            }
            let hidden = child.states.contains(&"hidden");
            let offscreen = !hidden && child.states.contains(&"offscreen");
            for mut grandchild in child.children {
                if hidden {
                    grandchild.states.retain(|state| *state != "offscreen");
                    if !grandchild.states.contains(&"hidden") {
                        grandchild.states.push("hidden");
                    }
                } else if offscreen && !grandchild.states.contains(&"hidden") && !grandchild.states.contains(&"offscreen") {
                    grandchild.states.push("offscreen");
                }
                kept.push(grandchild);
            }
        } else {
            kept.push(child);
        }
    }
    node.children = kept;
}

/// Counts an element's children when traversal stops before descending (`max_depth` or `MAX_RAW_DEPTH`).
/// Falls back to a bounded 1-element ranged read and then `AXChildren` when `AXUIElementGetAttributeValueCount`
/// is unsupported or fails, failing closed on stalls or unexplained errors.
/// Returns `(count, stalled)`.
fn count_children_for_stop(
    count: impl FnOnce() -> Result<usize, ax::AXError>,
    first_child: impl FnOnce() -> Result<bool, ax::AXError>,
    all_count: impl FnOnce() -> Result<usize, ax::AXError>,
) -> (usize, bool) {
    match count() {
        Ok(count) => (count, false),
        Err(error) if missed(error) => (0, true),
        Err(ax::AX_INVALID_ELEMENT | ax::AX_NO_VALUE) => (0, false),
        Err(_) => {
            match first_child() {
                Ok(true) => return (1, false),
                Err(error) if missed(error) => return (0, true),
                Err(ax::AX_INVALID_ELEMENT) => return (0, false),
                Ok(false) | Err(_) => {}
            }
            match all_count() {
                Ok(count) => (count, false),
                Err(error) if missed(error) => (0, true),
                Err(_) => (0, false),
            }
        }
    }
}

/// Result of reading a container's children.
#[derive(Debug, PartialEq, Eq)]
struct ChildrenRead<T> {
    items: Vec<T>,
    total: usize,
    /// True when a stall or live-list mutation race made the read incomplete (`complete = false`, retryable on `locate`).
    transient: bool,
    /// True when the subtree could not be read whole and must stay truncated (`subtree_truncated = true`).
    incomplete: bool,
}

/// Reads all children from an `AXChildren` array read, bounded by `max_children`.
fn read_all_children<T>(max_children: usize, all: impl FnOnce() -> Result<Vec<T>, ax::AXError>) -> ChildrenRead<T> {
    match all() {
        Ok(items) => {
            let total = items.len();
            ChildrenRead { items: items.into_iter().take(max_children).collect(), total, transient: false, incomplete: false }
        }
        Err(error) if missed(error) => ChildrenRead { items: Vec::new(), total: 0, transient: true, incomplete: true },
        Err(_) => ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
    }
}

/// Validates an atomic `AXChildren` array read against duplicates and any elements already discovered during paging.
/// On contradiction or duplicates, preserves every unique element discovered across both reads and marks the read
/// incomplete and transient so screenshots stay fail-closed while locators can retry.
fn validate_all_children<T: Eq + Hash + Clone>(
    max_children: usize,
    full: Vec<T>,
    mut existing: Vec<T>,
    seen: &mut HashSet<T>,
    reported_total: usize,
) -> ChildrenRead<T> {
    let full_total = full.len();
    let mut full_seen = HashSet::with_capacity(full_total);
    let mut full_dups = false;
    for item in &full {
        if !full_seen.insert(item.clone()) {
            full_dups = true;
        }
    }
    let covers_seen = seen.iter().all(|item| full_seen.contains(item));
    if !full_dups && covers_seen {
        ChildrenRead { items: full.into_iter().take(max_children).collect(), total: full_total, transient: false, incomplete: false }
    } else {
        for item in full {
            if seen.insert(item.clone()) && existing.len() < max_children {
                existing.push(item);
            }
        }
        let merged_total = reported_total.max(full_total).max(existing.len());
        ChildrenRead { items: existing, total: merged_total, transient: true, incomplete: true }
    }
}

/// Reads the children of a `roles::large` container (`table`, `outline`, `list`, `browser`, `grid`, `column`),
/// taking the single-call `AXUIElementCopyAttributeValues` fast path when it returns all reported children atomically,
/// paging with 1-element boundary overlap checks otherwise, and validating multi-page or partial reads against an
/// atomic `AXChildren` read whenever `total <= max_children`.
fn large_children<T: Eq + Hash + Clone>(
    max_children: usize,
    mut expired: impl FnMut() -> bool,
    count: impl FnOnce() -> Result<usize, ax::AXError>,
    mut range: impl FnMut(usize, usize) -> Result<Vec<T>, ax::AXError>,
    all: impl FnOnce() -> Result<Vec<T>, ax::AXError>,
) -> ChildrenRead<T> {
    let mut total = match count() {
        Ok(0) => return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
        Ok(total) => total,
        Err(error) if missed(error) => return ChildrenRead { items: Vec::new(), total: 0, transient: true, incomplete: true },
        Err(ax::AX_INVALID_ELEMENT | ax::AX_NO_VALUE) => return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
        Err(_) => {
            if expired() {
                return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: true };
            }
            return match all() {
                Ok(full) => validate_all_children(max_children, full, Vec::new(), &mut HashSet::new(), 0),
                Err(error) if missed(error) => ChildrenRead { items: Vec::new(), total: 0, transient: true, incomplete: true },
                Err(_) => ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
            };
        }
    };
    let want = total.min(max_children);
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    let mut inconsistent = false;
    let mut pages = 0usize;
    while items.len() < want {
        if expired() {
            return ChildrenRead { items, total, transient: false, incomplete: true };
        }
        let overlap = usize::from(!items.is_empty());
        let start = items.len() - overlap;
        let remaining_cap = max_children - items.len() + overlap;
        match range(start, remaining_cap) {
            Ok(page) if page.is_empty() => break,
            Ok(page) => {
                pages += 1;
                if overlap == 1 {
                    if page.first() != items.last() {
                        inconsistent = true;
                        for item in page {
                            if seen.insert(item.clone()) && items.len() < max_children {
                                items.push(item);
                            }
                        }
                        break;
                    }
                    if page.len() == 1 {
                        break;
                    }
                }
                let before = items.len();
                let new_items = &page[overlap..];
                let new_len = new_items.len();
                for item in new_items {
                    if !seen.insert(item.clone()) {
                        inconsistent = true;
                        continue;
                    }
                    if items.len() < max_children {
                        items.push(item.clone());
                    }
                }
                if !inconsistent && before + new_len > total {
                    total = before + new_len;
                }
                if inconsistent {
                    break;
                }
            }
            Err(error) if missed(error) => return ChildrenRead { items, total, transient: true, incomplete: true },
            Err(ax::AX_INVALID_ELEMENT) => return ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
            Err(_) => break,
        }
    }
    if pages == 1 && !inconsistent && items.len() >= want {
        return ChildrenRead { items, total, transient: false, incomplete: false };
    }
    if total > max_children {
        let incomplete = inconsistent || items.len() < want;
        return ChildrenRead { items, total, transient: false, incomplete };
    }
    // `total <= max_children`, yet the ranged read took multiple pages (not atomic across list mutations),
    // failed, shifted, duplicated, or returned fewer items than `count`: validate against one atomic `AXChildren`
    // read so stable small containers avoid false truncation while mutations and contradictions fail closed.
    if expired() {
        return ChildrenRead { items, total, transient: false, incomplete: true };
    }
    match all() {
        Ok(full) => validate_all_children(max_children, full, items, &mut seen, total),
        Err(error) if missed(error) => ChildrenRead { items, total, transient: true, incomplete: true },
        Err(ax::AX_INVALID_ELEMENT) => ChildrenRead { items: Vec::new(), total: 0, transient: false, incomplete: false },
        Err(_) => ChildrenRead { items, total, transient: inconsistent, incomplete: true },
    }
}

fn push(actions: &mut Vec<&'static str>, action: &'static str) {
    if !actions.contains(&action) {
        actions.push(action);
    }
}

impl Walk {
    /// What macOS draws over the title bar, read the first time it is asked for in this snapshot.
    fn drawn_rects(&mut self) -> Vec<Rect> {
        let (pid, Home::Window(window)) = (self.pid, self.home) else { return Vec::new() };
        self.drawn.get_or_insert_with(|| windows::drawn_over_title_bar(pid, window)).clone()
    }

    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    /// Whether the deadline passed: the snapshot is then incomplete, and says it ran out of time.
    pub(crate) fn out_of_time(&mut self) -> bool {
        let late = self.expired();
        self.timed_out |= late;
        self.complete &= !late;
        late
    }

    /// Whether the walk can read nothing more: the deadline passed, or the node budget is spent. The snapshot then says
    /// which: it ran out of time, or it was cut (`truncated`).
    pub(crate) fn spent(&mut self) -> bool {
        if self.out_of_time() {
            return true;
        }
        let full = self.nodes >= MAX_NODES;
        self.truncated |= full;
        full
    }

    /// Keeps the walk out of `element`: its parent reads as if it did not list it.
    pub(crate) fn leave_out(&mut self, element: Element) {
        self.left_out.push(element);
    }

    /// Notes a read of an element that still exists and did not answer: the snapshot is no longer complete.
    pub(crate) fn lose(&mut self) {
        self.complete = false;
        self.lost += 1;
    }

    /// How many holes the read has so far: a read that adds one under a node lists only some of its children.
    pub(crate) fn holes(&self) -> usize {
        self.lost
    }

    /// Whether an attribute can be set. A stall leaves a hole in the read: a field the app did not answer about is not
    /// read-only.
    fn settable(&mut self, element: &Element, name: &str) -> bool {
        element.settable(name).unwrap_or_else(|error| {
            if missed(error) {
                self.lose();
            }
            false
        })
    }

    /// The actions a control takes, in the raw vocabulary, and the axes it scrolls along when it takes `Scroll`.
    fn actions(&mut self, element: &Element, read: &Read) -> (Vec<&'static str>, Vec<&'static str>) {
        let mut out = Vec::new();
        let role = read.role;
        let names = if roles::inert(role) {
            Vec::new()
        } else {
            element.actions().unwrap_or_else(|error| {
                if missed(error) {
                    self.lose();
                }
                Vec::new()
            })
        };
        let has = |name: &str| names.iter().any(|candidate| candidate == name);
        if has("AXPress")
            || has("AXOpen")
            || has("AXConfirm")
            || (matches!(role, "row" | "cell" | "treeitem" | "option" | "tab") && self.settable(element, "AXSelected"))
        {
            push(&mut out, "Click");
            if roles::toggleable(role) {
                push(&mut out, "Toggle");
            }
        }
        if has("AXShowMenu") && !matches!(role, "window" | "sheet" | "dialog" | "application") {
            push(&mut out, "RightClick");
        }
        if has("AXScrollToVisible") {
            push(&mut out, "ScrollTo");
        }
        // SwiftUI gives every scroll area the page actions, also one whose content fits: only a scroll bar says a scroll
        // area scrolls. A viewport swipe goes to the first node offered Scroll, so one that cannot scroll must not be.
        let (vertical, horizontal) = if role == "scrollarea" {
            (
                read.vertical_bar || crate::actions::scroll_bar(element, true).is_some(),
                read.horizontal_bar || crate::actions::scroll_bar(element, false).is_some(),
            )
        } else {
            (has("AXScrollDownByPage") || has("AXScrollUpByPage"), has("AXScrollLeftByPage") || has("AXScrollRightByPage"))
        };
        // A viewport swipe goes to the first node that scrolls along its axis: a carousel does not take a swipe down.
        let mut axes = Vec::new();
        if vertical {
            axes.push("vertical");
        }
        if horizontal {
            axes.push("horizontal");
        }
        if !axes.is_empty() {
            push(&mut out, "Scroll");
        }
        let value_settable = roles::bears_value(role) && self.settable(element, "AXValue");
        // A stepper steps toward a number only when it shows one.
        let steps = (has("AXIncrement") || has("AXDecrement")) && matches!(read.value, Some(Value::Number(_)));
        if steps || value_settable {
            push(&mut out, "SetValue");
        }
        if (role == "combobox" && (value_settable || read.ax_role == "AXPopUpButton")) || roles::collection(role) {
            push(&mut out, "Select");
        }
        if (roles::interactive(role) || roles::collection(role)) && self.settable(element, "AXFocused") {
            push(&mut out, "SetFocus");
        }
        // An AppKit password field takes keystrokes but restricts AXSelectedText: a value it lets be set says it takes text.
        let secure = read.subrole.as_deref() == Some("AXSecureTextField") || read.ax_role == "AXSecureTextField";
        if roles::takes_text(role) && ((secure && value_settable) || self.settable(element, "AXSelectedText")) {
            push(&mut out, "TypeText");
        }
        if can_expand(role, has("AXPress"), |name| self.settable(element, name)) {
            push(&mut out, "Expand");
            push(&mut out, "Collapse");
        }
        (out, axes)
    }

    /// The children of an element, at most `MAX_CHILDREN`, and how many it has.
    fn children(&mut self, element: &Element, role: &str) -> ChildrenRead<Element> {
        let read_all = || match element.attribute("AXChildren") {
            Ok(Value::Array(items)) => Ok(items.into_iter().filter_map(|item| if let Value::Element(element) = item { Some(element) } else { None }).collect()),
            Ok(_) => Ok(Vec::new()),
            Err(error) => Err(error),
        };
        let read = if roles::large(role) {
            large_children(
                MAX_CHILDREN,
                || self.out_of_time(),
                || element.count("AXChildren"),
                |start, max| element.elements_from("AXChildren", start, max),
                read_all,
            )
        } else {
            read_all_children(MAX_CHILDREN, read_all)
        };
        if read.transient {
            self.lose();
        }
        read
    }

    /// Reads one node and the levels under it. `None` for a node an interactive read leaves out, or one that is gone.
    /// `parent_level` is the parent's semantic depth (0 for the window root), `raw_depth` is the raw accessibility
    /// nesting depth (1 for the window root), and `clip` is the part of the screen the node can show in: the window,
    /// cut by every scroll area above it.
    pub(crate) fn node(&mut self, element: &Element, parent_level: usize, raw_depth: usize, root: bool, clip: Option<Rect>) -> Option<RawNode> {
        if self.nodes >= MAX_NODES {
            self.truncated = true;
            return None;
        }
        self.nodes += 1;
        let read = match read(element) {
            Ok(read) => read,
            // Still there, but the app did not answer: the read has a hole.
            Err(error) if !root && missed(error) => {
                self.lose();
                return None;
            }
            // Gone since its parent listed it, or an element that refuses reads: nothing a later read would find.
            Err(_) if !root => return None,
            // The window closed after it was found: no tree, rather than an empty one that reads as complete.
            Err(ax::AX_INVALID_ELEMENT) => return None,
            Err(error) => {
                if missed(error) {
                    self.lose();
                    self.root_unread = true;
                }
                Read {
                    role: "window",
                    ax_role: "AXWindow".into(),
                    subrole: None,
                    title: None,
                    description: None,
                    value: None,
                    identifier: None,
                    enabled: None,
                    focused: None,
                    selected: None,
                    expanded: None,
                    disclosing: None,
                    bounds: None,
                    placeholder: None,
                    help: None,
                    title_element: None,
                    vertical_bar: false,
                    horizontal_bar: false,
                    heading_level: None,
                }
            }
        };
        // The window's own title-bar buttons are window chrome, never the app's controls: the window names them
        // (`chrome`), so a button of the app's content with the same subrole (a tab's close button) stays. A window that
        // names none falls back to the subrole.
        let chrome = match &self.chrome {
            Some(chrome) => chrome.contains(element),
            None => roles::window_control_name(read.subrole.as_deref()).is_some(),
        } || system_title_bar_control(raw_depth == 2, &read.ax_role, read.bounds, self.title_bar, || self.drawn_rects());
        if !root && chrome {
            return None;
        }
        let role = if root && read.role == "unknown" { "window" } else { read.role };
        let secure = read.subrole.as_deref() == Some("AXSecureTextField") || read.ax_role == "AXSecureTextField";
        let (actions, scroll_axes) = self.actions(element, &read);

        // The name a control takes from its label element: a stall reading it leaves the name unknown, a hole in the read,
        // so a locator cannot take the control's absence by that name as proof.
        let labelled = match read.title_element.as_ref().map(label_of) {
            Some(Ok(text)) => text,
            Some(Err(_)) => {
                self.lose();
                None
            }
            None => None,
        };
        let text_value = if secure { None } else { shown_value(role, read.value.as_ref()) };
        let name = read
            .title
            .clone()
            .or(labelled)
            .or_else(|| read.description.clone())
            .or_else(|| if roles::text(role) { label(text_value.clone()) } else { None })
            .or_else(|| if roles::takes_text(role) { read.placeholder.clone() } else { None });
        let description = read.description.clone().filter(|description| Some(description) != name.as_ref());

        let mut states = Vec::new();
        // The app's focused element is the one source: a table's cells report the table's focus as their own.
        let focused = match &self.focused {
            Some(focused) => focused == element,
            None if self.focus_unknown => false,
            None => read.focused == Some(true),
        };
        if focused {
            states.push("focused");
        }
        if read.enabled == Some(false) {
            states.push("disabled");
        }
        if secure {
            states.push("secure");
        }
        let toggle = parse_toggle(read.value.as_ref());
        if expanded(role, read.expanded, read.disclosing, toggle) {
            states.push("expanded");
        }
        if roles::toggleable(role) {
            match toggle {
                Some(1) => states.push("checked"),
                Some(2) => states.push("indeterminate"),
                _ => {}
            }
        }
        if selected(role, read.selected, toggle) {
            states.push("selected");
        }
        if role == "button" && toggle == Some(1) && read.subrole.as_deref() == Some("AXToggleButton") {
            states.push("pressed");
        }
        if matches!(role, "textfield" | "combobox") && !actions.contains(&"SetValue") {
            states.push("readonly");
        }
        // A menu or a popover floats above the window, so the window's frame does not hide it.
        if let (false, Some(bounds), Some(clip)) = (root || floats(role), read.bounds, clip)
            && outside(bounds, clip)
        {
            states.push("offscreen");
        }

        // A table's row gets a ref whatever it offers: an NSTableView selects it through the table's AXSelectedRows,
        // which a tap uses, not an action of the row. So does an element whose one action scrolls it into view.
        let ref_id = if !root
            && (roles::interactive(role)
                || role == "row"
                || actions
                    .iter()
                    .any(|action| matches!(*action, "Click" | "SetValue" | "Select" | "Scroll" | "RightClick" | "TypeText" | "Expand" | "ScrollTo")))
        {
            let reference = format!("@{}:e{}", self.snapshot, self.refs.len() + 1);
            self.refs.push((reference.clone(), Entry { element: element.clone(), pid: self.pid, home: self.home }));
            Some(reference)
        } else {
            None
        };

        let mut node = RawNode {
            ref_id,
            role,
            name,
            value: text_value,
            description,
            hint: read.help.clone(),
            level: if role == "heading" { read.heading_level.or_else(|| level_of(read.value.clone())) } else { None },
            placeholder: read.placeholder.clone(),
            native_id: read.identifier.clone().map(|value| NativeId { kind: "ax_identifier", value }),
            states,
            available_actions: actions,
            scroll_axes,
            bounds: read.bounds,
            subtree_truncated: false,
            children_count: None,
            elided: 0,
            deferred: None,
            children: Vec::new(),
        };

        let inner = inner_clip(role, read.bounds, clip);
        let content_from = self.content.len();
        let (semantic_level, depth_stop) = depth_at(parent_level, raw_depth, self.max_depth, root, &node);
        if role == "scrollbar" {
            // A scroll bar's arrows and page areas are its parts, not controls of their own.
        } else if undrawn_row(&read.ax_role, node.states.contains(&"offscreen"), || element.count("AXVisibleChildren")) {
            // Its content is left out, as a list that adds rows as they scroll into view would show it: whole, not a
            // hole in the read. The row itself stays, hidden, so a scroll can bring it into view; `unread` says its
            // name, which a row takes from that content, is missing too, so it cannot stand for the row.
            node.states.push("unread");
        } else if depth_stop != DepthStop::Continue {
            let (count, stalled) = count_children_for_stop(
                || element.count("AXChildren"),
                || element.elements_from("AXChildren", 0, 1).map(|items| !items.is_empty()),
                || match element.attribute("AXChildren") {
                    Ok(Value::Array(items)) => Ok(items.into_iter().filter(|item| matches!(item, Value::Element(_))).count()),
                    Ok(_) => Ok(0),
                    Err(error) => Err(error),
                },
            );
            if stalled {
                self.lose();
                node.subtree_truncated = true;
            } else if count > 0 {
                if depth_stop == DepthStop::MaxDepth {
                    node.children_count = Some(count);
                } else {
                    node.subtree_truncated = true;
                    self.subtree_cut = true;
                }
            }
        } else if self.out_of_time() {
            node.subtree_truncated = match element.count("AXChildren") {
                Ok(count) => count > 0,
                Err(ax::AX_INVALID_ELEMENT | ax::AX_NO_VALUE | ax::AX_ATTRIBUTE_UNSUPPORTED) => false,
                Err(_) => true,
            };
        } else {
            let lost = self.lost;
            let was_timed_out = self.timed_out;
            let read = self.children(element, role);
            let (mut children, mut count) = (read.items, read.total);
            if !self.left_out.is_empty() {
                let listed = children.len();
                children.retain(|child| !self.left_out.contains(child));
                count = count.saturating_sub(listed - children.len());
            }
            if read.incomplete || count > children.len() {
                node.subtree_truncated = true;
                if count > MAX_CHILDREN || (!read.transient && (was_timed_out || !self.timed_out)) {
                    self.subtree_cut = true;
                }
            }
            let out_of_view = self.out_of_view(role, &children, inner);
            let mut listed = Vec::new();
            let mut pending = Vec::new();
            for (index, child) in children.iter().enumerate() {
                if out_of_view.get(index) == Some(&true) {
                    pending.push((index, child.clone()));
                    continue;
                }
                if self.out_of_time() {
                    node.subtree_truncated = true;
                    break;
                }
                if self.nodes >= MAX_NODES {
                    self.truncated = true;
                    node.subtree_truncated = true;
                    break;
                }
                if let Some(child) = self.node(child, semantic_level, raw_depth + 1, false, inner) {
                    node.children.push(child);
                    listed.push(index);
                }
            }
            if self.lost > lost {
                node.subtree_truncated = true;
            }
            self.defer(&mut node, semantic_level, raw_depth + 1, inner, listed, pending);
        }
        if node.name.is_none() && roles::named_by_content(role) {
            node.name = content_name(&self.content[content_from..]);
        }
        if roles::text(role)
            && let Some(name) = &node.name
        {
            self.content.push(name.clone());
        }

        if self.interactive
            && !root
            && node.ref_id.is_none()
            && node.children.is_empty()
            && node.elided == 0
            && !node.subtree_truncated
            && node.children_count.is_none()
            && !node.states.contains(&"secure")
        {
            return None;
        }
        Some(node)
    }
}

/// The name a row or cell takes from the text inside it, as an accessible name comes from content: every text, in
/// reading order, joined by spaces.
pub(crate) fn content_name(texts: &[String]) -> Option<String> {
    label(Some(texts.iter().map(|text| text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" ")))
}

impl Walk {
    /// A walk of elements at `home`, with nothing read yet.
    pub(crate) fn begin(request: &Request, home: Home) -> Self {
        let (focused, focus_unknown) = match Element::application(request.pid).attribute("AXFocusedUIElement") {
            Ok(Value::Element(focused)) => (Some(focused), false),
            Err(ax::AX_CANNOT_COMPLETE) => (None, true),
            _ => (None, false),
        };
        Self::focused_on(request, home, focused, focus_unknown)
    }

    /// A walk of elements at `home` whose app holds its focus in `focused`, or did not say where (`focus_unknown`).
    fn focused_on(request: &Request, home: Home, focused: Option<Element>, focus_unknown: bool) -> Self {
        Self {
            pid: request.pid,
            home,
            left_out: Vec::new(),
            snapshot: refs::snapshot_id(),
            max_depth: request.max_depth.max(1),
            interactive: request.interactive,
            offscreen_items: request.offscreen_items,
            deadline: request.deadline,
            focused,
            focus_unknown,
            title_bar: None,
            chrome: None,
            drawn: None,
            nodes: 0,
            complete: !focus_unknown,
            timed_out: false,
            root_unread: false,
            lost: 0,
            truncated: false,
            subtree_cut: false,
            refs: Vec::new(),
            content: Vec::new(),
            deferred: Vec::new(),
        }
    }

    /// The snapshot of a walk that read `tree`, its refs kept for the actions that name them.
    pub(crate) fn finish(mut self, mut tree: RawNode, window: Option<WindowRef>) -> RawSnapshot {
        collapse_transparent(&mut tree);
        let ref_count = self.refs.len();
        refs::insert_all(std::mem::take(&mut self.refs));
        RawSnapshot {
            snapshot_id: self.snapshot,
            complete: self.complete,
            timed_out: self.timed_out,
            root_unread: self.root_unread,
            truncated: self.truncated,
            subtree_cut: self.subtree_cut,
            ref_count,
            tree,
            window,
        }
    }
}

/// Accessibility permission taken away during a walk answers every read with an error the walk takes for an element's
/// own answer, and leaves it out: the tree would read as complete, and empty where it was not read.
pub(crate) fn still_trusted(what: &str) -> Outcome<()> {
    if ax::trusted() {
        return Ok(());
    }
    Err(Failure::refused(codes::PERM_DENIED, format!("this process lost its Accessibility permission while it read {what}")))
}

/// Reads window `id` of a process.
pub fn snapshot(request: Request, id: u32) -> Outcome<RawSnapshot> {
    let window = windows::find(request.pid, id)?;
    let window_bounds = window.frame().map(|(x, y, width, height)| Rect { x, y, width, height });
    let title = window.text("AXTitle");
    let mut walk = Walk::begin(&request, Home::Window(id));
    walk.chrome = window_chrome(&window);
    walk.title_bar = walk.chrome.as_deref().and_then(title_bar_band);
    // The window must answer: one that does not is gone, or its app is.
    match window.attribute("AXRole") {
        Ok(_) => {}
        Err(ax::AX_INVALID_ELEMENT) => return Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {id} closed"))),
        Err(ax::AX_CANNOT_COMPLETE) => {
            return Err(Failure::refused(codes::APP_UNRESPONSIVE, "the app did not answer in time").with_details(serde_json::json!({ "retryable": true })));
        }
        Err(ax::AX_API_DISABLED) => return Err(Failure::refused(codes::PERM_DENIED, "this process has no Accessibility permission")),
        Err(_) => {}
    }
    let tree = walk
        .node(&window, 0, 1, true, window_bounds)
        .map(|mut tree| {
            walk.fill(&mut tree);
            tree
        })
        .ok_or_else(|| Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {id} could not be read")));
    still_trusted("the window")?;
    Ok(walk.finish(tree?, Some(WindowRef { id: id.to_string(), title })))
}

#[cfg(test)]
mod tests {
    use super::{
        ChildrenRead, DepthStop, MAX_NODES, MAX_RAW_DEPTH, NativeId, RawNode, Request, Walk, collapse_transparent, content_name, count_children_for_stop,
        depth_at, expanded, inner_clip, large_children, level_of, missed, outside, selected, shown_value, transparent_wrapper, undrawn_row,
    };
    use crate::ax;
    use crate::refs::Home;
    use crate::windows::Rect;
    use std::time::{Duration, Instant};

    #[test]
    fn spends_a_walk_at_the_node_budget_as_a_cut_read_and_at_the_deadline_as_a_late_one() {
        let request = |deadline| Request { pid: 0, max_depth: 8, interactive: false, offscreen_items: false, deadline };
        let mut walk = Walk::focused_on(&request(Instant::now() + Duration::from_secs(60)), Home::StatusItems, None, false);
        assert!(!walk.spent());
        walk.nodes = MAX_NODES - 1;
        assert!(!walk.spent());
        walk.nodes = MAX_NODES;
        assert!(walk.spent());
        assert!(walk.truncated && !walk.timed_out);
        let mut late = Walk::focused_on(&request(Instant::now()), Home::StatusItems, None, false);
        assert!(late.spent());
        assert!(late.timed_out && !late.complete && !late.truncated);
    }

    #[test]
    fn names_a_row_from_the_text_inside_it() {
        let texts = |items: &[&str]| items.iter().map(|text| (*text).to_owned()).collect::<Vec<_>>();
        assert_eq!(content_name(&texts(&["Item 1"])).as_deref(), Some("Item 1"));
        assert_eq!(content_name(&texts(&["Invoice 42", " ", "Paid "])).as_deref(), Some("Invoice 42 Paid"));
        assert_eq!(content_name(&texts(&[])), None);
        assert_eq!(content_name(&texts(&["  "])), None);
    }

    const WINDOW: Rect = Rect { x: 0.0, y: 0.0, width: 800.0, height: 600.0 };

    #[test]
    fn reads_a_heading_level_only_from_a_whole_number_from_one() {
        assert_eq!(level_of(Some(ax::Value::Number(2.0))), Some(2));
        for value in [Some(ax::Value::Number(0.0)), Some(ax::Value::Number(1.5)), Some(ax::Value::Number(-1.0)), Some(ax::Value::Bool(true)), None] {
            assert_eq!(level_of(value), None);
        }
    }

    #[test]
    fn reads_a_headings_number_as_its_level_and_not_its_text() {
        let level = ax::Value::Number(2.0);
        assert_eq!(shown_value("heading", Some(&level)), None);
        assert_eq!(level_of(Some(level.clone())), Some(2));
        assert_eq!(shown_value("heading", Some(&ax::Value::Text("Settings".into()))).as_deref(), Some("Settings"));
        assert_eq!(shown_value("statictext", Some(&level)).as_deref(), Some("2"));
        assert_eq!(shown_value("slider", Some(&level)).as_deref(), Some("2"));
        assert_eq!(shown_value("heading", None), None);
    }

    #[test]
    fn reads_a_node_past_the_clip_as_outside() {
        assert!(outside(Rect { x: 0.0, y: 700.0, width: 100.0, height: 20.0 }, WINDOW));
        assert!(!outside(Rect { x: 10.0, y: 10.0, width: 100.0, height: 20.0 }, WINDOW));
    }

    #[test]
    fn leaves_out_the_content_of_a_scrolled_out_row_its_list_draws_none_of() {
        assert!(undrawn_row("AXRow", true, || Ok(0)));
        // On screen, drawn, or a row that cannot say: read whole.
        assert!(!undrawn_row("AXRow", false, || Ok(0)));
        assert!(!undrawn_row("AXRow", true, || Ok(1)));
        assert!(!undrawn_row("AXRow", true, || Err(ax::AX_ATTRIBUTE_UNSUPPORTED)));
        assert!(!undrawn_row("AXRow", true, || Err(ax::AX_CANNOT_COMPLETE)));
        // Only a row: a scrolled-out group keeps its content.
        assert!(!undrawn_row("AXGroup", true, || Ok(0)));
        // An on-screen row is never asked.
        assert!(!undrawn_row("AXRow", false, || panic!("read AXVisibleChildren of a row on screen")));
    }

    #[test]
    fn counts_only_a_stall_as_a_hole_in_the_read() {
        assert!(missed(ax::AX_CANNOT_COMPLETE));
        for error in [ax::AX_INVALID_ELEMENT, ax::AX_NO_VALUE, ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_FAILURE, ax::AX_NOT_IMPLEMENTED] {
            assert!(!missed(error), "{error}");
        }
    }

    #[test]
    fn reads_a_disclosure_triangle_by_its_value_and_no_menu_item_as_selected() {
        assert!(expanded("disclosure", None, None, Some(1)));
        assert!(!expanded("disclosure", None, None, Some(0)));
        assert!(!expanded("checkbox", None, None, Some(1)));
        assert!(expanded("treeitem", Some(true), None, None));
        // An outline row has no AXExpanded and says it shows its children as AXDisclosing.
        assert!(expanded("treeitem", None, Some(true), None));
        assert!(!expanded("treeitem", None, Some(false), None));
        assert!(!expanded("treeitem", Some(false), Some(true), None));
        assert!(super::can_expand("treeitem", false, |name| name == "AXDisclosing"));
        assert!(!super::can_expand("treeitem", false, |_| false));
        assert!(!selected("menuitem", Some(true), None));
        assert!(selected("row", Some(true), None));
        // An AppKit tab is the active one by its value, and no other role is selected by it.
        assert!(selected("tab", None, Some(1)));
        assert!(!selected("tab", None, Some(0)));
        assert!(!selected("radiobutton", None, Some(1)));
    }

    #[test]
    fn can_expand_short_circuits_before_probing_ax_attributes() {
        let mut probed = Vec::new();
        assert!(!super::can_expand("button", true, |name| {
            probed.push(name.to_owned());
            true
        }));
        assert!(probed.is_empty());

        assert!(super::can_expand("disclosure", true, |name| {
            probed.push(name.to_owned());
            false
        }));
        assert!(probed.is_empty());

        assert!(super::can_expand("combobox", false, |name| {
            probed.push(name.to_owned());
            name == "AXExpanded"
        }));
        assert_eq!(probed, vec!["AXExpanded"]);

        probed.clear();
        assert!(super::can_expand("treeitem", false, |name| {
            probed.push(name.to_owned());
            name == "AXDisclosing"
        }));
        assert_eq!(probed, vec!["AXExpanded", "AXDisclosing"]);

        probed.clear();
        assert!(!super::can_expand("treeitem", false, |name| {
            probed.push(name.to_owned());
            false
        }));
        assert_eq!(probed, vec!["AXExpanded", "AXDisclosing"]);
    }

    #[test]
    fn leaves_a_popover_or_menu_past_the_window_unclipped() {
        // A SwiftUI popover hangs off its window: its text sits above the window's top edge.
        let above = Rect { x: 10.0, y: -37.0, width: 100.0, height: 20.0 };
        assert!(outside(above, inner_clip("group", None, Some(WINDOW)).expect("the window's clip")));
        assert_eq!(inner_clip("popover", None, Some(WINDOW)), None);
        assert_eq!(inner_clip("menu", None, Some(WINDOW)), None);
    }

    #[test]
    fn reads_a_box_state_from_a_number_a_boolean_or_a_word() {
        use super::parse_toggle;
        use crate::ax::Value;
        assert_eq!(parse_toggle(Some(&Value::Text("on".into()))), Some(1));
        assert_eq!(parse_toggle(Some(&Value::Text("off".into()))), Some(0));
        assert_eq!(parse_toggle(Some(&Value::Text("mixed".into()))), Some(2));
        assert_eq!(parse_toggle(Some(&Value::Number(1.0))), Some(1));
        assert_eq!(parse_toggle(Some(&Value::Bool(false))), Some(0));
        assert_eq!(parse_toggle(Some(&Value::Text("maybe".into()))), None);
    }

    #[test]
    fn never_reads_a_zero_size_node_as_outside() {
        // An open context menu on macOS 27: its `AXMenu` is 0x0 at the screen's corner, its items are in the window.
        assert!(!outside(Rect { x: 0.0, y: 1080.0, width: 0.0, height: 0.0 }, WINDOW));
    }

    #[test]
    fn skips_transparent_wrappers_for_max_depth_while_keeping_semantic_nodes_and_raw_cap() {
        let anonymous_group = RawNode { role: "group", ..RawNode::default() };
        assert!(transparent_wrapper(&anonymous_group));

        // 30 nested anonymous wrappers do not spend semantic max_depth = 24.
        let mut level = 1;
        for raw_depth in 2..=31 {
            let (next_level, stop) = depth_at(level, raw_depth, 24, false, &anonymous_group);
            assert_eq!((next_level, stop), (1, DepthStop::Continue));
            level = next_level;
        }
        // A control nested inside those 30 wrappers sits at semantic level 2 and is not truncated.
        let button = RawNode { role: "button", ref_id: Some("@s:e1".into()), ..RawNode::default() };
        assert_eq!(depth_at(level, 32, 24, false, &button), (2, DepthStop::Continue));

        // Any identity, name, value, ref, secure state, non-wrapper role, or root spends a semantic level.
        let non_wrappers = [
            RawNode { role: "group", name: Some("Sidebar".into()), ..RawNode::default() },
            RawNode { role: "group", value: Some("hello".into()), ..RawNode::default() },
            RawNode { role: "group", ref_id: Some("@s:e2".into()), ..RawNode::default() },
            RawNode { role: "group", native_id: Some(NativeId { kind: "ax_identifier", value: "pane".into() }), ..RawNode::default() },
            RawNode { role: "group", states: vec!["secure"], ..RawNode::default() },
            RawNode { role: "scrollarea", ..RawNode::default() },
        ];
        for node in &non_wrappers {
            assert!(!transparent_wrapper(node), "role={}", node.role);
            assert_eq!(depth_at(23, 24, 24, false, node), (24, DepthStop::MaxDepth));
        }

        // Root always spends level 1; max_depth = 1 stops at root with MaxDepth.
        assert_eq!(depth_at(0, 1, 1, true, &anonymous_group), (1, DepthStop::MaxDepth));
        // Cyclic transparent wrappers stop fail-closed with RawDepthCap (not MaxDepth).
        assert_eq!(depth_at(1, MAX_RAW_DEPTH, 24, false, &anonymous_group), (1, DepthStop::RawDepthCap));
    }

    #[test]
    fn collapses_deep_transparent_wrappers_for_napi_serialization_and_propagates_truncation_and_visibility() {
        fn json_depth(value: &serde_json::Value) -> usize {
            match value {
                serde_json::Value::Array(items) => 1 + items.iter().map(json_depth).max().unwrap_or(0),
                serde_json::Value::Object(map) => 1 + map.values().map(json_depth).max().unwrap_or(0),
                _ => 0,
            }
        }

        // 80 nested anonymous groups (which would otherwise exceed NAPI's 128 JSON nesting limit)
        // collapse into the parent while preserving semantic children, offscreen state, and subtree_truncated.
        let mut inner = RawNode { role: "button", name: Some("Save".into()), ref_id: Some("@s:e1".into()), ..RawNode::default() };
        for i in 0..80 {
            let mut wrapper = RawNode { role: "group", children: vec![inner], ..RawNode::default() };
            if i == 10 {
                wrapper.states.push("offscreen");
            }
            if i == 0 {
                wrapper.subtree_truncated = true;
            }
            inner = wrapper;
        }
        let mut root = RawNode { role: "window", name: Some("App".into()), children: vec![inner], ..RawNode::default() };
        collapse_transparent(&mut root);
        assert!(root.subtree_truncated);
        assert_eq!(root.children.len(), 1);
        assert_eq!(root.children[0].role, "button");
        assert_eq!(root.children[0].name.as_deref(), Some("Save"));
        assert!(root.children[0].states.contains(&"offscreen"));

        let value = serde_json::to_value(&root).expect("serializes to JSON");
        assert!(json_depth(&value) < 16, "collapsed tree JSON depth should stay tiny, got {}", json_depth(&value));
    }

    #[test]
    fn reads_large_containers_across_pages_and_falls_back_without_false_truncation() {
        let never = || false;
        // Fast path: single ranged read requests up to max_children and returns all items without fallback.
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, max| {
                assert_eq!((start, max), (0, 8_000));
                Ok(vec!["a", "b", "c"])
            },
            || panic!("unexpected fallback"),
        );
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c"], total: 3, transient: false, incomplete: false });

        // Children added after count() are still captured on a single ranged read up to max_children.
        let read = large_children(
            8_000,
            never,
            || Ok(2),
            |start, max| {
                assert_eq!((start, max), (0, 8_000));
                Ok(vec!["a", "b", "c"])
            },
            || panic!("unexpected fallback"),
        );
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c"], total: 3, transient: false, incomplete: false });

        // Multi-page ranged read: re-reads 1 boundary element across pages and validates atomically against AXChildren.
        let backing = ["a", "b", "c", "d", "e"];
        let mut calls = 0;
        let read = large_children(
            8_000,
            never,
            || Ok(backing.len()),
            |start, _max| {
                calls += 1;
                let end = (start + 3).min(backing.len());
                Ok(backing[start..end].to_vec())
            },
            || Ok(backing.to_vec()),
        );
        assert_eq!(calls, 2);
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c", "d", "e"], total: 5, transient: false, incomplete: false });

        // Multi-page container that grew after count() (3 -> 4 with appended secure child):
        // atomic AXChildren validation captures the appended secure child instead of omitting it.
        let grown = ["a", "b", "c", "secure"];
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, _max| {
                let end = (start + 2).min(grown.len());
                Ok(grown[start..end].to_vec())
            },
            || Ok(grown.to_vec()),
        );
        assert_eq!(read, ChildrenRead { items: vec!["a", "b", "c", "secure"], total: 4, transient: false, incomplete: false });

        // Small container where ranged read returns fewer items than count (or fails):
        // falls back to AXChildren and avoids false count > children.len() truncation.
        let read = large_children(8_000, never, || Ok(3), |start, _| Ok(if start == 0 { vec!["a", "b"] } else { vec!["b"] }), || Ok(vec!["a", "b"]));
        assert_eq!(read, ChildrenRead { items: vec!["a", "b"], total: 2, transient: false, incomplete: false });

        let read = large_children(8_000, never, || Ok(2), |_, _| Err(ax::AX_ATTRIBUTE_UNSUPPORTED), || Ok(vec!["file1", "file2"]));
        assert_eq!(read, ChildrenRead { items: vec!["file1", "file2"], total: 2, transient: false, incomplete: false });

        // Count unsupported falls back to AXChildren with duplicate validation.
        let read = large_children(8_000, never, || Err(ax::AX_NOT_IMPLEMENTED), |_, _| panic!("unexpected range"), || Ok(vec!["row1"]));
        assert_eq!(read, ChildrenRead { items: vec!["row1"], total: 1, transient: false, incomplete: false });
        let dup_read = large_children(8_000, never, || Err(ax::AX_NOT_IMPLEMENTED), |_, _| panic!("unexpected range"), || Ok(vec!["btn", "btn"]));
        assert_eq!(dup_read, ChildrenRead { items: vec!["btn"], total: 2, transient: true, incomplete: true });

        // Gone element during ranged read or fallback leaves no false truncation.
        let read = large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_INVALID_ELEMENT), || panic!("unexpected fallback"));
        assert_eq!(read, ChildrenRead { items: vec![], total: 0, transient: false, incomplete: false });
        let read = large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_FAILURE), || Err(ax::AX_INVALID_ELEMENT));
        assert_eq!(read, ChildrenRead { items: vec![], total: 0, transient: false, incomplete: false });
    }

    #[test]
    fn fails_closed_on_stalls_overlaps_deadlines_and_failed_fallbacks_in_large_containers() {
        let never = || false;
        // Count exceeding max_children keeps genuine truncation and skips full AXChildren fallback.
        let read = large_children(
            2,
            never,
            || Ok(5),
            |start, max| {
                assert_eq!((start, max), (0, 2));
                Ok(vec!["a", "b"])
            },
            || panic!("must not read all children past max_children"),
        );
        assert!(read.total > read.items.len());
        assert_eq!(read, ChildrenRead { items: vec!["a", "b"], total: 5, transient: false, incomplete: false });

        // Stalls in count, range, or fallback always report transient = true (fail-closed, retryable).
        assert!(large_children::<&str>(8_000, never, || Err(ax::AX_CANNOT_COMPLETE), |_, _| Ok(vec![]), || Ok(vec![])).transient);
        assert!(large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_CANNOT_COMPLETE), || Ok(vec![])).transient);
        assert!(large_children::<&str>(8_000, never, || Ok(2), |_, _| Err(ax::AX_FAILURE), || Err(ax::AX_CANNOT_COMPLETE)).transient);

        // Failed whole-array fallback (including AX_ATTRIBUTE_UNSUPPORTED and AX_NO_VALUE) preserves
        // already-read children (such as a secure field) and keeps total > items.len() fail-closed.
        for fallback_error in [ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_NO_VALUE, ax::AX_FAILURE] {
            let mut calls = 0;
            let read = large_children(
                8_000,
                never,
                || Ok(3),
                |_, _| {
                    calls += 1;
                    if calls == 1 { Ok(vec!["secure"]) } else { Err(ax::AX_FAILURE) }
                },
                || Err(fallback_error),
            );
            assert_eq!(read, ChildrenRead { items: vec!["secure"], total: 3, transient: false, incomplete: true });
            assert!(read.total > read.items.len());
        }

        // Contradictory whole-array fallback (omitting an already-read secure child or containing duplicates)
        // never drops the secure child and stays fail-closed (incomplete: true, transient: true so locate retries).
        for contradictory_full in [vec!["a", "b"], vec!["a", "a", "b"]] {
            let mut calls = 0;
            let read = large_children(
                8_000,
                never,
                || Ok(3),
                |_, _| {
                    calls += 1;
                    if calls == 1 { Ok(vec!["a", "secure"]) } else { Err(ax::AX_FAILURE) }
                },
                || Ok(contradictory_full.clone()),
            );
            assert!(read.incomplete);
            assert!(read.transient);
            assert!(read.items.contains(&"secure"));
        }

        // Repeated ranged pages never falsely satisfy count; they fall back to AXChildren
        // when within max_children, or stay fail-closed if fallback fails.
        let read = large_children(8_000, never, || Ok(3), |_, _| Ok(vec!["a"]), || Ok(vec!["a", "secure", "c"]));
        assert_eq!(read, ChildrenRead { items: vec!["a", "secure", "c"], total: 3, transient: false, incomplete: false });

        // Duplicate elements inside a ranged page fail closed when fallback fails.
        let read = large_children(8_000, never, || Ok(3), |_, _| Ok(vec!["a", "b", "a"]), || Err(ax::AX_FAILURE));
        assert_eq!(read, ChildrenRead { items: vec!["a", "b"], total: 3, transient: true, incomplete: true });

        // Live list shifting across a page boundary ([a, b, secure] -> [b, secure, c]) is caught by
        // the boundary element mismatch, preserves the secure child, and fails closed as transient.
        let mut calls = 0;
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, _| {
                calls += 1;
                if calls == 1 {
                    assert_eq!(start, 0);
                    Ok(vec!["a", "b"])
                } else {
                    assert_eq!(start, 1);
                    Ok(vec!["secure", "c"])
                }
            },
            || Ok(vec!["b", "secure", "c"]),
        );
        assert!(read.incomplete);
        assert!(read.transient);
        assert!(read.items.contains(&"secure"));

        // Reorder preserving the boundary element ([a, b, secure] -> [secure, b, d]) is caught by
        // the atomic AXChildren validation after multi-page assembly, preserves secure, and fails closed.
        let mut calls = 0;
        let read = large_children(
            8_000,
            never,
            || Ok(3),
            |start, _| {
                calls += 1;
                if calls == 1 {
                    assert_eq!(start, 0);
                    Ok(vec!["a", "b"])
                } else {
                    assert_eq!(start, 1);
                    Ok(vec!["b", "d"])
                }
            },
            || Ok(vec!["secure", "b", "d"]),
        );
        assert!(read.incomplete);
        assert!(read.transient);
        assert!(read.items.contains(&"secure"));

        // Deadline expiration stops further ranged pages and skips the fallback read.
        let mut checks = 0;
        let mut range_calls = 0;
        let read = large_children(
            8_000,
            || {
                checks += 1;
                checks > 1
            },
            || Ok(5),
            |start, _| {
                range_calls += 1;
                assert_eq!(start, 0);
                Ok(vec!["a"])
            },
            || panic!("must not call fallback after deadline"),
        );
        assert_eq!(range_calls, 1);
        assert_eq!(read, ChildrenRead { items: vec!["a"], total: 5, transient: false, incomplete: true });

        // Deadline expiration before fallback skips all().
        let expired = std::cell::Cell::new(false);
        let read = large_children::<&str>(
            8_000,
            || expired.get(),
            || Ok(3),
            |_, _| {
                expired.set(true);
                Err(ax::AX_FAILURE)
            },
            || panic!("must not call fallback after deadline"),
        );
        assert_eq!(read, ChildrenRead { items: vec![], total: 3, transient: false, incomplete: true });
    }

    #[test]
    fn counts_children_at_depth_stop_when_count_is_unsupported_and_fails_closed() {
        // Fast path: count() succeeds.
        assert_eq!(count_children_for_stop(|| Ok(4), || panic!("unexpected range"), || panic!("unexpected all")), (4, false));
        assert_eq!(count_children_for_stop(|| Ok(0), || panic!("unexpected range"), || panic!("unexpected all")), (0, false));

        // Unsupported count() falls back to 1-element range check, then whole AXChildren.
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Ok(true), || panic!("unexpected all")), (1, false));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Ok(false), || Ok(2)), (2, false));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Err(ax::AX_NO_VALUE), || Ok(1)), (1, false));

        // Leaf elements whose count, range, and AXChildren all answer unsupported or AX_FAILURE report 0,
        // matching read_all_children so SwiftUI leaves at maxDepth do not falsely report max_depth truncation.
        assert_eq!(
            count_children_for_stop(|| Err(ax::AX_ATTRIBUTE_UNSUPPORTED), || Err(ax::AX_ATTRIBUTE_UNSUPPORTED), || Err(ax::AX_ATTRIBUTE_UNSUPPORTED)),
            (0, false)
        );
        assert_eq!(count_children_for_stop(|| Err(ax::AX_FAILURE), || Err(ax::AX_FAILURE), || Err(ax::AX_FAILURE)), (0, false));

        // Stalls report stalled = true (fail-closed).
        assert_eq!(count_children_for_stop(|| Err(ax::AX_CANNOT_COMPLETE), || Ok(false), || Ok(0)), (0, true));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Err(ax::AX_CANNOT_COMPLETE), || Ok(0)), (0, true));
        assert_eq!(count_children_for_stop(|| Err(ax::AX_NOT_IMPLEMENTED), || Ok(false), || Err(ax::AX_CANNOT_COMPLETE)), (0, true));
    }
}
