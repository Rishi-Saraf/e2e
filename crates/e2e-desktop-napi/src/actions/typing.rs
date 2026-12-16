//! Typing a text key by key into a field or window, each key only while the keyboard is still where typing began.

use super::*;

/// How often the wait for a typed key reads the field.
pub(super) const KEY_POLL: Duration = Duration::from_millis(2);

/// The longest wait for the app to take a typed key before the next one goes.
pub(super) const KEY_SETTLE: Duration = Duration::from_millis(250);

/// The wait after a typed key when the field's length cannot be read, so its effect cannot be seen.
pub(super) const KEY_SETTLE_UNREAD: Duration = Duration::from_millis(30);

/// Types text into the focused element `entry` names.
pub(super) fn type_text(entry: &Entry, text: &str, physical: bool, deadline: Instant) -> Outcome<()> {
    let window = window_of(entry, "typing")?;
    type_into(entry.pid, &window, Some(&entry.element), text, physical, deadline)
}

/// Types text into a window of `pid` without naming a focused control, for apps such as Calculator whose window takes
/// keystrokes with no focused accessibility element.
pub fn type_window(pid: i32, window_id: u32, text: &str, physical: bool, input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    guarded(input_id, deadline, || {
        // A call given up on before it began reads nothing either.
        go("type")?;
        let window = windows::find(pid, window_id)?;
        type_into(pid, &window, None, text, physical, deadline)
    })
}

/// Whether an accessibility element explicitly reports itself disabled (`AXEnabled == false`).
/// A stall fails so a busy app does not look enabled; any other read failure treats the element as enabled.
fn is_disabled(element: &Element) -> Outcome<bool> {
    Ok(stalled(element.attribute("AXEnabled")).map_err(|error| unread(error, "type"))?.and_then(|value| value.boolean()) == Some(false))
}

fn type_into(pid: i32, window: &Element, element: Option<&Element>, text: &str, physical: bool, deadline: Instant) -> Outcome<()> {
    // Text sent to the app goes to its key window, which must be the one the field is in, as for `press`.
    if !physical {
        key_window(pid, window)?;
    }
    // The app owns focus: typing goes into the field that holds it (or the window when none is named) and never moves
    // focus back to it (a delete's handler, or a window coming forward, may have moved it on).
    let route = if physical {
        raise(pid, window)?;
        Route::Physical
    } else {
        Route::Process(pid)
    };
    // Each key goes only while the window that held the keyboard when typing began still does: a Return that opened another
    // window, a sheet on this one included, or another app must not take the rest of the text with it. A field in a sheet
    // that was there from the start keeps its sheet. Read before the field's own check, so a window a focus handler opens
    // after it shows as a change at the first key, and one it opened before fails that check.
    let typing_in = element_attribute(&Element::application(pid), "AXFocusedWindow", "type")?;
    if let Some(start) = &typing_in
        && !holds(start, window, "type")?
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "another window took the keyboard before typing began, so nothing was typed"));
    }
    // Coming forward can run a handler that opens a sheet or another window, and the app can move focus on: the keys
    // would then go there. When typing targets a specific control, it must hold the app's focus before the first key;
    // a disabled focused control receives nothing even when typing through the window (for example below `maxDepth`).
    let initial_focus = element_attribute(&Element::application(pid), "AXFocusedUIElement", "type")?;
    if let Some(expected) = element
        && initial_focus.as_ref() != Some(expected)
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
    }
    if let Some(target) = &initial_focus
        && is_disabled(target)?
    {
        return Err(Failure::refused(codes::ACTION_FAILED, "the control that has keyboard focus is disabled; nothing was typed"));
    }
    // What an element holds, in characters, as the app answers it: a change says the app took the key sent last.
    let length = |element: &Element| match element.attribute("AXNumberOfCharacters") {
        Ok(Value::Number(count)) => Some(count),
        _ => None,
    };
    let focused_element = || Element::application(pid).element("AXFocusedUIElement");
    // The same read for a check a key waits on: a stall fails it, as a retry may get past it, never as focus that moved.
    let focused_checked = || element_attribute(&Element::application(pid), "AXFocusedUIElement", "type");
    // The element that held the keyboard when the last key went, and its length then; unset before the first key. It is
    // the field typing began in until a Tab, or a code field's next box, takes the keys within the window.
    let sent_to: std::cell::RefCell<Option<(Option<Element>, Option<f64>)>> = std::cell::RefCell::new(None);
    // Set once a key showed no change in its whole wait: a field that drops or caps characters would spend the wait on
    // every key after it, so the rest get the short one.
    let quiet = std::cell::Cell::new(false);
    // A key posted to the app is in its queue, not yet handled: wait until the element it went to shows it, or focus
    // moved, so a window the key opened (a handler on the text, a Return) holds the keyboard by the time the next check
    // reads it, and the text has landed by the time typing answers.
    let taken_last = |last: &Option<(Option<Element>, Option<f64>)>| {
        if let Some((target, before)) = last {
            let settle = deadline.min(Instant::now() + if quiet.get() { KEY_SETTLE_UNREAD } else { KEY_SETTLE });
            match (target, *before) {
                (Some(target), Some(count)) => {
                    // A fine poll of its own: the app takes a key within a millisecond or two, and `until`'s coarse one
                    // would add its whole interval to every key.
                    let taken = || length(target) != Some(count) || focused_element().as_ref() != Some(target);
                    let mut seen = taken();
                    while !seen && Instant::now() < settle {
                        sleep(KEY_POLL);
                        seen = taken();
                    }
                    if !seen {
                        quiet.set(true);
                    }
                }
                _ => sleep(KEY_SETTLE_UNREAD.min(settle.saturating_duration_since(Instant::now()))),
            }
        }
    };
    let still = || -> Outcome<()> {
        let last = sent_to.borrow().clone();
        taken_last(&last);
        // The element the key will reach, read before the checks below, so nothing reads the app between them and the
        // key: focus that moves while they run is caught by them, not followed. Before the first key, a stall fails
        // the check so a busy app never looks enabled or focused; past the first key, an unanswered read only shortens
        // the wait for the next key's effect.
        let target = if last.is_none() { focused_checked()? } else { focused_element() };
        let count = target.as_ref().and_then(&length);
        if last.is_none() {
            if let Some(expected) = element
                && target.as_ref() != Some(expected)
            {
                return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
            }
            if let Some(target) = &target
                && is_disabled(target)?
            {
                return Err(Failure::refused(codes::ACTION_FAILED, "the control that has keyboard focus is disabled; nothing was typed"));
            }
        }
        let focused = element_attribute(&Element::application(pid), "AXFocusedWindow", "type")?;
        let held = match &typing_in {
            Some(start) => focused.as_ref() == Some(start),
            None => match &focused {
                Some(focused) => holds(focused, window, "type")?,
                None => false,
            },
        };
        let forward = !physical || frontmost(pid)?;
        if held && forward {
            if last.is_none() {
                // The first key goes only to the field, read once more: the reads above wait on the app, and a handler that
                // moved focus to another field of the window meanwhile would take the key.
                if let Some(expected) = element
                    && focused_checked()?.as_ref() != Some(expected)
                {
                    return Err(Failure::refused(codes::ACTION_FAILED, "the field lost keyboard focus before typing began, so nothing was typed"));
                }
                // That read waits on the app too, and a physical key goes to whatever app is frontmost: the frontmost check
                // is the last read before it, as for `press`, so another app that came forward meanwhile is still caught.
                if physical && !frontmost(pid)? {
                    return Err(Failure::refused(codes::ACTION_FAILED, "another app came forward before typing began, so nothing was typed"));
                }
            }
            sent_to.replace(Some((target, count)));
            Ok(())
        } else {
            let what = if element.is_some() { "the field's window" } else { "the window" };
            Err(Failure::refused(codes::ACTION_FAILED, format!("typing stopped: {what} lost the keyboard to another window or app")))
        }
    };
    CURRENT.with(|current| match current.borrow().as_ref() {
        Some((run, _)) => input::type_text(text, route, run, deadline, &still, &|| taken_last(&sent_to.borrow().clone())),
        None => Err(Failure::refused(codes::INTERNAL, "type ran outside an action")),
    })
}

#[cfg(test)]
mod tests {
    use super::type_window;
    use crate::failure::{Delivery, codes};
    use crate::runs::cancel_input;
    use std::time::{Duration, Instant};

    #[test]
    fn refuses_window_typing_cancelled_or_expired_before_reading_the_app() {
        let later = Instant::now() + Duration::from_secs(60);
        cancel_input(1_000_088);
        let cancelled = type_window(-1, 1, "12+34", false, Some(1_000_088), later).expect_err("cancelled");
        assert_eq!(cancelled.code, codes::TIMEOUT);
        assert_eq!(cancelled.delivery, Delivery::NotDelivered);

        let expired = type_window(-1, 1, "12+34", false, None, Instant::now()).expect_err("expired");
        assert_eq!(expired.code, codes::TIMEOUT);
        assert_eq!(expired.delivery, Delivery::NotDelivered);
    }
}
