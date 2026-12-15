//! An app's menu bar, read through its accessibility tree, and one of its
//! items pressed. The menus are read closed: a Cocoa app lists every item of
//! its main menu whether or not the menu is open, and presses one the same way,
//! so nothing opens on screen and the app may stay in the background.

use crate::actions::{guarded, perform, unread};
use crate::ax::{self, Element, Value};
use crate::failure::{Delivery, Failure, Outcome, codes};
use crate::layout::{self, Layer};
use crate::process;
use serde::Serialize;
use std::time::Instant;

/// How deep submenus are followed, past the menu bar: a cycle in a broken tree stops here, far below any app's nesting.
const MAX_DEPTH: usize = 32;

/// One item of a menu, or of the menu bar.
#[derive(Serialize, Debug, PartialEq)]
pub struct MenuItem {
    pub title: String,
    pub enabled: bool,
    /// The item shows a mark: a check, a dot, or a dash.
    pub checked: bool,
    /// Its key equivalent in the `press` grammar (`Shift+Meta+D`), when it has one this reader can name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    /// The items of its submenu; absent for an item that runs something.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submenu: Option<Vec<MenuItem>>,
}

/// The modifier bits of `AXMenuItemCmdModifiers`. With none of them, the key goes with Command alone.
const MODIFIER_SHIFT: i64 = 1;
const MODIFIER_OPTION: i64 = 1 << 1;
const MODIFIER_CONTROL: i64 = 1 << 2;
const MODIFIER_NO_COMMAND: i64 = 1 << 3;
/// The bits above name keys the `press` grammar cannot (Fn, the globe key): such a key equivalent is left out.
const MODIFIERS_NAMED: i64 = MODIFIER_SHIFT | MODIFIER_OPTION | MODIFIER_CONTROL | MODIFIER_NO_COMMAND;

/// The key a menu shows as a glyph rather than a character (`AXMenuItemCmdGlyph`), by its name in the `press` grammar.
fn glyph_key(glyph: i64) -> Option<&'static str> {
    Some(match glyph {
        0x02 => "Tab",
        0x04 => "Enter",
        0x09 => "Space",
        0x0A => "Delete",
        0x0B => "Enter",
        0x17 => "Backspace",
        0x1B => "Escape",
        0x62 => "PageUp",
        0x64 => "ArrowLeft",
        0x65 => "ArrowRight",
        0x66 => "Home",
        0x68 => "ArrowUp",
        0x69 => "End",
        0x6A => "ArrowDown",
        0x6B => "PageDown",
        0x6F..=0x7A => return function_key(glyph - 0x6F + 1),
        _ => return None,
    })
}

fn function_key(number: i64) -> Option<&'static str> {
    ["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12"].get(usize::try_from(number - 1).ok()?).copied()
}

/// The key a menu names by a character from Unicode's private range for function keys (`NSUpArrowFunctionKey` and the rest), or by a control character.
/// A printed character is named only when a native press can press it: a letter, a digit, or unshifted US punctuation.
/// Shifted punctuation (`?`, `!`) is left out, as is `+`, the grammar's separator.
fn character_key(character: char) -> Option<String> {
    let named = match character as u32 {
        0xF700 => "ArrowUp",
        0xF701 => "ArrowDown",
        0xF702 => "ArrowLeft",
        0xF703 => "ArrowRight",
        0xF704..=0xF70F => return function_key(i64::from(character as u32 - 0xF704 + 1)).map(str::to_owned),
        0xF728 => "Delete",
        0xF729 => "Home",
        0xF72B => "End",
        0xF72C => "PageUp",
        0xF72D => "PageDown",
        0x08 | 0x7F => "Backspace",
        0x09 => "Tab",
        0x0D | 0x03 => "Enter",
        0x1B => "Escape",
        0x20 => "Space",
        _ if character.is_ascii_alphanumeric() || ",./;'[]\\-=`".contains(character) => return Some(character.to_string()),
        _ => return None,
    };
    Some(named.to_owned())
}

/// The current keyboard layout's key tables, read once per menu read: a native press of a shortcut with Command,
/// Control, or Alt needs the key that types its character on this layout (`input::parse_combo`), in the Command layer
/// when Command is held. A table that cannot be read has no keys, as the press then refuses.
struct Keys {
    command: Option<Vec<(u16, char)>>,
    plain: Option<Vec<(u16, char)>>,
}

impl Keys {
    fn read() -> Self {
        Keys { command: layout::characters(Layer::Command), plain: layout::characters(Layer::Plain) }
    }

    fn has(&self, character: char, command: bool) -> bool {
        let table = if command { &self.command } else { &self.plain };
        table.as_deref().is_some_and(|table| layout::code_for(character.to_ascii_lowercase(), table).is_some())
    }
}

/// A key equivalent in the `press` grammar: Control, Alt, Shift, and Meta, in the order macOS shows them, then the key.
/// `has_key` says whether this Mac's layout has a key for a character with Command held or not; a shortcut whose
/// character has none (`Control+2` on AZERTY, where the digits need Shift) is left out.
fn shortcut(character: Option<&str>, glyph: Option<i64>, modifiers: i64, has_key: &dyn Fn(char, bool) -> bool) -> Option<String> {
    if modifiers & !MODIFIERS_NAMED != 0 {
        return None;
    }
    let command = modifiers & MODIFIER_NO_COMMAND == 0;
    let key = match character.filter(|text| !text.is_empty()) {
        Some(text) => {
            let mut characters = text.chars();
            match (characters.next(), characters.next()) {
                (Some(character), None) => {
                    let key = character_key(character)?;
                    let printed = key.len() == 1 && character.is_ascii_graphic();
                    if printed && (command || modifiers & (MODIFIER_CONTROL | MODIFIER_OPTION) != 0) && !has_key(character, command) {
                        return None;
                    }
                    key
                }
                _ => return None,
            }
        }
        None => glyph_key(glyph?)?.to_owned(),
    };
    let mut parts: Vec<String> = Vec::new();
    if modifiers & MODIFIER_CONTROL != 0 {
        parts.push("Control".into());
    }
    if modifiers & MODIFIER_OPTION != 0 {
        parts.push("Alt".into());
    }
    if modifiers & MODIFIER_SHIFT != 0 {
        parts.push("Shift".into());
    }
    if modifiers & MODIFIER_NO_COMMAND == 0 {
        parts.push("Meta".into());
    }
    // A menu shows a letter capitalized. With no Control, Alt, or Meta, a native press of a capital adds Shift, so a
    // key equivalent of the letter alone is named in lower case.
    let key = if key.len() == 1 && parts.iter().all(|part| part == "Shift") { key.to_ascii_lowercase() } else { key };
    parts.push(key);
    Some(parts.join("+"))
}

/// The app's menu bar element. An app with none (an agent app, or one still starting) fails as `ELEMENT_NOT_FOUND`.
fn menu_bar(pid: i32) -> Outcome<Element> {
    match Element::application(pid).attribute("AXMenuBar") {
        Ok(Value::Element(element)) => Ok(element),
        Ok(_) | Err(ax::AX_NO_VALUE | ax::AX_ATTRIBUTE_UNSUPPORTED) => Err(Failure::refused(codes::ELEMENT_NOT_FOUND, "the app has no menu bar")),
        Err(error) => Err(unread(error, "read the app's menu bar")),
    }
}

/// The items of a menu bar, or of the menu an item opens: the menu bar's own children, or the items of an item's one `AXMenu` child.
/// The menu bar leaves out its first menu, the system's Apple menu (Restart, Shut Down, Log Out), which belongs to no
/// app. AppKit puts it first in every app's menu bar, so its place names it, whatever the title reads in the system's
/// language; `actions/menus.rs` skips it the same way.
fn items_of(element: &Element, menu_bar: bool) -> Outcome<Vec<Element>> {
    let children = all_children(element)?;
    if menu_bar {
        return Ok(children.into_iter().skip(1).collect());
    }
    match children.into_iter().next() {
        Some(menu) => all_children(&menu),
        None => Ok(Vec::new()),
    }
}

/// Every child of a menu, however many it has.
fn all_children(element: &Element) -> Outcome<Vec<Element>> {
    let count = element.count("AXChildren").map_err(|error| unread(error, "read a menu"))?;
    element.elements("AXChildren", count).map_err(|error| unread(error, "read a menu"))
}

const ITEM_ATTRIBUTES: [&str; 7] =
    ["AXRole", "AXTitle", "AXEnabled", "AXMenuItemMarkChar", "AXMenuItemCmdChar", "AXMenuItemCmdGlyph", "AXMenuItemCmdModifiers"];

/// One item's attributes, `None` for a separator: an item with no title.
struct ItemFacts {
    title: String,
    enabled: bool,
    checked: bool,
    shortcut: Option<String>,
    /// Whether it opens a submenu: an item of the menu bar always does, a menu item when it has a child.
    has_submenu: bool,
}

/// An item's facts; its shortcut only with the layout's `keys`, which a read that presses nothing skips.
fn facts(element: &Element, in_menu_bar: bool, keys: Option<&Keys>) -> Outcome<Option<ItemFacts>> {
    let values = element.attributes(&ITEM_ATTRIBUTES).map_err(|error| unread(error, "read a menu item"))?;
    let text = |index: usize| values[index].as_ref().and_then(Value::text).map(str::to_owned);
    let number = |index: usize| match values[index].as_ref() {
        Some(Value::Number(number)) => Some(*number as i64),
        _ => None,
    };
    let title = text(1).unwrap_or_default();
    if title.is_empty() {
        return Ok(None);
    }
    // A leaf item has no children to count; any other failure is a read that did not complete.
    let has_submenu = in_menu_bar
        || match element.count("AXChildren") {
            Ok(count) => count > 0,
            Err(ax::AX_NO_VALUE | ax::AX_ATTRIBUTE_UNSUPPORTED) => false,
            Err(error) => return Err(unread(error, "read a menu item")),
        };
    Ok(Some(ItemFacts {
        title,
        enabled: values[2].as_ref().and_then(Value::boolean).unwrap_or(true),
        checked: text(3).is_some_and(|mark| !mark.is_empty()),
        shortcut: match keys {
            Some(keys) if !has_submenu => shortcut(text(4).as_deref(), number(5), number(6).unwrap_or(0), &|character, command| keys.has(character, command)),
            _ => None,
        },
        has_submenu,
    }))
}

fn read_items(element: &Element, menu_bar: bool, depth: usize, keys: &Keys, deadline: Instant) -> Outcome<Vec<MenuItem>> {
    let mut out = Vec::new();
    for item in items_of(element, menu_bar)? {
        if Instant::now() >= deadline {
            return Err(Failure::timeout("read the menu bar"));
        }
        let Some(facts) = facts(&item, menu_bar, Some(keys))? else { continue };
        let submenu = if facts.has_submenu && depth < MAX_DEPTH { Some(read_items(&item, false, depth + 1, keys, deadline)?) } else { None };
        out.push(MenuItem { title: facts.title, enabled: facts.enabled, checked: facts.checked, shortcut: facts.shortcut, submenu });
    }
    Ok(out)
}

/// Every item of the app's menu bar, with their submenus, from the menu named for the app on. Items macOS adds to an
/// app's menus (in Edit and Window) are listed too, in the system's language. Items with no title (a separator, an
/// icon-only item), hidden items, and the Apple menu are not.
pub fn read(pid: i32, deadline: Instant) -> Outcome<Vec<MenuItem>> {
    of_live_app(pid, menu_bar(pid).and_then(|bar| read_items(&bar, true, 0, &Keys::read(), deadline)))
}

/// The outcome of a call on the app `pid`, unless it failed with nothing sent and the app is gone: a read of a menu of
/// an app that quit fails as a stall or a gone element, which the caller would read again until its time ran out.
fn of_live_app<T>(pid: i32, outcome: Outcome<T>) -> Outcome<T> {
    match outcome {
        Err(failure) if failure.delivery == Delivery::NotDelivered && !process::alive(pid) => {
            Err(Failure::refused(codes::APP_NOT_FOUND, format!("no process {pid} is running")))
        }
        outcome => outcome,
    }
}

/// One item of one menu, as `menu.click` matches a path against it: no shortcut and no submenu read.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LevelItem {
    pub title: String,
    pub enabled: bool,
    pub has_submenu: bool,
}

/// The items of the menu `path` opens, one exact title per level from the menu bar down (an empty path: the menu bar's
/// own). Only the menus on the path are read, however large the others are. A title that is missing, that two items
/// share, or whose item opens no submenu is refused.
pub fn level(pid: i32, path: &[String], deadline: Instant) -> Outcome<Vec<LevelItem>> {
    of_live_app(pid, level_of(pid, path, deadline))
}

/// `level`, without the check that a failure is not an app that quit.
fn level_of(pid: i32, path: &[String], deadline: Instant) -> Outcome<Vec<LevelItem>> {
    let mut current = menu_bar(pid)?;
    let mut in_menu_bar = true;
    let mut walked: Vec<&str> = Vec::new();
    for title in path {
        if Instant::now() >= deadline {
            return Err(Failure::timeout("read a menu"));
        }
        walked.push(title);
        let Some((element, facts)) = find(level_items(&current, in_menu_bar, deadline)?, title, &walked)? else {
            return Err(Failure::refused(codes::ELEMENT_NOT_FOUND, format!("the menu has no item {}", quoted(&walked))));
        };
        if !facts.has_submenu {
            return Err(Failure::refused(codes::ELEMENT_NOT_FOUND, format!("{} opens no submenu", quoted(&walked))));
        }
        current = element;
        in_menu_bar = false;
    }
    Ok(level_items(&current, in_menu_bar, deadline)?
        .into_iter()
        .map(|(_, facts)| LevelItem { title: facts.title, enabled: facts.enabled, has_submenu: facts.has_submenu })
        .collect())
}

/// Presses the menu item `path` names, one title per level from the menu bar down, each the one item with exactly
/// that title. `titles` holds, per level, the titles of every item the caller read there: the caller chose the path on
/// that read (by a pattern, say), so a level that now reads otherwise is refused and the caller reads again. It must
/// run something: an item that opens a submenu, a disabled one, or a title two items share is refused too, and
/// nothing is pressed. The press runs the item's action as choosing it from the open menu does.
pub fn click(pid: i32, path: &[String], titles: &[Vec<String>], input_id: Option<u32>, deadline: Instant) -> Outcome<()> {
    if path.is_empty() {
        return Err(Failure::refused(codes::INVALID_ARGS, "name a menu item by its path from the menu bar"));
    }
    if titles.len() != path.len() {
        return Err(Failure::refused(codes::INVALID_ARGS, "give the titles read at each level of the path"));
    }
    let outcome = guarded(input_id, deadline, || {
        let mut current = menu_bar(pid)?;
        let mut in_menu_bar = true;
        let mut walked: Vec<&str> = Vec::new();
        for (index, (title, read)) in path.iter().zip(titles).enumerate() {
            walked.push(title);
            let items = level_items(&current, in_menu_bar, deadline)?;
            if !items.iter().map(|(_, facts)| facts.title.as_str()).eq(read.iter().map(String::as_str)) {
                let at = if index == 0 { "the menu bar".to_owned() } else { quoted(&walked[..index]) };
                return Err(Failure::refused(codes::ACTION_FAILED, format!("{at} changed since it was read")));
            }
            let found = find(items, title, &walked)?;
            let Some((element, facts)) = found else {
                return Err(Failure::refused(codes::ELEMENT_NOT_FOUND, format!("the menu has no item {}", quoted(&walked))));
            };
            let last = index == path.len() - 1;
            if !last && !facts.has_submenu {
                return Err(Failure::refused(codes::ELEMENT_NOT_FOUND, format!("{} opens no submenu", quoted(&walked))));
            }
            if last && facts.has_submenu {
                return Err(Failure::refused(codes::ACTION_FAILED, format!("{} opens a submenu: name an item in it", quoted(&walked))));
            }
            if last && !facts.enabled {
                return Err(Failure::refused(codes::ACTION_FAILED, format!("{} is disabled", quoted(&walked))));
            }
            current = element;
            in_menu_bar = false;
        }
        // An error answer cannot show the item did not run (it may have rebuilt the menu as it ran): `perform` reads
        // the item again to tell, and reports an unclear answer as delivered, so the caller does not press it twice.
        perform(&current, "AXPress", "press the menu item")
    });
    of_live_app(pid, outcome)
}

/// The items of one menu with their facts, separators left out, read until the deadline.
fn level_items(parent: &Element, menu_bar: bool, deadline: Instant) -> Outcome<Vec<(Element, ItemFacts)>> {
    let mut out = Vec::new();
    for item in items_of(parent, menu_bar)? {
        if Instant::now() >= deadline {
            return Err(Failure::timeout("read a menu"));
        }
        if let Some(facts) = facts(&item, menu_bar, None)? {
            out.push((item, facts));
        }
    }
    Ok(out)
}

/// The one item of a menu with exactly `title`. Two such items are refused: pressing the first could run another
/// command than the one the caller meant.
fn find(items: Vec<(Element, ItemFacts)>, title: &str, walked: &[&str]) -> Outcome<Option<(Element, ItemFacts)>> {
    let mut found = None;
    for (item, facts) in items {
        if facts.title == title {
            if found.is_some() {
                return Err(Failure::refused(codes::ACTION_FAILED, format!("the menu has more than one item {}", quoted(walked))));
            }
            found = Some((item, facts));
        }
    }
    Ok(found)
}

fn quoted(path: &[&str]) -> String {
    path.iter().map(|title| format!("\"{title}\"")).collect::<Vec<_>>().join(" > ")
}

#[cfg(test)]
mod tests {
    use super::shortcut;

    /// A layout with a key for every character.
    const ANY: fn(char, bool) -> bool = |_, _| true;

    #[test]
    fn names_a_key_equivalent_in_the_press_grammar() {
        assert_eq!(shortcut(Some("K"), None, 0, &ANY).as_deref(), Some("Meta+K"));
        assert_eq!(shortcut(Some("D"), None, 1, &ANY).as_deref(), Some("Shift+Meta+D"));
        assert_eq!(shortcut(Some("F"), None, 4 | 2, &ANY).as_deref(), Some("Control+Alt+Meta+F"));
        assert_eq!(shortcut(Some("x"), None, 8, &ANY).as_deref(), Some("x"));
        assert_eq!(shortcut(Some("X"), None, 8, &ANY).as_deref(), Some("x"));
        assert_eq!(shortcut(Some("X"), None, 8 | 1, &ANY).as_deref(), Some("Shift+x"));
        assert_eq!(shortcut(Some("/"), None, 0, &ANY).as_deref(), Some("Meta+/"));
        assert_eq!(shortcut(Some("\u{f700}"), None, 2, &ANY).as_deref(), Some("Alt+Meta+ArrowUp"));
        assert_eq!(shortcut(None, Some(0x6F + 4), 0, &ANY).as_deref(), Some("Meta+F5"));
        assert_eq!(shortcut(None, Some(0x1B), 8, &ANY).as_deref(), Some("Escape"));
        // `+` is the grammar's separator, and a key this reader cannot name is left out rather than guessed.
        assert_eq!(shortcut(Some("+"), None, 0, &ANY), None);
        // Shifted punctuation has no key of its own in a native press, and Fn (0x10, Toggle Full Screen's) has no name.
        assert_eq!(shortcut(Some("?"), None, 0, &ANY), None);
        assert_eq!(shortcut(Some("F"), None, 0x10 | 8, &ANY), None);
        assert_eq!(shortcut(None, Some(0x14), 0, &ANY), None);
        assert_eq!(shortcut(None, None, 0, &ANY), None);
        // A layout with no unshifted key for the character (AZERTY's `2`) has no shortcut a native press can press; a
        // key equivalent without Command, Control, or Alt is typed, not looked up.
        let azerty = |character: char, _| character != '2';
        assert_eq!(shortcut(Some("2"), None, 4 | 8, &azerty), None);
        assert_eq!(shortcut(Some("2"), None, 0, &azerty), None);
        assert_eq!(shortcut(Some("K"), None, 0, &azerty).as_deref(), Some("Meta+K"));
        assert_eq!(shortcut(Some("2"), None, 8, &azerty).as_deref(), Some("2"));
        assert_eq!(shortcut(None, Some(0x1B), 0, &|_, _| false).as_deref(), Some("Meta+Escape"));
    }
}
