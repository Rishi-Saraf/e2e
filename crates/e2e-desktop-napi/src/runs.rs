//! The input runs a caller can cancel: every call that sends input (`act`,
//! `press`, `pointer`, `drag`, `launch`, `reopen`, `focusWindow`, `closeWindow`) is given an
//! id, and checks before each input it sends whether that id was cancelled.

use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};

/// How far behind the newest run a leftover cancel mark is dropped.
const STALE_IDS: u32 = 4096;

/// The typing runs by the id their caller gave (from `next_input_id`), each marked once it is cancelled.
static TYPING: Mutex<Option<HashMap<u32, bool>>> = Mutex::new(None);

/// The last input id handed out: one counter for the process, which every Node worker thread that loads the addon shares,
/// as it shares the registry below.
static LAST_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// A fresh input id, never 0, wrapping past `u32::MAX`.
pub fn next_input_id() -> u32 {
    loop {
        let id = LAST_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed).wrapping_add(1);
        if id != 0 {
            return id;
        }
    }
}

/// Marks the input run `id` cancelled: it sends nothing more. A cancel that comes before the run starts holds too.
pub fn cancel_input(id: u32) {
    TYPING.lock().unwrap_or_else(PoisonError::into_inner).get_or_insert_with(HashMap::new).insert(id, true);
}

/// One input run (an action, or the text it types), registered while it lives so `cancel_input` can reach it.
pub struct TypingRun(Option<u32>);

impl TypingRun {
    pub fn start(id: Option<u32>) -> Self {
        if let Some(id) = id {
            let mut guard = TYPING.lock().unwrap_or_else(PoisonError::into_inner);
            let runs = guard.get_or_insert_with(HashMap::new);
            // A cancel that came after its run ended left a mark; ids only grow, so marks far behind this one go. A newer id
            // stays whatever order the runs start in: its cancel may have come before it started.
            runs.retain(|other, _| *other >= id || id - *other < STALE_IDS);
            runs.entry(id).or_insert(false);
        }
        TypingRun(id)
    }

    pub fn cancelled(&self) -> bool {
        cancelled(self.0)
    }

    /// The id the run's caller gave, which `cancelled` reads from another thread while the run lives.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn id(&self) -> Option<u32> {
        self.0
    }
}

/// Whether the live run with this id was cancelled; false for no id, or once its run ended.
pub fn cancelled(id: Option<u32>) -> bool {
    id.is_some_and(|id| TYPING.lock().unwrap_or_else(PoisonError::into_inner).as_ref().and_then(|runs| runs.get(&id).copied()).unwrap_or(false))
}

impl Drop for TypingRun {
    fn drop(&mut self) {
        if let Some(id) = self.0
            && let Some(runs) = TYPING.lock().unwrap_or_else(PoisonError::into_inner).as_mut()
        {
            runs.remove(&id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{TypingRun, cancel_input};

    #[test]
    fn hands_out_input_ids_no_two_threads_share() {
        let threads: Vec<_> = (0..4).map(|_| std::thread::spawn(|| (0..1000).map(|_| super::next_input_id()).collect::<Vec<_>>())).collect();
        let mut ids: Vec<u32> = threads.into_iter().flat_map(|thread| thread.join().expect("the thread ran")).collect();
        let count = ids.len();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), count);
        assert!(!ids.contains(&0));
    }

    #[test]
    fn keeps_a_cancel_that_came_before_its_run_while_an_older_run_starts() {
        cancel_input(1_000_021);
        let older = TypingRun::start(Some(1_000_020));
        let cancelled = TypingRun::start(Some(1_000_021));
        assert!(!older.cancelled());
        assert!(cancelled.cancelled());
    }
}
