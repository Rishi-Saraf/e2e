//! One window's UI Automation tree, read into the raw snapshot shape
//! `nodes.ts` projects: a node per element of the control view, a ref for
//! every control, and the tree cut where the depth limit, the node budget,
//! or the deadline stops it. Each level is one request to the app, which
//! answers every property the driver reads of its children at once (a
//! cache request). The menus and drop-down lists the window shows are
//! popups of their own on Windows; each is read as a child of the window it
//! shows over (`window_list::popups`).

use super::roles::{self, Traits};
use super::uia::{self, Element};
use super::window_list::{self, Rect};
use crate::failure::{Failure, Outcome, codes};
use crate::refs::{self, Entry, Home};
use crate::roles::{bears_value, collection, expandable, interactive, named_by_content, takes_text, text, toggleable};
use serde::Serialize;
use std::time::Instant;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::*;

/// The most nodes one snapshot reads; a window with more is read in part (`truncated`).
const MAX_NODES: usize = 8_000;

/// The most children read under one node; the rest are left out, and the node says so.
const MAX_CHILDREN: usize = MAX_NODES;

/// Every property one request reads of a node.
const PROPERTIES: [UIA_PROPERTY_ID; 31] = [
    UIA_ControlTypePropertyId,
    UIA_NamePropertyId,
    UIA_AutomationIdPropertyId,
    UIA_IsEnabledPropertyId,
    UIA_HasKeyboardFocusPropertyId,
    UIA_IsKeyboardFocusablePropertyId,
    UIA_IsOffscreenPropertyId,
    UIA_BoundingRectanglePropertyId,
    UIA_HelpTextPropertyId,
    UIA_IsPasswordPropertyId,
    UIA_NativeWindowHandlePropertyId,
    UIA_FullDescriptionPropertyId,
    UIA_HeadingLevelPropertyId,
    UIA_IsInvokePatternAvailablePropertyId,
    UIA_IsTogglePatternAvailablePropertyId,
    UIA_IsValuePatternAvailablePropertyId,
    UIA_IsRangeValuePatternAvailablePropertyId,
    UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_IsSelectionItemPatternAvailablePropertyId,
    UIA_IsSelectionPatternAvailablePropertyId,
    UIA_IsScrollPatternAvailablePropertyId,
    UIA_IsScrollItemPatternAvailablePropertyId,
    UIA_ValueValuePropertyId,
    UIA_ValueIsReadOnlyPropertyId,
    UIA_RangeValueValuePropertyId,
    UIA_RangeValueIsReadOnlyPropertyId,
    UIA_ToggleToggleStatePropertyId,
    UIA_ExpandCollapseExpandCollapseStatePropertyId,
    UIA_SelectionItemIsSelectedPropertyId,
    UIA_ScrollVerticallyScrollablePropertyId,
    UIA_ScrollHorizontallyScrollablePropertyId,
];

#[derive(Serialize)]
pub struct NativeId {
    kind: &'static str,
    value: String,
}

/// One node of a snapshot, as `nodes.ts` reads it.
#[derive(Serialize)]
pub struct RawNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    ref_id: Option<String>,
    role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_id: Option<NativeId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    states: Vec<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    available_actions: Vec<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    scroll_axes: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bounds: Option<Rect>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    subtree_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    children_count: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<RawNode>,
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
    /// element that still exists.
    complete: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    timed_out: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    root_unread: bool,
    truncated: bool,
    ref_count: usize,
    tree: RawNode,
    window: WindowRef,
}

/// What a snapshot is asked for.
pub struct Request {
    pub pid: i32,
    pub window: u32,
    pub max_depth: usize,
    /// Keep only controls and the nodes that hold them.
    pub interactive: bool,
    pub deadline: Instant,
}

/// What one element answered.
struct Read {
    role: &'static str,
    name: Option<String>,
    automation_id: Option<String>,
    enabled: bool,
    focused: bool,
    focusable: bool,
    offscreen: bool,
    bounds: Option<Rect>,
    help: Option<String>,
    description: Option<String>,
    heading: Option<u32>,
    password: bool,
    native: Option<HWND>,
    invoke: bool,
    toggle: bool,
    value_pattern: bool,
    range: bool,
    expand: bool,
    selection_item: bool,
    selection: bool,
    scroll: bool,
    scroll_item: bool,
    value: Option<String>,
    value_read_only: bool,
    range_value: Option<f64>,
    range_read_only: bool,
    toggle_state: Option<i32>,
    expand_state: Option<i32>,
    selected: bool,
    vertical: bool,
    horizontal: bool,
}

/// A label: a whitespace-only one is no label.
fn label(text: Option<String>) -> Option<String> {
    text.filter(|text| !text.trim().is_empty())
}

fn flag(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> bool {
    uia::cached(element, property).boolean().unwrap_or(false)
}

fn string(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> Option<String> {
    label(uia::cached(element, property).text().map(str::to_owned))
}

/// Reads one element's cached properties. A property of a control pattern is read only where the element offers the
/// pattern: for one it does not, UI Automation answers the property's default (a range value of 0, an empty value),
/// which would read as the control's own.
fn read(element: &IUIAutomationElement) -> Read {
    let control_type = UIA_CONTROLTYPE_ID(uia::cached(element, UIA_ControlTypePropertyId).int().unwrap_or(0));
    let heading = uia::cached(element, UIA_HeadingLevelPropertyId).int().and_then(roles::heading_level);
    let selection = flag(element, UIA_IsSelectionPatternAvailablePropertyId);
    let role = roles::role(control_type, &Traits { selects: selection, heading });
    let bounds = unsafe { element.CachedBoundingRectangle() }.ok().map(Rect::from_rect).filter(|rect| rect.width > 0.0 || rect.height > 0.0);
    let native = unsafe { element.CachedNativeWindowHandle() }.ok().filter(|hwnd| !hwnd.is_invalid());
    let toggle = flag(element, UIA_IsTogglePatternAvailablePropertyId);
    let value_pattern = flag(element, UIA_IsValuePatternAvailablePropertyId);
    let range = flag(element, UIA_IsRangeValuePatternAvailablePropertyId);
    let expand = flag(element, UIA_IsExpandCollapsePatternAvailablePropertyId);
    let selection_item = flag(element, UIA_IsSelectionItemPatternAvailablePropertyId);
    let scroll = flag(element, UIA_IsScrollPatternAvailablePropertyId);
    Read {
        role,
        name: string(element, UIA_NamePropertyId),
        automation_id: string(element, UIA_AutomationIdPropertyId),
        enabled: uia::cached(element, UIA_IsEnabledPropertyId).boolean().unwrap_or(true),
        focused: flag(element, UIA_HasKeyboardFocusPropertyId),
        focusable: flag(element, UIA_IsKeyboardFocusablePropertyId),
        offscreen: flag(element, UIA_IsOffscreenPropertyId),
        bounds,
        help: string(element, UIA_HelpTextPropertyId),
        description: string(element, UIA_FullDescriptionPropertyId),
        heading,
        password: flag(element, UIA_IsPasswordPropertyId),
        native,
        invoke: flag(element, UIA_IsInvokePatternAvailablePropertyId),
        toggle,
        value_pattern,
        range,
        expand,
        selection_item,
        selection,
        scroll,
        scroll_item: flag(element, UIA_IsScrollItemPatternAvailablePropertyId),
        value: if value_pattern { uia::cached(element, UIA_ValueValuePropertyId).text().map(str::to_owned) } else { None },
        value_read_only: value_pattern && flag(element, UIA_ValueIsReadOnlyPropertyId),
        range_value: if range { uia::cached(element, UIA_RangeValueValuePropertyId).number() } else { None },
        range_read_only: range && flag(element, UIA_RangeValueIsReadOnlyPropertyId),
        toggle_state: if toggle { uia::cached(element, UIA_ToggleToggleStatePropertyId).int() } else { None },
        expand_state: if expand { uia::cached(element, UIA_ExpandCollapseExpandCollapseStatePropertyId).int() } else { None },
        selected: selection_item && flag(element, UIA_SelectionItemIsSelectedPropertyId),
        vertical: scroll && flag(element, UIA_ScrollVerticallyScrollablePropertyId),
        horizontal: scroll && flag(element, UIA_ScrollHorizontallyScrollablePropertyId),
    }
}

/// The request that reads every property in `PROPERTIES` of the elements it finds.
pub fn cache_request(automation: &IUIAutomation) -> windows::core::Result<IUIAutomationCacheRequest> {
    let request = unsafe { automation.CreateCacheRequest() }?;
    for property in PROPERTIES {
        unsafe { request.AddProperty(property) }?;
    }
    Ok(request)
}

/// The actions a control takes, in the raw vocabulary, and the axes it scrolls along when it takes `Scroll`.
fn actions(read: &Read) -> (Vec<&'static str>, Vec<&'static str>) {
    let role = read.role;
    let mut out = Vec::new();
    if crate::roles::inert(role) || (matches!(role, "window" | "statictext" | "heading" | "image") && !read.invoke) {
        return (out, Vec::new());
    }
    let picks = read.selection_item && matches!(role, "row" | "cell" | "treeitem" | "option" | "tab" | "radiobutton" | "listitem");
    let expands = read.expand && read.expand_state != Some(ExpandCollapseState_LeafNode.0);
    if read.invoke || read.toggle || picks || (expands && matches!(role, "combobox" | "menuitem" | "menubutton" | "button")) {
        out.push("Click");
        if toggleable(role) && (read.toggle || picks) {
            out.push("Toggle");
        }
    }
    // A context menu is asked of a control's own window, which only a Win32 control has.
    if read.native.is_some() && !matches!(role, "window" | "group" | "unknown" | "titlebar") {
        out.push("RightClick");
    }
    if read.scroll_item {
        out.push("ScrollTo");
    }
    let mut axes = Vec::new();
    if read.scroll && read.vertical {
        axes.push("vertical");
    }
    if read.scroll && read.horizontal {
        axes.push("horizontal");
    }
    if !axes.is_empty() {
        out.push("Scroll");
    }
    let value_settable = read.value_pattern && !read.value_read_only;
    let range_settable = read.range && !read.range_read_only;
    if (value_settable && (bears_value(role) || role == "textfield")) || range_settable {
        out.push("SetValue");
    }
    if role == "combobox" || (collection(role) && read.selection) {
        out.push("Select");
    }
    if read.focusable && read.enabled && (interactive(role) || collection(role)) {
        out.push("SetFocus");
    }
    if takes_text(role) && read.focusable && read.enabled && (role != "combobox" || value_settable) && !(read.value_pattern && read.value_read_only) {
        out.push("TypeText");
    }
    if expands && expandable(role) {
        out.push("Expand");
        out.push("Collapse");
    }
    (out, axes)
}

/// The value a node shows, in the raw shape: a field's text, a slider's number, a combo box's choice. A password
/// field's is never read.
fn shown_value(read: &Read) -> Option<String> {
    if read.password || text(read.role) {
        return None;
    }
    match read.role {
        "slider" | "incrementor" | "progressbar" | "scrollbar" => read.range_value.map(format_number).or_else(|| read.value.clone()),
        "checkbox" | "radiobutton" | "switch" => None,
        _ => read.value.clone(),
    }
}

/// A number as JavaScript prints it: no `.0` on a whole one.
fn format_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 { format!("{}", value as i64) } else { value.to_string() }
}

/// Whether `inner` shows in none of `clip`.
fn outside(inner: Rect, clip: Rect) -> bool {
    inner.x + inner.width <= clip.x || inner.y + inner.height <= clip.y || inner.x >= clip.x + clip.width || inner.y >= clip.y + clip.height
}

fn intersect(a: Rect, b: Rect) -> Rect {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    Rect { x, y, width: (right - x).max(0.0), height: (bottom - y).max(0.0) }
}

/// The names of the texts inside a node, in reading order, which a row or a cell with no name of its own is named by.
fn content_texts(node: &RawNode, out: &mut Vec<String>) {
    for child in &node.children {
        match (&child.name, text(child.role)) {
            (Some(name), true) => out.push(name.trim().to_owned()),
            _ => content_texts(child, out),
        }
    }
}

struct Walk {
    pid: i32,
    window: u32,
    snapshot: String,
    max_depth: usize,
    interactive: bool,
    deadline: Instant,
    /// The control of the app's thread that holds its keyboard focus, which Windows keeps while the app is in the
    /// background: a Win32 control is its own window.
    focus: Option<HWND>,
    /// The top-level window being read: the window, then each popup over it.
    top: HWND,
    cache: IUIAutomationCacheRequest,
    condition: IUIAutomationCondition,
    refs: Vec<(String, Entry)>,
    nodes: usize,
    complete: bool,
    timed_out: bool,
    truncated: bool,
    root_unread: bool,
}

impl Walk {
    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    /// The children of an element in the control view, each with its properties read, whether every one was read, and
    /// whether a non-gone UIA error left a hole in the child list.
    /// A child gone since the list was made is nothing a later read would find; any other miss leaves a hole.
    fn children(&mut self, element: &IUIAutomationElement) -> (Vec<IUIAutomationElement>, bool, bool) {
        let array = match unsafe { element.FindAllBuildCache(TreeScope_Children, &self.condition, &self.cache) } {
            Ok(array) => array,
            Err(error) => {
                let truncated = !uia::gone(error.code());
                if truncated {
                    self.complete = false;
                }
                return (Vec::new(), false, truncated);
            }
        };
        let Ok(length) = (unsafe { array.Length() }) else {
            self.complete = false;
            return (Vec::new(), false, true);
        };
        let mut whole = true;
        let children = (0..(length.max(0) as usize).min(MAX_CHILDREN))
            .filter_map(|index| match unsafe { array.GetElement(index as i32) } {
                Ok(child) => Some(child),
                Err(error) => {
                    whole &= uia::gone(error.code());
                    None
                }
            })
            .collect();
        if !whole {
            self.complete = false;
        }
        (children, whole, !whole)
    }

    /// How many children an element has, for a node the depth limit stops at.
    fn count(&mut self, element: &IUIAutomationElement) -> usize {
        match unsafe { element.FindAll(TreeScope_Children, &self.condition) } {
            Ok(array) => unsafe { array.Length() }.unwrap_or(0).max(0) as usize,
            Err(error) => {
                if !uia::gone(error.code()) {
                    self.complete = false;
                }
                0
            }
        }
    }

    /// Reads one node and the levels under it. `None` for a node an interactive read leaves out, the window's title
    /// bar (its system menu and caption buttons, which the window's own commands stand for), or one past the budget.
    /// `clip` is the part of the screen the node can show in: the window, cut by every scrolling container above it.
    /// `host` is the nearest window above the node and `input` whether it takes input (`window_list::takes_input`); a
    /// node in one that takes none reads as disabled.
    fn node(&mut self, element: &IUIAutomationElement, level: usize, root: bool, clip: Option<Rect>, host: HWND, input: bool) -> Option<RawNode> {
        if self.nodes >= MAX_NODES {
            self.truncated = true;
            return None;
        }
        self.nodes += 1;
        let mut read = read(element);
        let (host, input) = match read.native {
            Some(native) => (native, window_list::takes_input(native)),
            None => (host, input),
        };
        read.enabled &= input;
        if !root && read.role == "titlebar" {
            return None;
        }
        // UI Automation lists a window's owned windows (a dialog, a menu) among its children. Each is read where it
        // belongs: a dialog as a window of its own, a popup over the window it shows on (`window_list::popups`).
        if !root && read.native.is_some_and(|native| native != self.top && window_list::root(native) == native) {
            return None;
        }
        let role = if root { "window" } else { read.role };
        let (actions, scroll_axes) = if root { (Vec::new(), Vec::new()) } else { actions(&read) };

        let mut states = Vec::new();
        // A control that is a window of its own holds the focus when its thread's focus is that window. UI Automation's
        // own flag lags a focus change: just after one, the control that lost it still reads as focused.
        let focused = match (read.native, self.focus) {
            (Some(native), Some(focus)) => native == focus && interactive(role),
            _ => read.focused,
        };
        if !root && focused {
            states.push("focused");
        }
        if !read.enabled {
            states.push("disabled");
        }
        if read.password {
            states.push("secure");
        }
        if read.expand
            && expandable(role)
            && matches!(read.expand_state, Some(state) if state == ExpandCollapseState_Expanded.0 || state == ExpandCollapseState_PartiallyExpanded.0)
        {
            states.push("expanded");
        }
        if read.selection_item && read.selected && !toggleable(role) {
            states.push("selected");
        }
        if toggleable(role) {
            if read.toggle_state == Some(ToggleState_On.0) || (role == "radiobutton" && read.selected) {
                states.push("checked");
            } else if read.toggle_state == Some(ToggleState_Indeterminate.0) {
                states.push("indeterminate");
            }
        }
        if role == "button" && read.toggle && read.toggle_state == Some(ToggleState_On.0) {
            states.push("pressed");
        }
        if matches!(role, "textfield" | "combobox") && !actions.contains(&"SetValue") {
            states.push("readonly");
        }
        // A popup floats above the window, so the window's frame does not hide it.
        let offscreen = !root && (read.offscreen || matches!((read.bounds, clip), (Some(bounds), Some(clip)) if outside(bounds, clip)));
        if offscreen {
            states.push("offscreen");
        }

        let ref_id = if !root
            && (interactive(role)
                || role == "row"
                || actions
                    .iter()
                    .any(|action| matches!(*action, "Click" | "SetValue" | "Select" | "Scroll" | "RightClick" | "TypeText" | "Expand" | "ScrollTo")))
        {
            let reference = format!("@{}:e{}", self.snapshot, self.refs.len() + 1);
            self.refs.push((
                reference.clone(),
                Entry { element: Element::new(element.clone()), pid: self.pid, home: Home::Window(self.window), host: host.0 as isize },
            ));
            Some(reference)
        } else {
            None
        };

        let mut node = RawNode {
            ref_id,
            role,
            name: read.name.clone(),
            value: shown_value(&read),
            description: read.description.clone(),
            hint: read.help.clone(),
            level: if role == "heading" { read.heading } else { None },
            native_id: read.automation_id.clone().map(|value| NativeId { kind: "automation_id", value }),
            states,
            available_actions: actions,
            scroll_axes,
            bounds: read.bounds,
            subtree_truncated: false,
            children_count: None,
            children: Vec::new(),
        };

        // A container that scrolls shows its children only inside its own bounds.
        let inner = match (read.scroll && (read.vertical || read.horizontal), read.bounds, clip) {
            (true, Some(bounds), Some(clip)) => Some(intersect(bounds, clip)),
            (true, Some(bounds), None) => Some(bounds),
            _ => clip,
        };
        let mut read_children = false;
        if role == "scrollbar" {
            // A scroll bar's arrows and thumb are its parts, not controls of their own.
        } else if level >= self.max_depth {
            let count = self.count(element);
            if count > 0 {
                node.children_count = Some(count);
            }
        } else if self.expired() {
            self.complete = false;
            self.timed_out = true;
            node.subtree_truncated = true;
        } else {
            let (children, whole, truncated) = self.children(element);
            read_children = whole;
            if truncated || children.len() >= MAX_CHILDREN {
                node.subtree_truncated = true;
            }
            for child in &children {
                if self.expired() {
                    self.complete = false;
                    self.timed_out = true;
                    node.subtree_truncated = true;
                    break;
                }
                if self.nodes >= MAX_NODES {
                    self.truncated = true;
                    node.subtree_truncated = true;
                    break;
                }
                if let Some(child) = self.node(child, level + 1, false, inner, host, input) {
                    node.children.push(child);
                }
            }
        }
        // An editable combo box holds a text field; one that only lists its choices (a Win32 drop-down list) has none,
        // though its Value pattern may still take a write, which picks no choice the app hears of. Only a whole read of
        // its children says it has none.
        if role == "combobox"
            && read_children
            && !node.subtree_truncated
            && node.available_actions.contains(&"SetValue")
            && !node.children.iter().any(|child| child.role == "textfield")
        {
            node.available_actions.retain(|action| !matches!(*action, "SetValue" | "TypeText"));
            node.states.push("readonly");
        }
        if node.name.is_none() && named_by_content(role) {
            let mut texts = Vec::new();
            content_texts(&node, &mut texts);
            node.name = label(Some(texts.into_iter().filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" ")));
        }

        if self.interactive
            && !root
            && node.ref_id.is_none()
            && node.children.is_empty()
            && !node.subtree_truncated
            && node.children_count.is_none()
            && !node.states.contains(&"secure")
        {
            return None;
        }
        Some(node)
    }
}

/// A bare window node, for a window the app did not answer for.
fn bare_window(title: Option<String>, bounds: Option<Rect>) -> RawNode {
    RawNode {
        ref_id: None,
        role: "window",
        name: title,
        value: None,
        description: None,
        hint: None,
        level: None,
        native_id: None,
        states: Vec::new(),
        available_actions: Vec::new(),
        scroll_axes: Vec::new(),
        bounds,
        subtree_truncated: true,
        children_count: None,
        children: Vec::new(),
    }
}

/// Reads one window of a process, with the popups it shows.
pub fn snapshot(request: Request) -> Outcome<RawSnapshot> {
    let hwnd = window_list::find(request.pid, request.window)?;
    let automation = uia::automation()?;
    let cache = cache_request(&automation).map_err(|error| Failure::refused(codes::INTERNAL, format!("UI Automation refused a read: {}", error.message())))?;
    let condition = unsafe { automation.ControlViewCondition() }.map_err(|error| Failure::refused(codes::INTERNAL, error.message()))?;
    let title = window_list::title(hwnd);
    let frame = window_list::frame(hwnd);
    let mut walk = Walk {
        pid: request.pid,
        window: request.window,
        snapshot: refs::snapshot_id(),
        max_depth: request.max_depth.max(1),
        interactive: request.interactive,
        deadline: request.deadline,
        focus: window_list::focus_window(window_list::owner_thread(hwnd)),
        top: hwnd,
        cache,
        condition,
        refs: Vec::new(),
        nodes: 0,
        complete: true,
        timed_out: false,
        truncated: false,
        root_unread: false,
    };
    let mut tree = match unsafe { automation.ElementFromHandleBuildCache(hwnd, &walk.cache) } {
        Ok(root) => walk.node(&root, 0, true, frame, hwnd, true).unwrap_or_else(|| bare_window(title.clone(), frame)),
        Err(error) if uia::gone(error.code()) => {
            return Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {} closed while it was read", request.window)));
        }
        Err(_) => {
            walk.complete = false;
            walk.root_unread = true;
            bare_window(title.clone(), frame)
        }
    };
    // The window's frame as it shows, which a capture of it holds: UI Automation's includes the invisible resize borders.
    tree.bounds = frame.or(tree.bounds);
    if tree.name.is_none() {
        tree.name.clone_from(&title);
    }
    if !walk.root_unread {
        for popup in window_list::popups(request.pid, hwnd) {
            if walk.expired() {
                walk.complete = false;
                walk.timed_out = true;
                tree.subtree_truncated = true;
                break;
            }
            walk.top = popup;
            match unsafe { automation.ElementFromHandleBuildCache(popup, &walk.cache) } {
                Ok(element) => {
                    if let Some(node) = walk.node(&element, 1, false, None, popup, true) {
                        tree.children.push(node);
                    }
                }
                Err(error) if uia::gone(error.code()) => {}
                Err(_) => walk.complete = false,
            }
        }
    }
    let ref_count = walk.refs.len();
    refs::insert_all(std::mem::take(&mut walk.refs));
    Ok(RawSnapshot {
        snapshot_id: walk.snapshot,
        complete: walk.complete,
        timed_out: walk.timed_out,
        root_unread: walk.root_unread,
        truncated: walk.truncated,
        ref_count,
        tree,
        window: WindowRef { id: request.window.to_string(), title },
    })
}

#[cfg(test)]
mod tests {
    use super::{Rect, format_number, outside};

    #[test]
    fn prints_a_whole_number_without_a_fraction() {
        assert_eq!(format_number(5.0), "5");
        assert_eq!(format_number(2.5), "2.5");
        assert_eq!(format_number(-3.0), "-3");
    }

    #[test]
    fn tells_a_rectangle_out_of_its_clip() {
        let clip = Rect { x: 0.0, y: 0.0, width: 100.0, height: 100.0 };
        assert!(outside(Rect { x: 100.0, y: 10.0, width: 10.0, height: 10.0 }, clip));
        assert!(!outside(Rect { x: 95.0, y: 10.0, width: 10.0, height: 10.0 }, clip));
        assert!(outside(Rect { x: 10.0, y: -20.0, width: 10.0, height: 20.0 }, clip));
    }
}
