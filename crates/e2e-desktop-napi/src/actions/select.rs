//! Choosing an option: a pop-up's menu, and a list's or table's rows, matched by the name the snapshot gives them.

use super::*;

/// The first of `options` (the items of one title) that is enabled, waited for within the action's budget, as
/// `enabled` waits for one control; refused, naming the option, when none is enabled in time.
pub(super) fn enabled_of(options: &[Element], deadline: Instant, label: &str) -> Outcome<Element> {
    let refuse_at = deadline.checked_sub(ANSWER_MARGIN).unwrap_or(deadline);
    loop {
        // An option the menu dropped since the scan is skipped: a live one of the title may still be enabled. With every
        // one gone, the menu changed under the select.
        let mut live = 0;
        for option in options {
            match option.attribute("AXEnabled") {
                Ok(value) if value.boolean() == Some(false) => live += 1,
                Err(ax::AX_INVALID_ELEMENT) => {}
                Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_API_DISABLED)) => return Err(unread(error, "select")),
                _ => return Ok(option.clone()),
            }
        }
        if live == 0 {
            return Err(unread(ax::AX_INVALID_ELEMENT, "select"));
        }
        if Instant::now() + POLL >= refuse_at {
            return Err(Failure::refused(codes::ACTION_FAILED, format!("the option \"{label}\" is disabled")));
        }
        go("select")?;
        sleep(POLL);
    }
}

/// How deep `row_label` reads into a row for its text: as deep as a snapshot may read (`desktop({ maxDepth })` allows up
/// to 50), so a row a locator names by its whole text is selected by that text too. A row deeper than this has a label it
/// cannot read whole, which counts as a read the app did not answer: never a match, and never proof the option is missing.
pub(super) const ROW_TEXT_DEPTH: usize = 50;

/// The name a list's row shows, as the snapshot names it: its own title or description (a text item's value), else,
/// with none, every text inside it in reading order, joined by spaces.
pub(super) fn row_label(element: &Element) -> Result<Option<String>, AXError> {
    if let Some(own) = own_label(element)? {
        return Ok(Some(own));
    }
    let mut texts = Vec::new();
    row_texts(element, 0, &mut texts)?;
    Ok(crate::snapshot::content_name(&texts))
}

/// An element's own name, as the snapshot gives it: its title, else the text of the element that labels it
/// (`AXTitleUIElement`), else its description, else, for a text (or a text field when `include_textfield` is true, as
/// in an AppKit combo box's dropdown rows), its value.
fn own_label_with(element: &Element, include_textfield: bool) -> Result<Option<String>, AXError> {
    let values = match element.attributes(&["AXRole", "AXTitle", "AXDescription", "AXValue", "AXTitleUIElement"]) {
        Ok(values) => values,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => return Ok(None),
    };
    let text = |index: usize| values[index].as_ref().and_then(Value::text).map(str::to_owned).filter(|text| !text.trim().is_empty());
    let role = roles::role(values[0].as_ref().and_then(Value::text).unwrap_or_default(), None);
    let labelled = match &values[4] {
        Some(Value::Element(label)) => crate::snapshot::label_of(label)?,
        _ => None,
    };
    let value_text = || {
        if roles::text(role) || (include_textfield && role == "textfield") {
            values[3].as_ref().and_then(Value::display).filter(|text| !text.trim().is_empty())
        } else {
            None
        }
    };
    Ok(text(1).or(labelled).or_else(|| text(2)).or_else(value_text))
}

/// An element's own name, as the snapshot gives it: its title, else the text of the element that labels it
/// (`AXTitleUIElement`), else its description, else, for a text, its value.
pub(super) fn own_label(element: &Element) -> Result<Option<String>, AXError> {
    own_label_with(element, false)
}

/// The name an `AXComboBox` dropdown row shows: AppKit wraps each preset item in an `AXGroup` containing an
/// `AXTextField` whose `AXValue` holds the option label.
pub(super) fn combo_item_label(element: &Element) -> Result<Option<String>, AXError> {
    if let Some(own) = own_label_with(element, true)? {
        return Ok(Some(own));
    }
    let mut texts = Vec::new();
    let children = |element: &Element| match element.elements("AXChildren", crate::snapshot::MAX_CHILDREN) {
        Ok(children) => Ok(children),
        Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => Ok(Vec::new()),
    };
    let role = |element: &Element| match element.attribute("AXRole") {
        Ok(value) => Ok(roles::role(value.text().unwrap_or_default(), None)),
        Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => Ok(roles::role("", None)),
    };
    let label = |element: &Element| own_label_with(element, true);
    gather_texts_matching(element, 0, &mut texts, &children, &role, &label, &|kind| roles::text(kind) || kind == "textfield")?;
    Ok(crate::snapshot::content_name(&texts))
}

/// The texts inside an element, in reading order, as the snapshot gathers a row's name from them.
pub(super) fn row_texts(element: &Element, depth: usize, texts: &mut Vec<String>) -> Result<(), AXError> {
    // Every child is read, as the snapshot reads them: a label cut short could match a prefix of the one asked for.
    let children = |element: &Element| match element.elements("AXChildren", crate::snapshot::MAX_CHILDREN) {
        Ok(children) => Ok(children),
        Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => Ok(Vec::new()),
    };
    let role = |element: &Element| match element.attribute("AXRole") {
        Ok(value) => Ok(roles::role(value.text().unwrap_or_default(), None)),
        Err(ax::AX_CANNOT_COMPLETE) => Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => Ok(roles::role("", None)),
    };
    gather_texts(element, depth, texts, &children, &role, &own_label)
}

/// The texts under `node`, gathered as the snapshot's walk gathers them for a name from content: every level is read,
/// a text's own children before the text itself, so a row holding "Invoice" and an untitled heading over "Paid" is
/// "Invoice Paid" here as it is in the snapshot. A scroll bar's parts are not read, as the snapshot reads none. A node
/// deeper than `ROW_TEXT_DEPTH` with children counts as a read the app did not answer.
pub(super) fn gather_texts<T>(
    node: &T,
    depth: usize,
    texts: &mut Vec<String>,
    children: &dyn Fn(&T) -> Result<Vec<T>, AXError>,
    role: &dyn Fn(&T) -> Result<&'static str, AXError>,
    label: &dyn Fn(&T) -> Result<Option<String>, AXError>,
) -> Result<(), AXError> {
    gather_texts_matching(node, depth, texts, children, role, label, &roles::text)
}

/// `gather_texts` parameterized by which roles contribute text (`include_role`).
pub(super) fn gather_texts_matching<T>(
    node: &T,
    depth: usize,
    texts: &mut Vec<String>,
    children: &dyn Fn(&T) -> Result<Vec<T>, AXError>,
    role: &dyn Fn(&T) -> Result<&'static str, AXError>,
    label: &dyn Fn(&T) -> Result<Option<String>, AXError>,
    include_role: &dyn Fn(&'static str) -> bool,
) -> Result<(), AXError> {
    let below = children(node)?;
    if !below.is_empty() && depth >= ROW_TEXT_DEPTH {
        return Err(ax::AX_CANNOT_COMPLETE);
    }
    for child in below {
        let kind = role(&child)?;
        if kind != "scrollbar" {
            gather_texts_matching(&child, depth + 1, texts, children, role, label, include_role)?;
        }
        if include_role(kind)
            && let Some(text) = label(&child)?
        {
            texts.push(text);
        }
    }
    Ok(())
}

/// The pop-up or menu button's menu, if it is already open.
/// `Err` when the app did not answer in time: a stall is no proof the menu is closed.
pub(super) fn current_menu(button: &Element) -> Result<Option<Element>, AXError> {
    let children = match button.elements("AXChildren", 32) {
        Ok(children) => children,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => return Ok(None),
    };
    for child in children {
        match child.attribute("AXRole") {
            Ok(role) if role.text() == Some("AXMenu") => return Ok(Some(child)),
            Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
            _ => {}
        }
    }
    Ok(None)
}

/// How long each way of closing a menu nothing was chosen from waits for it, past the action's deadline too: an open
/// menu covers the window.
pub(super) const MENU_CLOSE_WAIT: Duration = Duration::from_millis(500);

/// How long a menu that refused `AXCancel` is watched before Escape: the refusal may still have closed it.
pub(super) const MENU_CLOSE_GLANCE: Duration = Duration::from_millis(100);

/// Closes a menu nothing was chosen from, and answers whether it closed. It runs after the action's deadline too: each
/// way of closing gets a wait of its own, so an `AXCancel` that used its wait still leaves Escape time to be seen.
pub(super) fn close_menu(pid: i32, menu: &Element) -> bool {
    close_menu_with(
        cancelled,
        || windows::open_menus(pid) == 0,
        || menu.perform("AXCancel").is_ok(),
        || {
            // Escape goes to the process, which may have closed this menu and opened another: it is sent only while this
            // menu is still there, and a menu left open then makes the failure delivered.
            // The read waits on the app, and the caller may cancel meanwhile: it is checked again just before the key.
            if menu.attribute("AXRole").is_ok() && !cancelled() {
                let _ = input::parse_combo("escape").and_then(|combo| input::press(&combo, Route::Process(pid)));
            }
        },
    )
}

/// `close_menu`'s steps, over `stopped` (the caller cancelled), `closed` (no menu is open), `cancel` (sends `AXCancel`,
/// and says whether the menu took it), and `escape` (sends Escape).
pub(super) fn close_menu_with(stopped: impl Fn() -> bool, closed: impl Fn() -> bool, cancel: impl FnOnce() -> bool, escape: impl FnOnce()) -> bool {
    // A cancelled action's caller has moved on, and may be working with this menu or another: nothing more is sent, and
    // the menu may be open.
    if stopped() {
        return closed();
    }
    // A menu that answered the action with an error gets only a glance: an Escape sent once the menu closed would reach
    // the window under it (a sheet it cancels), so even then the driver looks before it sends one.
    let wait = if cancel() { MENU_CLOSE_WAIT } else { MENU_CLOSE_GLANCE };
    if until(Instant::now() + wait, &closed) {
        return true;
    }
    // A cancel that came while the menu was watched: an Escape now could close a menu the caller's next action opened.
    if stopped() {
        return false;
    }
    escape();
    until(Instant::now() + MENU_CLOSE_WAIT, closed)
}

/// The first `limit` items `matches` takes, and whether a read of one the app did not answer in time left an item
/// unread: that item may be the one asked for. Each read waits on the app, and a list can hold thousands of items: the
/// scan stops with the cut-off once the caller gave up or ran out of time.
pub(super) fn scan<T>(items: Vec<T>, what: &str, limit: usize, mut matches: impl FnMut(&T) -> Result<bool, AXError>) -> Outcome<(Vec<T>, bool)> {
    let mut found = Vec::new();
    let mut stalled = false;
    for item in items {
        go(what)?;
        match matches(&item) {
            Ok(true) => {
                found.push(item);
                if found.len() >= limit {
                    break;
                }
            }
            Ok(false) => {}
            Err(error) => stalled |= error == ax::AX_CANNOT_COMPLETE,
        }
    }
    Ok((found, stalled))
}

/// A select's failure before anything was chosen, once its menu was closed or failed to close. A menu that stayed open
/// changed the screen, and covers the window for the next action, so the failure is no longer "nothing sent".
pub(super) fn unclosed(failure: Failure, closed: bool) -> Failure {
    if closed { failure } else { failure.delivered().with_details(serde_json::json!({ "menu": "open" })) }
}

/// Formats a missing-option message for a combo box, appending `fill()` guidance when editable.
pub(super) fn combo_missing_message(wanted: &str, available: &[String], editable: bool) -> String {
    let base = crate::failure::missing_option_message("the list", wanted, available);
    if editable { format!("{base}; use fill() to enter a custom value") } else { base }
}

/// The open menu of a pop-up button, either as an `AXMenu` child of `entry.element` or as a newly opened detached
/// popup menu owned by `entry`'s window.
fn opened_popup_menu(entry: &Entry, before: usize, deadline: Instant) -> Option<Element> {
    if let Some(menu) = current_menu(&entry.element).ok().flatten() {
        return Some(menu);
    }
    if let Home::Window(window_id) = entry.home
        && windows::open_menus(entry.pid) > before
    {
        return crate::snapshot::open_popup_menu(entry.pid, window_id, deadline);
    }
    None
}

/// Waits until `entry`'s pop-up menu shows (as a child `AXMenu` or a detached popup menu on its window).
fn wait_popup_menu(entry: &Entry, before: usize, deadline: Instant) -> Option<Element> {
    let mut menu = None;
    until(deadline, || {
        menu = opened_popup_menu(entry, before, deadline);
        menu.is_some()
    });
    menu
}

/// Opens a pop-up button's menu via `AXPress` (falling back to `AXShowMenu` if offered and `AXPress` opened no menu)
/// or directly via `AXShowMenu` when `AXPress` is absent.
fn open_popup(entry: &Entry, deadline: Instant) -> Outcome<Element> {
    let element = &entry.element;
    let names = action_names(element, "open the list")?;
    let primary = if names.iter().any(|name| name == "AXPress") {
        "AXPress"
    } else if names.iter().any(|name| name == "AXShowMenu") {
        "AXShowMenu"
    } else {
        "AXPress"
    };
    let has_fallback = primary != "AXShowMenu" && names.iter().any(|name| name == "AXShowMenu");
    let before = windows::open_menus(entry.pid);
    perform(element, primary, "open the list")?;
    let first_wait = if has_fallback { deadline.min(Instant::now() + menu_clicks::MENU_FALLBACK_WAIT) } else { deadline };
    if let Some(menu) = wait_popup_menu(entry, before, first_wait) {
        return Ok(menu);
    }
    if has_fallback && go("open the list").is_ok() {
        if let Some(menu) = opened_popup_menu(entry, before, deadline) {
            return Ok(menu);
        }
        if perform(element, "AXShowMenu", "open the list").is_ok()
            && let Some(menu) = wait_popup_menu(entry, before, deadline)
        {
            return Ok(menu);
        }
    }
    Err(Failure::unconfirmed(codes::ACTION_FAILED, "the list's menu did not open"))
}

/// The open dropdown list (`AXList`, `AXTable`, or `AXMenu`) inside an `AXComboBox`, if expanded.
fn combo_list(combo: &Element) -> Result<Option<(Element, &'static str)>, AXError> {
    let children = match combo.elements("AXChildren", 32) {
        Ok(children) => children,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => return Ok(None),
    };
    for child in children {
        match child.attribute("AXRole") {
            Ok(role) => match role.text() {
                Some("AXList") => return Ok(Some((child, "AXList"))),
                Some("AXTable") => return Ok(Some((child, "AXTable"))),
                Some("AXMenu") => return Ok(Some((child, "AXMenu"))),
                Some("AXScrollArea") => {
                    let inner = match child.elements("AXChildren", 16) {
                        Ok(inner) => inner,
                        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                        Err(_) => continue,
                    };
                    for nested in inner {
                        match nested.attribute("AXRole") {
                            Ok(inner_role) => match inner_role.text() {
                                Some("AXList") => return Ok(Some((nested, "AXList"))),
                                Some("AXTable") => return Ok(Some((nested, "AXTable"))),
                                _ => {}
                            },
                            Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                            Err(_) => {}
                        }
                    }
                }
                _ => {}
            },
            Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
            Err(_) => {}
        }
    }
    Ok(None)
}

/// The disclosure button child inside an `AXComboBox`, used to open/close its dropdown when `AXExpanded` is not settable.
fn combo_toggle_button(combo: &Element) -> Option<Element> {
    let children = combo.elements("AXChildren", 16).ok()?;
    children.into_iter().find(|child| child.text("AXRole").as_deref() == Some("AXButton"))
}

/// Whether an `AXComboBox` dropdown is confirmed closed: `AXExpanded` is not `true` (and did not stall) and no
/// dropdown list child is present (and reading children did not stall).
fn combo_closed(combo: &Element) -> bool {
    !matches!(combo.attribute("AXExpanded"), Ok(Value::Bool(true)) | Err(ax::AX_CANNOT_COMPLETE)) && matches!(combo_list(combo), Ok(None))
}

/// Closes an open `AXComboBox` dropdown and reports whether it closed.
fn close_combo(combo: &Element) -> bool {
    close_combo_with(
        cancelled,
        || combo_closed(combo),
        || combo.settable("AXExpanded").unwrap_or(false),
        || {
            let _ = combo.set_bool("AXExpanded", false);
        },
        || combo_toggle_button(combo),
        |button| {
            let _ = button.perform("AXPress");
        },
        |check| until(Instant::now() + MENU_CLOSE_WAIT, check),
    )
}

/// `close_combo`'s steps, rechecking `stopped` after each AX read before mutating the control so cancelled actions
/// never send late cleanup input while still closing past deadline expiry when not cancelled.
pub(super) fn close_combo_with<B>(
    stopped: impl Fn() -> bool,
    closed: impl Fn() -> bool,
    expanded_settable: impl FnOnce() -> bool,
    collapse_expanded: impl FnOnce(),
    find_toggle: impl FnOnce() -> Option<B>,
    press_toggle: impl FnOnce(B),
    mut wait_until: impl FnMut(&dyn Fn() -> bool) -> bool,
) -> bool {
    if closed() || stopped() {
        return closed();
    }
    if expanded_settable() {
        if stopped() || closed() {
            return closed();
        }
        collapse_expanded();
        if wait_until(&closed) {
            return true;
        }
    }
    if closed() || stopped() {
        return closed();
    }
    if let Some(button) = find_toggle() {
        if stopped() || closed() {
            return closed();
        }
        press_toggle(button);
        if wait_until(&closed) {
            return true;
        }
    }
    closed()
}

/// Confirms that a combo box dropdown closed after choosing `label`, returning an unconfirmed failure when closure
/// cannot be confirmed so the caller knows the choice may have landed while the dropdown may still be open.
pub(super) fn confirm_combo_closed(label: &str, closed: bool) -> Outcome<()> {
    if closed {
        Ok(())
    } else {
        Err(unclosed(Failure::unconfirmed(codes::ACTION_FAILED, format!("chose \"{label}\", but the combo box's dropdown did not close")), false))
    }
}

/// Selects a preset option from an `AXComboBox` (editable or non-editable) by opening its dropdown list, matching
/// against its actual preset options, and never writing free text into an editable combo box.
fn select_combo_box(entry: &Entry, label: &str, deadline: Instant) -> Outcome<()> {
    let element = &entry.element;
    let editable = settable(element, "AXValue", "select")?;
    let already_open = combo_list(element).map_err(|error| unread(error, "read the combo box's list"))?;
    let (list, list_role) = if let Some(list) = already_open {
        list
    } else {
        if settable(element, "AXExpanded", "open the combo box")? {
            go("open the combo box")?;
            element.set_bool("AXExpanded", true).map_err(|error| write_failed(error, "open the combo box"))?;
        } else if let Some(button) = combo_toggle_button(element) {
            perform(&button, "AXPress", "open the combo box")?;
        } else if editable {
            return Err(Failure::refused(codes::ACTION_FAILED, "this combo box has no dropdown list of options to select; use fill() to set its value"));
        } else {
            return Err(Failure::refused(codes::ACTION_FAILED, "this combo box has no dropdown list of options to select"));
        }
        let mut opened = None;
        until(deadline, || {
            opened = combo_list(element).ok().flatten();
            opened.is_some()
        });
        match opened {
            Some(list) => list,
            None => {
                let closed = close_combo(element);
                return Err(unclosed(
                    if editable {
                        Failure::refused(codes::ACTION_FAILED, "this combo box did not show a dropdown list of options; use fill() to set its value")
                    } else {
                        Failure::unconfirmed(codes::ACTION_FAILED, "the combo box's dropdown list did not open")
                    },
                    closed,
                ));
            }
        }
    };

    let unchosen = |failure: Failure| unclosed(failure, close_combo(element));
    if list_role == "AXMenu" {
        let items = all(&list, "AXChildren", "read the list's options").map_err(unchosen)?;
        let mut available = Vec::new();
        let (found, stalled) = scan(items, "read the list's options", usize::MAX, |candidate| {
            let title = candidate.attribute("AXTitle")?;
            if let Some(text) = title.text() {
                available.push(text.to_owned());
            }
            Ok(title.text() == Some(label))
        })
        .map_err(unchosen)?;
        if found.is_empty() {
            return Err(unchosen(if stalled {
                unread(ax::AX_CANNOT_COMPLETE, "read the list's options")
            } else {
                Failure::refused(codes::ELEMENT_NOT_FOUND, combo_missing_message(label, &available, editable))
            }));
        }
        let item = enabled_of(&found, deadline, label).map_err(unchosen)?;
        perform(&item, "AXPress", "choose the option").map_err(|failure| match failure.delivery {
            Delivery::NotDelivered => unchosen(failure),
            Delivery::Unknown => failure,
        })?;
        if until(deadline, || value_text(element).as_deref() == Some(label)) {
            let closed = until(deadline, || windows::open_menus(entry.pid) == 0 && combo_closed(element))
                || ((windows::open_menus(entry.pid) == 0 || close_menu(entry.pid, &list)) && close_combo(element));
            return confirm_combo_closed(label, closed);
        }
        return Err(unclosed(
            Failure::unconfirmed(codes::ACTION_FAILED, format!("the list does not show \"{label}\" after it was chosen")),
            close_menu(entry.pid, &list) && close_combo(element),
        ));
    }

    let items = match all(&list, "AXRows", "read the list's options").map_err(unchosen)? {
        rows if rows.is_empty() => all(&list, "AXChildren", "read the list's options").map_err(unchosen)?,
        rows => rows,
    };
    if items.is_empty() {
        return Err(unchosen(if editable {
            Failure::refused(codes::ACTION_FAILED, "this combo box has no preset options in its dropdown list; use fill() to set its value")
        } else {
            Failure::refused(codes::ELEMENT_NOT_FOUND, crate::failure::missing_option_message("the list", label, &[]))
        }));
    }
    let mut available = Vec::new();
    let (found, stalled) = scan(items, "read the list's options", 2, |candidate| {
        let text = combo_item_label(candidate)?;
        if let Some(text) = &text {
            available.push(text.clone());
        }
        Ok(text.as_deref() == Some(label))
    })
    .map_err(unchosen)?;
    if found.len() > 1 {
        return Err(unchosen(Failure::refused(codes::ACTION_FAILED, format!("more than one option of the list is \"{label}\"; select it another way"))));
    }
    if stalled {
        return Err(unchosen(unread(ax::AX_CANNOT_COMPLETE, "read the list's options")));
    }
    let Some(item) = found.into_iter().next() else {
        return Err(unchosen(Failure::refused(codes::ELEMENT_NOT_FOUND, combo_missing_message(label, &available, editable))));
    };
    if settable(&list, "AXSelectedChildren", "select").map_err(unchosen)? {
        go("select").map_err(unchosen)?;
        list.set_elements("AXSelectedChildren", std::slice::from_ref(&item))
            .map_err(|error| if refuses(error) { unchosen(refused(error, "select")) } else { write_failed(error, "select") })?;
        // Only send AXConfirm when the combo box itself advertises it: AppKit forwards AXConfirm on a non-editable
        // NSComboBox that lacks it to the window's first responder.
        let has_confirm = action_names(element, "select").is_ok_and(|names| names.iter().any(|name| name == "AXConfirm"));
        if editable {
            // Collapse before committing so the target/action fires once on the closed control with the verified preset.
            let _ = close_combo(element);
            if value_text(element).as_deref() != Some(label) {
                go("choose the option").map_err(|failure| failure.delivered())?;
                element.set_text("AXValue", label).map_err(|error| write_failed(error, "choose the option").delivered())?;
            }
            if has_confirm {
                go("commit the option").map_err(|failure| failure.delivered())?;
                let _ = perform(element, "AXConfirm", "commit the option");
            }
        } else {
            if value_text(element).as_deref() != Some(label) {
                if has_confirm {
                    go("choose the option").map_err(|failure| failure.delivered())?;
                    let _ = perform(element, "AXConfirm", "choose the option");
                } else if combo_list(element).ok().flatten().is_some() {
                    go("choose the option").map_err(|failure| failure.delivered())?;
                    // Non-editable NSComboBox exposes neither settable AXValue nor AXConfirm; while its popup window is
                    // open, AppKit's NSComboBoxWindow intercepts Return to copy the highlighted row into AXValue, and a
                    // second Return while still expanded dismisses the popup tracking loop cleanly (closing solely via
                    // AXExpanded = false can leave the next open's first Return closing the stale tracking state).
                    let _ = input::parse_combo("enter").and_then(|combo| input::press(&combo, Route::Process(entry.pid)));
                    let _ = until(deadline.min(Instant::now() + MENU_CLOSE_WAIT), || value_text(element).as_deref() == Some(label));
                    if element.boolean("AXExpanded") == Some(true) && combo_list(element).ok().flatten().is_some() && go("close the combo box").is_ok() {
                        let _ = input::parse_combo("enter").and_then(|combo| input::press(&combo, Route::Process(entry.pid)));
                        let _ = until(deadline.min(Instant::now() + MENU_CLOSE_WAIT), || {
                            element.boolean("AXExpanded") != Some(true) && combo_list(element).ok().flatten().is_none()
                        });
                    }
                }
            }
            let _ = close_combo(element);
        }
    } else if choose_row(Some(&list), &item, deadline, &format!("\"{label}\" did not become selected")).map_err(|failure| match failure.delivery {
        Delivery::NotDelivered => unchosen(failure),
        Delivery::Unknown => failure,
    })? {
        let _ = close_combo(element);
    } else {
        perform(&item, "AXPress", "choose the option").map_err(|failure| match failure.delivery {
            Delivery::NotDelivered => unchosen(failure),
            Delivery::Unknown => failure,
        })?;
        let _ = close_combo(element);
    }
    if until(deadline, || value_text(element).as_deref() == Some(label)) {
        let closed = until(deadline, || combo_closed(element)) || close_combo(element);
        return confirm_combo_closed(label, closed);
    }
    Err(unclosed(Failure::unconfirmed(codes::ACTION_FAILED, format!("the list does not show \"{label}\" after it was chosen")), close_combo(element)))
}

pub(super) fn select(entry: &Entry, label: &str, deadline: Instant) -> Outcome<()> {
    let element = &entry.element;
    let (ax_role, role) = role_of(element, "select")?;
    // A pull-down keeps its own title, so a choice cannot be read back from it: tap it and the menu item instead.
    if ax_role == "AXMenuButton" {
        return Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "a pull-down menu shows no selected option; tap it, then tap the menu item"));
    }
    // A disabled pop-up ignores the press that would open its list.
    enabled(element, deadline, "select")?;
    if ax_role == "AXPopUpButton" {
        // A menu the user or a tap already opened on this button is the list: a press would close it. With it open, the
        // option shown is chosen from it too, so the menu does not stay open over the window.
        let mut already_open = current_menu(element).map_err(|error| unread(error, "read the list's menu"))?;
        if already_open.is_none()
            && let Home::Window(window_id) = entry.home
        {
            already_open = crate::snapshot::open_popup_menu_for_control(entry.pid, window_id, element, deadline);
        }
        if already_open.is_none() && value_text(element).as_deref() == Some(label) {
            return Ok(());
        }
        let menu = if let Some(menu) = already_open {
            menu
        } else {
            // A menu still closing (the last select's) would take the press.
            until(deadline, || windows::open_menus(entry.pid) == 0);
            open_popup(entry, deadline)?
        };
        // Until the item is pressed nothing is chosen: a failure closes the menu again, and says when it stayed open,
        // since an open menu covers the window for the next action.
        let unchosen = |failure: Failure| unclosed(failure, close_menu(entry.pid, &menu));
        let items = all(&menu, "AXChildren", "read the list's options").map_err(unchosen)?;
        // A title the app did not answer in time may be the option asked for: that is no proof it is missing.
        let mut available = Vec::new();
        let (found, stalled) = scan(items, "read the list's options", usize::MAX, |candidate| {
            let title = candidate.attribute("AXTitle")?;
            if let Some(text) = title.text() {
                available.push(text.to_owned());
            }
            Ok(title.text() == Some(label))
        })
        .map_err(unchosen)?;
        if found.is_empty() {
            return Err(unchosen(if stalled {
                unread(ax::AX_CANNOT_COMPLETE, "read the list's options")
            } else {
                Failure::refused(codes::ELEMENT_NOT_FOUND, crate::failure::missing_option_message("the list", label, &available))
            }));
        }
        // An enabled option of that title is the one; a disabled one that comes first must not hide it. A disabled option
        // takes the press and ignores it: every one of that title is waited for, and the select refused as disabled, not
        // as missing, only when none is enabled in time.
        let item = enabled_of(&found, deadline, label).map_err(unchosen)?;
        perform(&item, "AXPress", "choose the option").map_err(|failure| match failure.delivery {
            // Refused before the press (out of time, cancelled, the item gone): nothing was chosen.
            Delivery::NotDelivered => unchosen(failure),
            Delivery::Unknown => failure,
        })?;
        if until(deadline, || value_text(element).as_deref() == Some(label)) {
            // The menu fades out after the choice; the next action must not land on it.
            until(deadline, || windows::open_menus(entry.pid) == 0);
            return Ok(());
        }
        return Err(Failure::unconfirmed(codes::ACTION_FAILED, format!("the list does not show \"{label}\" after it was chosen")));
    }
    if ax_role == "AXComboBox" {
        return select_combo_box(entry, label, deadline);
    }
    if roles::collection(role) {
        // A tab view's children hold the active tab's content beside its tabs: only a tab is an option of it, or a radio
        // button inside the content could be pressed by its label, and a text there could make a tab look ambiguous.
        let rows = if ax_role == "AXTabGroup" {
            tabs_of(element)?
        } else {
            match all(element, "AXRows", "read the list's rows")? {
                rows if rows.is_empty() => all(element, "AXChildren", "read the list's rows")?,
                rows => rows,
            }
        };
        // A row the app did not answer in time may be the option asked for: that is no proof it is missing.
        // Two rows that show the label leave the choice open: neither is selected, as no handler of the wrong one may run.
        let mut available = Vec::new();
        let (found, stalled) = scan(rows, "read the list's rows", 2, |candidate| {
            let text = row_label(candidate)?;
            if let Some(text) = &text {
                available.push(text.clone());
            }
            Ok(text.as_deref() == Some(label))
        })?;
        if found.len() > 1 {
            return Err(Failure::refused(codes::ACTION_FAILED, format!("more than one option of the list is \"{label}\"; select it another way")));
        }
        // A row whose label could not be read may show the label too: one match is no proof it is the only one.
        if stalled {
            return Err(unread(ax::AX_CANNOT_COMPLETE, "read the list's rows"));
        }
        let Some(row) = found.into_iter().next() else {
            return Err(Failure::refused(codes::ELEMENT_NOT_FOUND, crate::failure::missing_option_message("the list", label, &available)));
        };
        let (_, row_role) = role_of(&row, "select")?;
        if matches!(row_role, "radiobutton" | "tab") {
            // An app can refuse the choice (an NSTabViewDelegate's shouldSelect) while the press itself succeeds: the
            // option must show it is the selected one.
            let selected = || row.boolean("AXSelected") == Some(true) || toggle_state(&row) == Some(1);
            if !selected() {
                // A disabled option takes the press and ignores it.
                enabled(&row, deadline, "select")?;
                perform(&row, "AXPress", "choose the option")?;
                if !until(deadline, selected) {
                    return Err(Failure::unconfirmed(codes::ACTION_FAILED, format!("\"{label}\" did not become selected")));
                }
            }
            return Ok(());
        }
        if choose_row(Some(element), &row, deadline, &format!("\"{label}\" did not become selected"))? {
            return Ok(());
        }
        return Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "the list takes no selection through accessibility"));
    }
    Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("a {role} has no options to select")))
}

/// The tabs of a tab view: its `AXTabs`, else those of its children that read as tabs. A plain radio button among the
/// children is the page's, not a tab: AppKit's tab buttons carry the `AXTabButton` subrole, which reads as `tab`.
fn tabs_of(group: &Element) -> Outcome<Vec<Element>> {
    let tabs = all(group, "AXTabs", "read the tabs")?;
    if !tabs.is_empty() {
        return Ok(tabs);
    }
    let mut found = Vec::new();
    for child in all(group, "AXChildren", "read the tabs")? {
        if role_of(&child, "read the tabs")?.1 == "tab" {
            found.push(child);
        }
    }
    Ok(found)
}

/// Selects `row`, through `list`'s `AXSelectedRows` when the list takes it, else through the row's own `AXSelected`, and
/// waits for the row to show it is selected (`unselected` when it does not). `Ok(false)` when neither can be written:
/// nothing was sent.
pub(super) fn choose_row(list: Option<&Element>, row: &Element, deadline: Instant, unselected: &str) -> Outcome<bool> {
    let by_rows = match list {
        Some(list) => settable(list, "AXSelectedRows", "select")?,
        None => false,
    };
    if !by_rows && !settable(row, "AXSelected", "select")? {
        return Ok(false);
    }
    // The reads before can take long on a slow app; the caller may have given up since.
    go("select")?;
    let written = match list {
        Some(list) if by_rows => list.set_elements("AXSelectedRows", std::slice::from_ref(row)),
        _ => row.set_bool("AXSelected", true),
    };
    written.map_err(|error| write_failed(error, "select the row"))?;
    if until(deadline, || row.boolean("AXSelected") == Some(true)) {
        return Ok(true);
    }
    Err(Failure::unconfirmed(codes::ACTION_FAILED, unselected))
}
