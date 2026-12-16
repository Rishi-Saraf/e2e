//! Starting a walk of the elements at one place, and the snapshot it gives once it has read them.

use super::{RawNode, RawSnapshot, Request, Walk, WindowRef};
use crate::ax::{self, Element, Value};
use crate::refs::{self, Home};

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
    pub(super) fn focused_on(request: &Request, home: Home, focused: Option<Element>, focus_unknown: bool) -> Self {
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
            building_until: None,
            pages: 0,
            page_host: None,
            hosts_page: false,
            empty_groups: false,
            title_bar: None,
            chrome: None,
            drawn: None,
            nodes: 0,
            complete: !focus_unknown,
            timed_out: false,
            root_unread: false,
            lost: 0,
            depth_cut: false,
            truncated: false,
            refs: Vec::new(),
            content: Vec::new(),
            deferred: Vec::new(),
        }
    }

    /// The snapshot of a walk that read `tree`, its refs kept for the actions that name them.
    pub(crate) fn finish(mut self, tree: RawNode, window: Option<WindowRef>) -> RawSnapshot {
        let ref_count = self.refs.len();
        refs::insert_all(std::mem::take(&mut self.refs));
        RawSnapshot {
            snapshot_id: self.snapshot,
            complete: self.complete,
            timed_out: self.timed_out,
            root_unread: self.root_unread,
            truncated: self.truncated,
            ref_count,
            tree,
            window,
        }
    }
}
