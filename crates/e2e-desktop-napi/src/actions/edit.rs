//! Select All, Copy, Cut, and Paste in an app in the background, done through the focused text's accessibility
//! attributes. AppKit disables those menu items while the app has no key window (`menus.rs`), so their keys would do
//! nothing, but the attributes still answer. Copied text is handed back to the engine's session and never put on the
//! system clipboard, which is the user's.

use super::*;

/// A text edit a Command shortcut stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Edit {
    SelectAll,
    Copy,
    Cut,
    Paste,
}

impl Edit {
    /// The edit a combo stands for: Command with A, C, X, or V and no other modifier.
    pub(super) fn of(combo: &input::Combo) -> Option<Edit> {
        edit_for(combo.menu_equivalent()?)
    }

    fn label(self) -> &'static str {
        match self {
            Edit::SelectAll => "select all",
            Edit::Copy => "copy",
            Edit::Cut => "cut",
            Edit::Paste => "paste",
        }
    }
}

/// The edit for a menu key equivalent: its character and its modifiers besides Command.
fn edit_for((character, modifiers): (char, i64)) -> Option<Edit> {
    match (character, modifiers) {
        ('a', 0) => Some(Edit::SelectAll),
        ('c', 0) => Some(Edit::Copy),
        ('x', 0) => Some(Edit::Cut),
        ('v', 0) => Some(Edit::Paste),
        _ => None,
    }
}

/// How long a text is, in UTF-16 units, as the app answers it: its character count, else its value's length. A stall
/// fails as one; a text that answers neither has no length to read.
fn text_length(element: &Element, what: &str) -> Outcome<Option<usize>> {
    match element.attribute("AXNumberOfCharacters") {
        Ok(Value::Number(count)) if count >= 0.0 => return Ok(Some(count as usize)),
        Err(ax::AX_CANNOT_COMPLETE) => return Err(unread(ax::AX_CANNOT_COMPLETE, what)),
        _ => {}
    }
    Ok(value_text(element).map(|text| text.encode_utf16().count()))
}

/// Whether a text is a password field, whose text AppKit never copies.
fn secure(element: &Element) -> bool {
    element.text("AXRole").as_deref() == Some("AXSecureTextField") || element.text("AXSubrole").as_deref() == Some("AXSecureTextField")
}

/// Does `edit` on the text that holds the focus of `pid`, an app in the background whose key window the caller checked.
/// The text must be in `window`, the window the key is for: the app can move its focus to another window after that
/// check. `control`, a locator's, must be that text. `paste` is what a Paste inserts: the text the session copied last.
///
/// `Ok(None)` when the focused element is not a text this can edit (no text selection, or one it cannot read or write):
/// the caller then sends the key as before. `Ok(Some(copied))` when the edit is done; `copied` holds the text a Copy or
/// Cut took.
pub(super) fn in_background(
    pid: i32,
    window: &Element,
    edit: Edit,
    control: Option<&Element>,
    paste: Option<&str>,
    deadline: Instant,
) -> Outcome<Option<Option<String>>> {
    let what = edit.label();
    let Some(text) = element_attribute(&Element::application(pid), "AXFocusedUIElement", what)? else { return Ok(None) };
    // A text that names no window gets the key, whose route checks the key window again. A sheet or alert on the window
    // counts as it, as for the key window: some toolkits answer the sheet for a field in it.
    match element_attribute(&text, "AXWindow", what)? {
        Some(own) if holds(&own, window, what)? => {}
        Some(_) => {
            return Err(Failure::refused(
                codes::ACTION_FAILED,
                format!("{what}: the focused field moved to another window of the app before the edit, so nothing was sent"),
            ));
        }
        None => return Ok(None),
    }
    if control.is_some_and(|control| control != &text) {
        return Err(Failure::refused(codes::ACTION_FAILED, "the control lost keyboard focus before the key was sent, so nothing was sent"));
    }
    let (start, selected) = match text.attribute("AXSelectedTextRange") {
        Ok(Value::Range(start, length)) => (start, length),
        Err(ax::AX_CANNOT_COMPLETE) => return Err(unread(ax::AX_CANNOT_COMPLETE, what)),
        _ => return Ok(None),
    };
    // AppKit never copies a password field's text, and takes no text into one through accessibility: its selected
    // text cannot be set. A key would do nothing either, so it is refused here, not sent.
    if edit != Edit::SelectAll && secure(&text) {
        let why = if edit == Edit::Paste { "takes no pasted text in the background; use fill()" } else { "never gives its text to be copied" };
        return Err(Failure::refused(codes::ACTION_FAILED, format!("{what}: the focused field is a password field, which {why}; nothing was sent"))
            .with_details(serde_json::json!({ "cause": "password_field" })));
    }
    match edit {
        Edit::SelectAll => match select_all(&text, deadline) {
            Ok(()) => Ok(Some(None)),
            // A text whose selection cannot be set gets the key, as before.
            Err(failure) if failure.code == codes::ACTION_NOT_SUPPORTED && failure.delivery == Delivery::NotDelivered => Ok(None),
            Err(failure) => Err(failure),
        },
        Edit::Copy | Edit::Cut => {
            if selected == 0 {
                return Err(Failure::refused(
                    codes::ACTION_FAILED,
                    format!("{what}: no text is selected in the focused field, so there is nothing to {what}; nothing was sent. Select text first, for example with ControlOrMeta+a"),
                )
                .with_details(serde_json::json!({ "cause": "nothing_selected" })));
            }
            let copied = match stalled(text.attribute("AXSelectedText")).map_err(|error| unread(error, what))? {
                Some(Value::Text(copied)) if !copied.is_empty() => copied,
                _ => return Ok(None),
            };
            if edit == Edit::Cut {
                if !settable(&text, "AXSelectedText", what)? {
                    return Ok(None);
                }
                let before = text_length(&text, what)?;
                replace_selection(&text, "", start, selected, before, deadline, what)?;
            }
            Ok(Some(Some(copied)))
        }
        Edit::Paste => {
            if !settable(&text, "AXSelectedText", what)? {
                return Ok(None);
            }
            let Some(pasted) = paste else {
                return Err(Failure::refused(
                    codes::ACTION_FAILED,
                    "paste: nothing was copied in this session, so nothing was sent. In an app in the background, Paste inserts only text this session copied or cut there (ControlOrMeta+c or ControlOrMeta+x), never the system clipboard: use type() or fill() to enter other text",
                )
                .with_details(serde_json::json!({ "cause": "nothing_copied" })));
            };
            let before = text_length(&text, what)?;
            replace_selection(&text, pasted, start, selected, before, deadline, what)?;
            Ok(Some(None))
        }
    }
}

/// Replaces the `selected` units of `text` at `start` with `with`, and waits for the text to show it: its length moves
/// by the difference, or, when it has none to read or the new text is as long as the old, the caret lands after the new
/// text.
fn replace_selection(text: &Element, with: &str, start: usize, selected: usize, before: Option<usize>, deadline: Instant, what: &str) -> Outcome<()> {
    let inserted = with.encode_utf16().count();
    go(what)?;
    text.set_text("AXSelectedText", with).map_err(|error| write_failed(error, what))?;
    let done = match before {
        Some(before) if inserted != selected => {
            let after = (before + inserted).saturating_sub(selected);
            until(deadline, || {
                matches!(text.attribute("AXNumberOfCharacters"), Ok(Value::Number(count)) if count as usize == after)
                    || value_text(text).is_some_and(|value| value.encode_utf16().count() == after)
            })
        }
        _ => until(deadline, || matches!(text.attribute("AXSelectedTextRange"), Ok(Value::Range(at, 0)) if at == start + inserted)),
    };
    if done { Ok(()) } else { Err(Failure::unconfirmed(codes::ACTION_FAILED, format!("{what}: the field's text did not change as expected"))) }
}

#[cfg(test)]
mod tests {
    use super::{Edit, edit_for};
    use crate::input::{MENU_CONTROL, MENU_OPTION, MENU_SHIFT};

    #[test]
    fn reads_select_all_copy_cut_and_paste_from_command_alone() {
        assert_eq!(edit_for(('a', 0)), Some(Edit::SelectAll));
        assert_eq!(edit_for(('c', 0)), Some(Edit::Copy));
        assert_eq!(edit_for(('x', 0)), Some(Edit::Cut));
        assert_eq!(edit_for(('v', 0)), Some(Edit::Paste));
        // Paste and Match Style, and other shortcuts on the same keys, are not these edits.
        assert_eq!(edit_for(('v', MENU_SHIFT | MENU_OPTION)), None);
        assert_eq!(edit_for(('c', MENU_CONTROL)), None);
        assert_eq!(edit_for(('z', 0)), None);
    }
}
