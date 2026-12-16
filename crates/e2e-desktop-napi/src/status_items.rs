//! The app's status items: what it puts at the right of the menu bar (an `NSStatusItem`). Accessibility lists them
//! under the app's `AXExtrasMenuBar`, in no window: each item, the menu it has, and a popover it shows. System agents
//! such as Control Center and SystemUIServer have no `AXExtrasMenuBar` of their own: on earlier macOS versions they
//! expose `AXMenuExtra` items directly under `AXMenuBar`, and on macOS 27+ `com.apple.MenuBarAgent` hosts them in its
//! `AXExtrasMenuBar` inside `AXHostingView` wrappers whose ancestor `AXApplication` is the owning process. They are
//! read as a snapshot of their own, a `menubar` of one node per item, which `surface.ts` puts beside the window's.

use crate::ax::{self, AXError, Element, Value};
use crate::failure::{Failure, Outcome, codes};
use crate::launch;
use crate::refs::Home;
use crate::snapshot::{MAX_CHILDREN, RawNode, RawSnapshot, Request, Walk, still_trusted};
use crate::windows;

/// The level of a status item in its snapshot: under the app, and under the `menubar` that holds the items.
const ITEM_LEVEL: usize = 3;

/// The macOS 27+ system agent that hosts Control Center's status items in its `AXExtrasMenuBar`.
const MENU_BAR_AGENT: &str = "com.apple.MenuBarAgent";

/// The most `AXParent` hops walked from a hosted status item to reach its owning `AXApplication`.
const MAX_HOST_ANCESTORS: usize = 8;

/// Status items discovered for an app, and the host process when macOS hosts them in `com.apple.MenuBarAgent`.
struct StatusBar {
    items: Vec<Element>,
    host_pid: Option<i32>,
}

/// Reads the app's status items; `None` for an app that shows none. A read the app did not answer in time fails, and
/// can be made again: it is no proof the app shows none.
pub fn snapshot(request: Request) -> Outcome<Option<RawSnapshot>> {
    let Some(StatusBar { items, host_pid }) = discover(request.pid)? else {
        return Ok(None);
    };
    // A menu on screen is a window of the app (or its MenuBarAgent host) at the menu level: with none, every status
    // menu is closed, and no item's menu is asked where it is.
    let menus_open = windows::open_menus(request.pid) > 0 || host_pid.is_some_and(|pid| windows::open_menus(pid) > 0);
    let mut walk = Walk::begin(&request, Home::StatusItems);
    let mut nodes = Vec::new();
    // Whether an item was left unread: a hole inside one item's menu cuts that item's children, not the menubar's.
    let mut cut = false;
    for item in &items {
        // Each read of an item waits on the app, and adds to the node budget: past the deadline, or with the budget
        // spent by an earlier item's menu, the rest are left unread, and the read says so.
        if walk.spent() {
            cut = true;
            break;
        }
        let holes = walk.holes();
        let open = match item_menu(item, menus_open) {
            Ok(Some((menu, false))) => {
                // A closed menu still lists every item it has, none of them on screen.
                walk.leave_out(menu);
                Some(false)
            }
            Ok(Some((_, true))) => Some(true),
            Ok(None) => None,
            Err(error) => {
                if leaves_hole(error, || gone(item)) {
                    walk.lose();
                    cut = true;
                }
                continue;
            }
        };
        // Nothing clips a status item: it sits in the menu bar, outside every window.
        let Some(mut node) = walk.node(item, ITEM_LEVEL, false, None) else {
            // An item that stalled is still there, unread; one that is gone leaves no hole.
            cut |= walk.holes() > holes;
            continue;
        };
        // At the depth limit an item's children are counted, not read: its closed menu is none of what was left unread.
        if open == Some(false) {
            node.children_count = node.children_count.map(|count| count - 1).filter(|count| *count > 0);
        }
        node.states.extend(open.map(|open| if open { "expanded" } else { "collapsed" }));
        // An item that shows only an image, and gives it no description, has its tooltip for a name, as on the web a
        // `title` names a control with no other name.
        if node.name.is_none() {
            node.name = node.hint.take();
        }
        nodes.push(node);
    }
    // A menubar that lists only some of the items: one that looks unique may have a twin left unread, so it takes no
    // item's id, as a window's node whose children a hole or the deadline cut does.
    let menubar = RawNode { role: "menubar", children: nodes, subtree_truncated: cut, ..RawNode::default() };
    let mut tree = RawNode { role: "application", children: vec![menubar], ..RawNode::default() };
    // The items of a long list out of view, when the request asks for them, as a window's read takes them last.
    walk.fill(&mut tree);
    // After every read, the late one too: a permission lost during it reads like elements that are not there.
    still_trusted("the status items")?;
    Ok(Some(walk.finish(tree, None)))
}

/// Finds the status items belonging to `pid`: first from its own `AXExtrasMenuBar`, then for non-Dock agents from
/// `AXMenuExtra` children of its `AXMenuBar` (macOS <= 26 Control Center / SystemUIServer), and finally from items
/// hosted for `pid` in `com.apple.MenuBarAgent`'s `AXExtrasMenuBar` (macOS 27+ Control Center).
fn discover(pid: i32) -> Outcome<Option<StatusBar>> {
    let app = Element::application(pid);
    match app.attribute("AXExtrasMenuBar") {
        Ok(Value::Element(bar)) => {
            let raw = match children(&bar) {
                Ok(items) => items,
                Err(error) => return answered(error).map(|()| None),
            };
            let mut items = Vec::new();
            for child in &raw {
                match unwrap_hosted(child) {
                    Ok(unwrapped) => items.extend(unwrapped),
                    Err(error) => return answered(error).map(|()| None),
                }
            }
            if !items.is_empty() {
                return Ok(Some(StatusBar { items, host_pid: None }));
            }
        }
        Err(ax::AX_INVALID_ELEMENT) => return still_trusted("the status items").map(|()| None),
        Err(error) => answered(error)?,
        Ok(_) => {}
    }
    // Regular Dock apps own the main AXMenuBar (Apple, File, Edit, ...) and expose status items via AXExtrasMenuBar;
    // only accessory/background agents put AXMenuExtra items in AXMenuBar or host them through MenuBarAgent.
    if !search_fallbacks(launch::in_dock(pid)) {
        return still_trusted("the status items").map(|()| None);
    }
    match app.attribute("AXMenuBar") {
        Ok(Value::Element(bar)) => match menu_bar_extras(&bar) {
            Ok(items) if !items.is_empty() => return Ok(Some(StatusBar { items, host_pid: None })),
            Ok(_) => {}
            Err(error) => answered(error)?,
        },
        Err(ax::AX_INVALID_ELEMENT) => return still_trusted("the status items").map(|()| None),
        Err(error) => answered(error)?,
        Ok(_) => {}
    }
    if let Some(hosted) = hosted_in_menu_bar_agent(pid)? {
        return Ok(Some(hosted));
    }
    still_trusted("the status items").map(|()| None)
}

/// Whether fallback status-item discovery (`AXMenuBar` extras and `MenuBarAgent` hosted items) should run for an app.
/// Regular Dock apps (`Some(true)`) own the main application menu bar and always expose status items in
/// `AXExtrasMenuBar`; skipping fallbacks avoids extra IPC and never touches their regular Apple/File/Edit menus.
fn search_fallbacks(in_dock: Option<bool>) -> bool {
    in_dock != Some(true)
}

/// Whether an element in `AXMenuBar` is a menu bar status item (`AXMenuExtra`) rather than a regular application menu
/// (Apple, File, Edit, ...). Regular app menus leave `AXSubrole` unset.
fn is_menu_extra(ax_role: Option<&str>, subrole: Option<&str>) -> bool {
    ax_role == Some("AXMenuBarItem") && subrole == Some("AXMenuExtra")
}

/// Whether an element in a status bar is a `MenuBarAgent` hosting wrapper (`AXGroup` with `AXHostingView`) whose
/// direct children are the hosted status items (`AXMenuBarItem`).
fn is_hosting_view(ax_role: Option<&str>, subrole: Option<&str>) -> bool {
    ax_role == Some("AXGroup") && subrole == Some("AXHostingView")
}

/// Reads an element's `AXRole` and `AXSubrole` in one request.
fn role_and_subrole(element: &Element) -> Result<(Option<String>, Option<String>), AXError> {
    let mut values = element.attributes(&["AXRole", "AXSubrole"])?;
    let role = values[0].take().and_then(|value| value.text().map(str::to_owned));
    let subrole = values[1].take().and_then(|value| value.text().map(str::to_owned));
    Ok((role, subrole))
}

/// Unwraps an `AXHostingView` wrapper to its direct children (`AXMenuBarItem`), or returns the element itself.
fn unwrap_hosted(element: &Element) -> Result<Vec<Element>, AXError> {
    let (role, subrole) = match role_and_subrole(element) {
        Ok(pair) => pair,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(ax::AX_INVALID_ELEMENT) => return Ok(Vec::new()),
        Err(_) => return Ok(vec![element.clone()]),
    };
    if is_hosting_view(role.as_deref(), subrole.as_deref()) {
        return match children(element) {
            Ok(hosted) => Ok(hosted),
            Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
            Err(_) => Ok(Vec::new()),
        };
    }
    Ok(vec![element.clone()])
}

/// Returns only the `AXMenuExtra` status items inside an app's `AXMenuBar`, ignoring regular application menus.
fn menu_bar_extras(bar: &Element) -> Result<Vec<Element>, AXError> {
    let mut extras = Vec::new();
    for child in children(bar)? {
        let (role, subrole) = match role_and_subrole(&child) {
            Ok(pair) => pair,
            Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
            Err(_) => continue,
        };
        if is_menu_extra(role.as_deref(), subrole.as_deref()) {
            extras.push(child);
        } else if is_hosting_view(role.as_deref(), subrole.as_deref()) {
            let hosted = match children(&child) {
                Ok(items) => items,
                Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                Err(_) => continue,
            };
            for item in hosted {
                let (item_role, item_subrole) = match role_and_subrole(&item) {
                    Ok(pair) => pair,
                    Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                    Err(_) => continue,
                };
                if is_menu_extra(item_role.as_deref(), item_subrole.as_deref()) {
                    extras.push(item);
                }
            }
        }
    }
    Ok(extras)
}

/// Finds status items hosted for `pid` inside `com.apple.MenuBarAgent`'s `AXExtrasMenuBar` (macOS 27+).
fn hosted_in_menu_bar_agent(pid: i32) -> Outcome<Option<StatusBar>> {
    for agent_pid in launch::running_copies(MENU_BAR_AGENT) {
        if agent_pid == pid {
            continue;
        }
        let bar = match Element::application(agent_pid).attribute("AXExtrasMenuBar") {
            Ok(Value::Element(bar)) => bar,
            Err(error) => {
                answered(error)?;
                continue;
            }
            Ok(_) => continue,
        };
        let raw = match children(&bar) {
            Ok(items) => items,
            Err(error) => {
                answered(error)?;
                continue;
            }
        };
        let mut items = Vec::new();
        for child in &raw {
            let owned = match hosted_for(child, pid) {
                Ok(owned) => owned,
                Err(error) => {
                    answered(error)?;
                    continue;
                }
            };
            if !owned {
                continue;
            }
            match unwrap_hosted(child) {
                Ok(unwrapped) => items.extend(unwrapped),
                Err(error) => answered(error)?,
            }
        }
        if !items.is_empty() {
            return Ok(Some(StatusBar { items, host_pid: Some(agent_pid) }));
        }
    }
    Ok(None)
}

/// Whether `element` in `MenuBarAgent`'s `AXExtrasMenuBar` belongs to `owner_pid`, determined by checking the element's
/// own pid or walking `AXParent` up to its owning `AXApplication`.
fn hosted_for(element: &Element, owner_pid: i32) -> Result<bool, AXError> {
    let mut current = element.clone();
    host_owner_matches(owner_pid, element.pid(), || {
        let parent = match current.attribute("AXParent") {
            Ok(Value::Element(parent)) => parent,
            Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
            _ => return Ok(None),
        };
        let role = match parent.attribute("AXRole") {
            Ok(value) => value.text().map(str::to_owned),
            Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
            Err(_) => None,
        };
        let pid = parent.pid();
        current = parent;
        Ok(Some((role, pid)))
    })
}

/// Pure walk that decides whether a hosted status item belongs to `owner_pid` given its own pid and its `AXParent`
/// chain of `(AXRole, pid)` pairs.
fn host_owner_matches(
    owner_pid: i32,
    element_pid: Option<i32>,
    mut next_parent: impl FnMut() -> Result<Option<(Option<String>, Option<i32>)>, AXError>,
) -> Result<bool, AXError> {
    if element_pid == Some(owner_pid) {
        return Ok(true);
    }
    for _ in 0..MAX_HOST_ANCESTORS {
        let Some((role, pid)) = next_parent()? else { return Ok(false) };
        if role.as_deref() == Some("AXApplication") {
            return Ok(pid == Some(owner_pid));
        }
    }
    Ok(false)
}

/// `Ok` for a failed read that is the element's own answer (the app has no such element, or it is gone); the failure
/// of one the app did not answer in time.
fn answered(error: AXError) -> Outcome<()> {
    if error != ax::AX_CANNOT_COMPLETE {
        // Without the Accessibility permission every read fails like an element that is not there.
        return still_trusted("the status items");
    }
    Err(Failure::refused(codes::APP_UNRESPONSIVE, "the app did not answer in time").with_details(serde_json::json!({ "retryable": true })))
}

/// Whether a failed read of a status item's menu leaves a hole in the read. A menu the app did not answer about is not
/// a closed one, and a menu gone while its item stays was swapped for another during the read: the item is still there,
/// unread. Only an item that is gone itself leaves none, as `Walk::node` skips a gone element.
fn leaves_hole(error: AXError, item_gone: impl FnOnce() -> bool) -> bool {
    error == ax::AX_CANNOT_COMPLETE || !item_gone()
}

/// Whether a status item no longer answers, because it is gone.
fn gone(item: &Element) -> bool {
    matches!(item.attribute("AXRole"), Err(ax::AX_INVALID_ELEMENT))
}

/// The menu a status item has, and whether it is open; `None` for an item with no menu, such as one that shows a
/// popover. `menus_open` is whether the app has any menu on screen: with none, the menu is closed, unasked.
fn item_menu(item: &Element, menus_open: bool) -> Result<Option<(Element, bool)>, AXError> {
    let Some(menu) = menu(item)? else { return Ok(None) };
    let open = menus_open && showing(&menu)?;
    Ok(Some((menu, open)))
}

/// The menu a status item has, open or closed. A stall fails as the AX error.
pub fn menu(item: &Element) -> Result<Option<Element>, AXError> {
    for child in children(item)? {
        match child.attribute("AXRole") {
            Ok(role) if role.text() == Some("AXMenu") => return Ok(Some(child)),
            // A child that did not say what it is may be the menu.
            Err(error @ ax::AX_CANNOT_COMPLETE) => return Err(error),
            _ => {}
        }
    }
    Ok(None)
}

/// Whether a status item's menu is on screen. The item always lists its menu, with every item in it: only one on
/// screen has a place there. A stall, or an element gone meanwhile, fails as the AX error.
pub fn showing(menu: &Element) -> Result<bool, AXError> {
    let mut frames = vec![menu.read_frame()?];
    if !placed(&frames) {
        for entry in children(menu)? {
            frames.push(entry.read_frame()?);
        }
    }
    Ok(placed(&frames))
}

fn children(element: &Element) -> Result<Vec<Element>, AXError> {
    match element.elements("AXChildren", MAX_CHILDREN) {
        Ok(children) => Ok(children),
        Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => Err(error),
        Err(_) => Ok(Vec::new()),
    }
}

/// Whether a menu has a place on screen, from its frame and its items': a closed one reports no size for any of them,
/// and an open one can report none for itself while its items have theirs.
fn placed(frames: &[Option<(f64, f64, f64, f64)>]) -> bool {
    frames.iter().flatten().any(|(_, _, width, height)| *width > 0.0 && *height > 0.0)
}

#[cfg(test)]
mod tests {
    use super::{host_owner_matches, is_hosting_view, is_menu_extra, leaves_hole, placed, search_fallbacks};
    use crate::ax;

    #[test]
    fn leaves_a_hole_for_a_stalled_or_swapped_menu_and_none_for_a_gone_item() {
        assert!(leaves_hole(ax::AX_CANNOT_COMPLETE, || true));
        assert!(leaves_hole(ax::AX_CANNOT_COMPLETE, || false));
        // The menu was replaced during the read, and its item still answers: it is there, unread.
        assert!(leaves_hole(ax::AX_INVALID_ELEMENT, || false));
        assert!(!leaves_hole(ax::AX_INVALID_ELEMENT, || true));
    }

    #[test]
    fn reads_a_menu_as_open_only_while_it_or_an_item_has_a_place_on_screen() {
        // Closed: macOS parks the menu and its items at the bottom of the screen with no size.
        assert!(!placed(&[Some((0.0, 1080.0, 0.0, 0.0)), Some((0.0, 1080.0, 0.0, 0.0))]));
        assert!(placed(&[Some((1406.0, 31.0, 136.0, 117.0))]));
        // An open menu that reports no frame of its own, as macOS 27 does for some, still has items with theirs.
        assert!(placed(&[Some((0.0, 1080.0, 0.0, 0.0)), Some((1406.0, 36.0, 136.0, 24.0))]));
        assert!(!placed(&[None, None]));
        assert!(!placed(&[]));
    }

    #[test]
    fn distinguishes_menu_extras_from_regular_application_menu_bar_items() {
        assert!(is_menu_extra(Some("AXMenuBarItem"), Some("AXMenuExtra")));
        // Regular app menu bar items (Apple, File, Edit, View, ...) have no AXSubrole.
        assert!(!is_menu_extra(Some("AXMenuBarItem"), None));
        assert!(!is_menu_extra(Some("AXMenuBarItem"), Some("AXMenuItem")));
        assert!(!is_menu_extra(Some("AXMenuItem"), Some("AXMenuExtra")));
        assert!(!is_menu_extra(Some("AXGroup"), Some("AXHostingView")));
        assert!(!is_menu_extra(None, None));
    }

    #[test]
    fn identifies_menu_bar_agent_hosting_views() {
        assert!(is_hosting_view(Some("AXGroup"), Some("AXHostingView")));
        assert!(!is_hosting_view(Some("AXGroup"), None));
        assert!(!is_hosting_view(Some("AXMenuBarItem"), Some("AXMenuExtra")));
        assert!(!is_hosting_view(Some("AXWindow"), Some("AXHostedViewSceneWindow")));
    }

    #[test]
    fn runs_fallback_discovery_only_for_non_dock_processes() {
        assert!(!search_fallbacks(Some(true)));
        assert!(search_fallbacks(Some(false)));
        assert!(search_fallbacks(None));
    }

    #[test]
    fn matches_hosted_menu_bar_agent_items_to_their_owning_application() {
        // Direct match on element pid does not walk parents.
        assert_eq!(host_owner_matches(46618, Some(46618), || panic!("should not walk parents")), Ok(true));

        // macOS 27 Control Center: AXHostingView (MenuBarAgent) -> AXHostedViewSceneWindow (MenuBarAgent) -> AXApplication (ControlCenter).
        let mut chain = vec![(Some("AXWindow".to_owned()), Some(46644)), (Some("AXApplication".to_owned()), Some(46618))].into_iter();
        assert_eq!(host_owner_matches(46618, Some(46644), || Ok(chain.next())), Ok(true));

        // Another process does not claim Control Center's hosted items.
        let mut other = vec![(Some("AXWindow".to_owned()), Some(46644)), (Some("AXApplication".to_owned()), Some(46618))].into_iter();
        assert_eq!(host_owner_matches(94846, Some(46644), || Ok(other.next())), Ok(false));

        // Missing parent stops cleanly.
        assert_eq!(host_owner_matches(46618, Some(46644), || Ok(None)), Ok(false));

        // A stall walking the parent chain propagates as AX_CANNOT_COMPLETE.
        assert_eq!(host_owner_matches(46618, Some(46644), || Err(ax::AX_CANNOT_COMPLETE)), Err(ax::AX_CANNOT_COMPLETE));

        // Deep chain without AXApplication stops at the ancestor bound.
        let mut steps = 0;
        let result = host_owner_matches(46618, Some(46644), || {
            steps += 1;
            Ok(Some((Some("AXGroup".to_owned()), Some(46644))))
        });
        assert_eq!(result, Ok(false));
        assert_eq!(steps, super::MAX_HOST_ANCESTORS);
    }
}
