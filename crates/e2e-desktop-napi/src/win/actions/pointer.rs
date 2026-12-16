//! The real pointer: a double click or a hover on a control, and a tap, double tap, secondary tap, or hover at a point,
//! which must still be the target window's when each click goes.

use super::*;

/// The real pointer at the center of a control: a double click or a hover, which no pattern stands for.
pub(super) fn pointer_on(entry: &Entry, kind: Pointer, guard: &Guard) -> Outcome<()> {
    let (x, y) =
        bounds(&entry.element).map(|rect| rect.center()).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the control has no place on screen"))?;
    let target = PointTarget { pid: entry.pid, window: entry.home.window(), sheet: Sheet::None, content: false };
    point(x, y, kind, guard, Some(target))
}

/// Physical pointer input at a point on screen. With `target`, the window the point was taken in is brought forward
/// first, and no click goes once another window covers the point.
pub fn pointer_at(x: f64, y: f64, kind: &str, input_id: Option<u32>, deadline: Instant, target: Option<PointTarget>) -> Outcome<()> {
    let guard = Guard::new(input_id, deadline);
    point(x, y, Pointer::parse(kind)?, &guard, target)
}

/// Physical pointer drag between two points on screen. With `target`, the window the points were taken in is brought
/// forward first, and no drag starts once another window covers either point.
pub fn drag_at(from: (f64, f64), to: (f64, f64), steps: Option<u32>, input_id: Option<u32>, deadline: Instant, target: Option<PointTarget>) -> Outcome<()> {
    crate::drag::validate_points(from, to)?;
    let guard = Guard::new(input_id, deadline);
    let target = match target {
        Some(target) => {
            let hwnd = window_list::find(target.pid, target.window)?;
            guard.go("drag")?;
            bring_forward(hwnd, &guard)?;
            until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || {
                over(from.0, from.1, &target, hwnd).is_ok() && over(to.0, to.1, &target, hwnd).is_ok()
            });
            over(to.0, to.1, &target, hwnd)?;
            Some((target, hwnd))
        }
        None => None,
    };
    drag_points_guarded(from, to, steps, &guard, target)
}

/// Drags from the center of `entry` to the center of `target_entry` with the real pointer.
pub(super) fn drag_on(entry: &Entry, target_entry: &Entry, guard: &Guard) -> Outcome<()> {
    require_enabled(&entry.element, "drag")?;
    let hwnd = window_list::find(entry.pid, entry.home.window())?;
    let target_hwnd = window_list::find(target_entry.pid, target_entry.home.window())?;
    guard.go("drag")?;
    bring_forward(hwnd, guard)?;
    let from =
        bounds(&entry.element).map(|rect| rect.center()).ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the control has no place on screen"))?;
    let to = bounds(&target_entry.element)
        .map(|rect| rect.center())
        .ok_or_else(|| Failure::refused(codes::ACTION_FAILED, "the drop target has no place on screen"))?;
    let source_target = PointTarget { pid: entry.pid, window: entry.home.window(), sheet: Sheet::None, content: false };
    let dest_target = PointTarget { pid: target_entry.pid, window: target_entry.home.window(), sheet: Sheet::None, content: false };
    until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || {
        over(from.0, from.1, &source_target, hwnd).is_ok() && over(to.0, to.1, &dest_target, target_hwnd).is_ok()
    });
    over(to.0, to.1, &dest_target, target_hwnd)?;
    drag_points_guarded(from, to, None, guard, Some((source_target, hwnd)))
}

fn drag_points_guarded(from: (f64, f64), to: (f64, f64), steps: Option<u32>, guard: &Guard, target: Option<(PointTarget, HWND)>) -> Outcome<()> {
    input::drag(from, to, steps, &|phase| match phase {
        crate::drag::DragPhase::Move => {
            if let Some((target, hwnd)) = &target {
                covered(from.0, from.1, Pointer::Tap, target, *hwnd)?;
            }
            guard.go("drag")
        }
        crate::drag::DragPhase::Down => {
            if let Some((target, hwnd)) = &target {
                covered(from.0, from.1, Pointer::Tap, target, *hwnd)?;
            }
            input::cursor_at(from.0, from.1)?;
            guard.go("drag")
        }
        crate::drag::DragPhase::Step(_) => guard.live("drag"),
    })
}

fn point(x: f64, y: f64, kind: Pointer, guard: &Guard, target: Option<PointTarget>) -> Outcome<()> {
    let target = match target {
        Some(target) => {
            let hwnd = window_list::find(target.pid, target.window)?;
            guard.go("point")?;
            bring_forward(hwnd, guard)?;
            // Windows reports the window in front before it shows above the window that was there: the point is given
            // a moment to become its own before the check below refuses it.
            until((Instant::now() + Duration::from_millis(500)).min(guard.deadline), || over(x, y, &target, hwnd).is_ok());
            Some((target, hwnd))
        }
        None => None,
    };
    // The point must still be the target window's, and the run still going, when the pointer moves there; and, when
    // each click goes, the pointer still there, since the user may have moved it. The move reached the app, so a
    // click that fails after it fails as delivered.
    let still = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            covered(x, y, kind, target, *hwnd)?;
        }
        guard.go("point")
    };
    still()?;
    input::move_to(x, y)?;
    let ready = || -> Outcome<()> {
        if let Some((target, hwnd)) = &target {
            covered(x, y, kind, target, *hwnd)?;
        }
        input::cursor_at(x, y)?;
        guard.go("point")
    };
    input::click(kind, &ready).map_err(Failure::delivered)
}

/// Fails, sending nothing, unless the window under a point is the target's (`over`); and, for a point on content with no
/// ref, unless no control is under it, read or not.
fn covered(x: f64, y: f64, kind: Pointer, target: &PointTarget, hwnd: HWND) -> Outcome<()> {
    // UI Automation can wait on the app, so the window under the point is read after it.
    if target.content && kind != Pointer::Hover {
        content_free(control_at(x, y))?;
    }
    over(x, y, target, hwnd)
}

/// Whether a click on content may go, by what the element under the point read as: not when a control is there, and
/// not when it could not be read, since one may be there.
fn content_free(control: Outcome<bool>) -> Outcome<()> {
    match control {
        Ok(false) => Ok(()),
        Ok(true) => Err(Failure::refused(codes::ACTION_FAILED, "a control is now under the point")),
        Err(failure) => Err(failure),
    }
}

/// Fails, sending nothing, unless the window under a point is the target's: the window itself, one it owns, or a popup
/// that shows over it.
fn over(x: f64, y: f64, target: &PointTarget, hwnd: HWND) -> Outcome<()> {
    let under = unsafe { WindowFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) };
    let root = window_list::root(under);
    // A popup of the app takes the click only when it shows over this window, as the snapshot the point came from
    // read it, even when this window owns it: one over another window of the app is no part of this one.
    let ours = root == hwnd
        || if window_list::transient(root) {
            window_list::owner_pid(root) == target.pid && window_list::popup_of(root, hwnd)
        } else {
            window_list::root_owner(root) == hwnd
        };
    if !ours {
        return Err(Failure::refused(codes::ACTION_FAILED, "another window is over the point"));
    }
    Ok(())
}

/// Whether the element under a point may take a press of its own (`takes_press`). An element that cannot be read may be
/// one, so it fails (`unread`), as on macOS.
fn control_at(x: f64, y: f64) -> Outcome<bool> {
    let failed = |error: windows::core::Error| unread(error.code(), &error.message());
    let automation = uia::automation()?;
    let element = unsafe { automation.ElementFromPoint(POINT { x: x.round() as i32, y: y.round() as i32 }) }.map_err(failed)?;
    let offers = [
        UIA_IsInvokePatternAvailablePropertyId,
        UIA_IsTogglePatternAvailablePropertyId,
        UIA_IsSelectionItemPatternAvailablePropertyId,
        UIA_IsExpandCollapsePatternAvailablePropertyId,
    ]
    .into_iter()
    .map(|property| uia::current(&element, property).map(|value| value.boolean().unwrap_or(false)).map_err(failed));
    takes_press(offers, || uia::current(&element, UIA_ControlTypePropertyId).map(|value| value.int()).map_err(failed))
}

/// Whether an element takes a press of its own: it offers one of the patterns `offers` reads in turn (Invoke, Toggle,
/// SelectionItem, or ExpandCollapse, whatever its role), or its control type is one a click acts on (`PRESSED_TYPES`).
/// Each read goes to the app, so the reads stop at the first that answers; one that fails, fails. A control UI
/// Automation's proxies serve may offer none of those patterns: a Windows Forms combo box offers no ExpandCollapse, yet
/// a click on it opens its list. This is wider than the controls the snapshot gives a ref for a press, on purpose: a
/// click this lets through could press one.
fn takes_press(offers: impl IntoIterator<Item = Outcome<bool>>, control_type: impl FnOnce() -> Outcome<Option<i32>>) -> Outcome<bool> {
    for offered in offers {
        if offered? {
            return Ok(true);
        }
    }
    Ok(control_type()?.is_some_and(|control_type| PRESSED_TYPES.iter().any(|pressed| pressed.0 == control_type)))
}

/// The refusal for an element under the point that could not be read: retryable `APP_UNRESPONSIVE` when the app did
/// not answer in time, else `ACTION_FAILED`. Nothing was sent either way.
fn unread(code: windows::core::HRESULT, message: &str) -> Failure {
    if uia::stalled(code) {
        hang::unresponsive("the app did not answer what is under the point, so no click was sent")
    } else {
        Failure::refused(codes::ACTION_FAILED, format!("what is under the point could not be read, so no click was sent: {message}"))
    }
}

/// The control types a click acts on, whatever patterns the control offers.
const PRESSED_TYPES: [UIA_CONTROLTYPE_ID; 13] = [
    UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId,
    UIA_ComboBoxControlTypeId,
    UIA_EditControlTypeId,
    UIA_HyperlinkControlTypeId,
    UIA_ListItemControlTypeId,
    UIA_MenuItemControlTypeId,
    UIA_RadioButtonControlTypeId,
    UIA_SliderControlTypeId,
    UIA_SpinnerControlTypeId,
    UIA_SplitButtonControlTypeId,
    UIA_TabItemControlTypeId,
    UIA_TreeItemControlTypeId,
];

#[cfg(test)]
mod tests {
    use super::{content_free, takes_press, unread};
    use crate::failure::{Delivery, Failure, Outcome, codes};
    use windows::Win32::Foundation::E_FAIL;
    use windows::Win32::UI::Accessibility::{
        UIA_ComboBoxControlTypeId, UIA_EditControlTypeId, UIA_ListItemControlTypeId, UIA_PaneControlTypeId, UIA_TextControlTypeId,
    };

    #[test]
    fn counts_a_control_by_its_patterns_or_by_its_type() {
        let none = || [false; 4].map(Ok);
        let of = |control_type: i32| move || Ok(Some(control_type));
        // A Windows Forms combo box offers no pattern a press uses through its proxy; its type counts it.
        assert!(takes_press(none(), of(UIA_ComboBoxControlTypeId.0)).unwrap());
        assert!(takes_press(none(), of(UIA_EditControlTypeId.0)).unwrap());
        assert!(takes_press(none(), of(UIA_ListItemControlTypeId.0)).unwrap());
        // Any one pattern counts, whatever the type.
        assert!(takes_press([false, false, true, false].map(Ok), of(UIA_TextControlTypeId.0)).unwrap());
        assert!(takes_press([false, false, false, true].map(Ok), || Ok(None)).unwrap());
        // Content: a label or a pane that offers none.
        assert!(!takes_press(none(), of(UIA_TextControlTypeId.0)).unwrap());
        assert!(!takes_press(none(), of(UIA_PaneControlTypeId.0)).unwrap());
        assert!(!takes_press(none(), || Ok(None)).unwrap());
    }

    #[test]
    fn stops_reading_at_the_first_pattern_offered_and_fails_on_a_read_before_it() {
        let failure = || Err(Failure::refused(codes::APP_UNRESPONSIVE, "stalled"));
        // Reads after a pattern that answers are not made, so they cannot fail it.
        let after: Vec<Outcome<bool>> = vec![Ok(true), failure()];
        assert!(takes_press(after, || panic!("no control type is read")).unwrap());
        // A read that fails before any answer fails the check: the element may be a control.
        let before: Vec<Outcome<bool>> = vec![Ok(false), failure(), Ok(true)];
        assert_eq!(takes_press(before, || Ok(None)).expect_err("unread").code, codes::APP_UNRESPONSIVE);
        let control_type = takes_press([false; 4].map(Ok), || Err(Failure::refused(codes::ACTION_FAILED, "no type")));
        assert_eq!(control_type.expect_err("unread").code, codes::ACTION_FAILED);
    }

    #[test]
    fn refuses_a_content_click_on_a_control_or_on_an_element_it_cannot_read() {
        assert!(content_free(Ok(false)).is_ok());
        let control = content_free(Ok(true)).expect_err("a control is under the point");
        assert_eq!((control.code, control.delivery), (codes::ACTION_FAILED, Delivery::NotDelivered));
        let read = content_free(Err(Failure::refused(codes::APP_UNRESPONSIVE, "stalled"))).expect_err("an unread element may be a control");
        assert_eq!(read.code, codes::APP_UNRESPONSIVE);
    }

    #[test]
    fn reads_a_stalled_read_as_a_retryable_unresponsive_app() {
        let stalled = unread(crate::win::uia::UIA_E_TIMEOUT, "timed out");
        assert_eq!((stalled.code, stalled.delivery), (codes::APP_UNRESPONSIVE, Delivery::NotDelivered));
        assert_eq!(stalled.details, Some(serde_json::json!({ "retryable": true })));
        let failed = unread(E_FAIL, "Unspecified error");
        assert_eq!((failed.code, failed.delivery), (codes::ACTION_FAILED, Delivery::NotDelivered));
        assert!(failed.message.ends_with("Unspecified error"));
    }
}
