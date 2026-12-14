//! Keeps the user's clipboard across a session's Copy and Cut. Before a Copy or Cut shortcut goes to the app, every
//! item on the general pasteboard is saved with each of its types; when the last session that pressed one ends, the
//! saved items go back, unless something other than a session's key wrote the pasteboard since (the user copied
//! something new, which stays). The pasteboard's change count tells the writes apart.
//!
//! One keeper serves the process, so the sessions of one `e2e mcp` server or one worker share it: a session that ends
//! while another still holds the pasteboard leaves the other's copy in place, and the last one restores.
//!
//! The saved items are the user's data and can hold a password: nothing here logs, reports, or returns them.

use crate::actions::ANSWER_MARGIN;
use crate::failure::{Delivery, Failure, Outcome, codes};
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardWriting};
use objc2_foundation::{NSArray, NSData, NSString};
use std::collections::BTreeSet;
use std::sync::{Mutex, MutexGuard, PoisonError, TryLockError};
use std::thread::sleep;
use std::time::{Duration, Instant};

/// How long a press waits for the app to write the pasteboard after its Copy or Cut.
const WRITE_WAIT: Duration = Duration::from_millis(1000);
const POLL: Duration = Duration::from_millis(10);

/// What a pasteboard held: each item's types and their data, in order.
/// No `Debug`: the items can hold a password, and nothing may print them.
#[derive(Clone, Default)]
pub struct Contents(Vec<Vec<(String, Vec<u8>)>>);

/// A pasteboard the keeper saves and restores.
pub trait Board {
    /// A number that changes with every write.
    fn change_count(&self) -> isize;
    fn save(&self) -> Contents;
    /// Replaces what the pasteboard holds with `contents`; false when it took none of it.
    fn restore(&self, contents: &Contents) -> bool;
}

/// The user's pasteboard while sessions hold it.
struct Kept {
    contents: Contents,
    /// The change count when the contents were saved, then after each write a session's key made.
    count: isize,
    /// Whether a session's key wrote the pasteboard since it was saved.
    written: bool,
    holders: BTreeSet<u32>,
}

/// What `release` did.
#[derive(Debug, PartialEq, Eq)]
pub enum Released {
    /// Nothing was saved, or another session still holds the pasteboard.
    Kept,
    /// The saved items are back on the pasteboard.
    Restored,
    /// No session's key wrote the pasteboard, so it still holds the user's items.
    Unchanged,
    /// Something other than a session's key wrote the pasteboard last, and its items stay.
    Replaced,
}

/// What `before` did for a holder.
pub struct Hold {
    /// The change count to watch for the app's write.
    pub count: isize,
    /// Whether the holder was not holding the pasteboard before.
    pub added: bool,
}

#[derive(Default)]
pub struct Keeper(Option<Kept>);

impl Keeper {
    /// Before a Copy or Cut from `holder`: saves the pasteboard unless it still holds what a session's key wrote there,
    /// or the items saved before.
    pub fn before(&mut self, board: &impl Board, holder: u32) -> Hold {
        let now = board.change_count();
        let added = match &mut self.0 {
            Some(kept) if kept.count == now => kept.holders.insert(holder),
            other => {
                // The pasteboard changed since the last save or write a session made: the user copied something, and that
                // is what goes back. Sessions that held the old items hold the new ones.
                let mut holders = other.take().map(|kept| kept.holders).unwrap_or_default();
                let added = holders.insert(holder);
                *other = Some(Kept { contents: board.save(), count: now, written: false, holders });
                added
            }
        };
        Hold { count: now, added }
    }

    /// Takes back the hold `before` added for a key that was then not sent: the session's release may have run already.
    /// Items no one holds and no key wrote over are dropped, so the user's data does not stay in memory for nothing.
    pub fn unhold(&mut self, holder: u32) {
        if let Some(kept) = &mut self.0 {
            kept.holders.remove(&holder);
            if kept.holders.is_empty() && !kept.written {
                self.0 = None;
            }
        }
    }

    /// The app wrote the pasteboard after the key: `after` is its change count then.
    pub fn wrote(&mut self, before: isize, after: isize) {
        if let Some(kept) = &mut self.0
            && kept.count == before
        {
            kept.count = after;
            kept.written = true;
        }
    }

    /// Ends `holder`'s hold. The last holder restores the saved items, if a session's key wrote the pasteboard last.
    /// Items a failed restore left with no holder are tried again by any session's release.
    pub fn release(&mut self, board: &impl Board, holder: u32) -> Outcome<Released> {
        let Some(kept) = &mut self.0 else { return Ok(Released::Kept) };
        if !kept.holders.is_empty() && (!kept.holders.remove(&holder) || !kept.holders.is_empty()) {
            return Ok(Released::Kept);
        }
        let Some(mut kept) = self.0.take() else { return Ok(Released::Kept) };
        if !kept.written {
            return Ok(Released::Unchanged);
        }
        if board.change_count() != kept.count {
            return Ok(Released::Replaced);
        }
        if !board.restore(&kept.contents) {
            // Kept with no holder, so the next release tries again, this session's at dispose or a later session's: the
            // failed restore's own clear is not a write to keep. An ended session left as a holder would block them all.
            kept.count = board.change_count();
            self.0 = Some(kept);
            return Err(Failure::refused(codes::ACTION_FAILED, "the clipboard held before the session's Copy or Cut could not be put back"));
        }
        Ok(Released::Restored)
    }
}

static KEEPER: Mutex<Keeper> = Mutex::new(Keeper(None));

/// One Copy or Cut at a time in the process, from the save to the end of the watch. Two that overlap would see each
/// other's writes: a save could take the other session's copy for the user's, and a watch could miss its own app's write.
static KEYS: Mutex<()> = Mutex::new(());

/// The general pasteboard.
struct General(Retained<NSPasteboard>);

impl General {
    fn new() -> Self {
        General(NSPasteboard::generalPasteboard())
    }
}

impl Board for General {
    fn change_count(&self) -> isize {
        self.0.changeCount()
    }

    fn save(&self) -> Contents {
        let Some(items) = self.0.pasteboardItems() else { return Contents::default() };
        Contents(
            items
                .iter()
                .map(|item| {
                    // A type whose owner provides no data (it quit, or refused) is left out; the rest of the item stays.
                    item.types().iter().filter_map(|kind| item.dataForType(&kind).map(|data| (kind.to_string(), data.to_vec()))).collect()
                })
                .collect(),
        )
    }

    fn restore(&self, contents: &Contents) -> bool {
        self.0.clearContents();
        let items: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = contents
            .0
            .iter()
            .filter(|types| !types.is_empty())
            .map(|types| {
                let item = NSPasteboardItem::new();
                for (kind, data) in types {
                    item.setData_forType(&NSData::with_bytes(data), &NSString::from_str(kind));
                }
                ProtocolObject::from_retained(item)
            })
            .collect();
        // An empty pasteboard is restored by the clear alone.
        items.is_empty() || self.0.writeObjects(&NSArray::from_retained_slice(&items))
    }
}

fn keeper() -> MutexGuard<'static, Keeper> {
    KEEPER.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Runs `press` for a Copy or Cut from `holder`, after any other in the process ends. `press` calls `before_send` after its
/// menu scan, which saves the pasteboard, and again just before the key, which refuses the key when the pasteboard changed
/// in between: a copy the user made during the press's last checks would be taken for the app's. Once a key that may
/// have landed went out, the app's write is watched; a key refused after the save takes back the hold it added. A press
/// that never calls `before_send`, as a background edit done through accessibility, saves and watches nothing.
pub fn around_press<T>(holder: u32, deadline: Instant, press: impl FnOnce(&mut dyn FnMut() -> Outcome<()>) -> Outcome<T>) -> Outcome<T> {
    let _turn = turn(deadline)?;
    let mut hold: Option<Hold> = None;
    let pressed = press(&mut || {
        if let Some(saved) = &hold {
            // A read only: nothing slow may come between the press's last check on the app and its key.
            if General::new().change_count() != saved.count {
                return Err(Failure::refused(codes::ACTION_FAILED, "press: the clipboard changed while the key was checked, so nothing was sent"));
            }
        } else {
            hold = Some(keeper().before(&General::new(), holder));
        }
        Ok(())
    });
    match hold {
        Some(hold) if pressed.as_ref().err().is_none_or(|failure| failure.delivery != Delivery::NotDelivered) => after_key(hold.count, deadline),
        // A key refused after the save, as when its caller cut the press off and cancelled it, wrote nothing. A hold it
        // added would outlive the session's release, which may have run already, and keep every later one from restoring.
        Some(hold) if hold.added => keeper().unhold(holder),
        _ => {}
    }
    pressed
}

/// Waits for the Copy or Cut another session in the process is pressing to end its watch, in time for this press's
/// refusal to reach the caller before `deadline`.
fn turn(deadline: Instant) -> Outcome<MutexGuard<'static, ()>> {
    let until = deadline.checked_sub(ANSWER_MARGIN).unwrap_or(deadline);
    loop {
        match KEYS.try_lock() {
            Ok(turn) => return Ok(turn),
            Err(TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) => {}
        }
        if Instant::now() >= until {
            return Err(Failure::refused(codes::TIMEOUT, "press: another session's Copy or Cut was still going, so nothing was sent"));
        }
        sleep(POLL);
    }
}

/// Waits, up to `WRITE_WAIT`, for the app to write the pasteboard after the key, and records the write. A key that
/// copied nothing (no selection) writes nothing, and the pasteboard keeps the user's items. The wait ends in time for
/// the press's answer to reach the caller before `deadline`: one cut off there reads as a key that may not have landed.
fn after_key(before: isize, deadline: Instant) {
    let board = General::new();
    let until = (Instant::now() + WRITE_WAIT).min(deadline.checked_sub(ANSWER_MARGIN).unwrap_or(deadline));
    loop {
        let now = board.change_count();
        if now != before {
            keeper().wrote(before, now);
            return;
        }
        if Instant::now() >= until {
            return;
        }
        sleep(POLL);
    }
}

/// Ends `holder`'s hold on the general pasteboard: see `Keeper::release`.
/// Waits for a Copy or Cut in flight to end its watch first, so a write it is about to record is not dropped with the hold.
pub fn release(holder: u32) -> Outcome<Released> {
    let _turn = KEYS.lock().unwrap_or_else(PoisonError::into_inner);
    keeper().release(&General::new(), holder)
}

#[cfg(test)]
mod tests {
    use super::{Board, Contents, Keeper, Released};
    use std::cell::{Cell, RefCell};

    /// A pasteboard in memory: a change count and what it holds.
    #[derive(Default)]
    struct Fake {
        state: RefCell<(isize, Contents)>,
        refuse: Cell<bool>,
    }

    impl Fake {
        fn holding(text: &str) -> Self {
            let fake = Fake::default();
            fake.write(text);
            fake
        }

        fn write(&self, text: &str) {
            let mut state = self.state.borrow_mut();
            state.0 += 1;
            state.1 = Contents(vec![vec![("public.utf8-plain-text".into(), text.as_bytes().to_vec())]]);
        }

        fn text(&self) -> String {
            String::from_utf8(self.state.borrow().1.0[0][0].1.clone()).expect("text")
        }
    }

    impl Board for Fake {
        fn change_count(&self) -> isize {
            self.state.borrow().0
        }

        fn save(&self) -> Contents {
            self.state.borrow().1.clone()
        }

        /// Clears, then writes `contents` unless it refuses, as the general pasteboard does.
        fn restore(&self, contents: &Contents) -> bool {
            let mut state = self.state.borrow_mut();
            state.0 += 1;
            state.1 = if self.refuse.get() { Contents::default() } else { contents.clone() };
            !self.refuse.get()
        }
    }

    /// One session's Copy: the keeper saves, the app writes `text`, the keeper records the write.
    fn copy(keeper: &mut Keeper, board: &Fake, holder: u32, text: &str) {
        let before = keeper.before(board, holder).count;
        board.write(text);
        keeper.wrote(before, board.change_count());
    }

    #[test]
    fn puts_back_the_users_clipboard_when_the_session_ends() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        copy(&mut keeper, &board, 1, "session again");
        assert_eq!(board.text(), "session again");
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "mine");
        // Released once: a second release finds nothing to restore.
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Kept));
    }

    #[test]
    fn keeps_what_the_user_copied_after_the_session() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        board.write("newer of mine");
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Replaced));
        assert_eq!(board.text(), "newer of mine");
    }

    #[test]
    fn saves_again_what_the_user_copied_between_two_of_the_sessions_copies() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        board.write("newer of mine");
        copy(&mut keeper, &board, 1, "session again");
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "newer of mine");
    }

    #[test]
    fn writes_nothing_back_after_a_copy_that_copied_nothing() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        keeper.before(&board, 1);
        let count = board.change_count();
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Unchanged));
        assert_eq!(board.change_count(), count);
    }

    #[test]
    fn restores_once_the_last_session_that_copied_ends() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "first session");
        // The second session's copy finds the first one's on the pasteboard, which is no user's.
        copy(&mut keeper, &board, 2, "second session");
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Kept));
        assert_eq!(board.text(), "second session");
        assert_eq!(keeper.release(&board, 2).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "mine");
    }

    #[test]
    fn a_key_refused_after_the_save_leaves_no_holder() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        // Session 2's press saved, then was cut off before its key: it takes its hold back.
        assert!(keeper.before(&board, 2).added);
        keeper.unhold(2);
        assert_eq!(keeper.release(&board, 1).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "mine");
    }

    #[test]
    fn a_session_whose_only_copy_was_refused_keeps_no_later_session_from_restoring() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        assert!(keeper.before(&board, 1).added);
        keeper.unhold(1);
        // Nothing holds the saved items and no key wrote over them: they are not kept.
        assert!(keeper.0.is_none());
        copy(&mut keeper, &board, 2, "later session");
        assert_eq!(keeper.release(&board, 2).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "mine");
    }

    #[test]
    fn ignores_a_session_that_never_copied() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        assert_eq!(keeper.release(&board, 7).ok(), Some(Released::Kept));
        assert_eq!(board.text(), "session");
    }

    #[test]
    fn says_so_when_the_pasteboard_takes_nothing_back() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        board.refuse.set(true);
        let failure = keeper.release(&board, 1).expect_err("refused");
        // The message names no content.
        assert!(!failure.message.contains("mine"));
        // The next release tries again, the same session's at dispose or another's, and no ended session holds it.
        board.refuse.set(false);
        assert_eq!(keeper.release(&board, 2).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "mine");
    }

    #[test]
    fn a_session_copying_after_a_failed_restore_restores_when_it_ends() {
        let board = Fake::holding("mine");
        let mut keeper = Keeper::default();
        copy(&mut keeper, &board, 1, "session");
        board.refuse.set(true);
        assert!(keeper.release(&board, 1).is_err());
        board.refuse.set(false);
        copy(&mut keeper, &board, 2, "later session");
        assert_eq!(keeper.release(&board, 2).ok(), Some(Released::Restored));
        assert_eq!(board.text(), "mine");
    }
}
