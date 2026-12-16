//! Web content in Chromium apps: Electron apps and Chromium browsers. Chromium
//! builds the accessibility tree of its pages only once an assistive client
//! asks for it, so until then such a window reads as its frame and the app's
//! own native controls, with no page in it. The client asks on the
//! application element: Electron takes `AXManualAccessibility`, a Chromium
//! browser `AXEnhancedUserInterface`.
//!
//! Every native app answers that `AXEnhancedUserInterface` can be set, and the
//! write changes how some of them animate and place their windows, so neither
//! attribute is touched in an app whose process starts no Chromium renderer
//! (`--type=renderer`) and whose bundle ships none of Chromium's renderer helper.
//! An app that ships it is switched on before its first renderer runs: an
//! Electron app can show a native dialog before it opens a window with a page,
//! and a window with no page in it yet reads in part (`page_host`). Chromium switches to its complete tree about two
//! seconds after the write, and the write's own answer says little: a browser
//! answers `kAXErrorNotImplemented` to a write it applied, and Electron reads
//! its attribute back as false after one. A browser's write is judged by
//! reading the attribute back, Electron's by its answer, and the read that
//! follows waits the two seconds out.
//!
//! The switch stays on while the app runs. A copy the engine launched quits at the end of the test, but a copy the
//! user runs, which a session attached to (`hold`), keeps running after the session: `let_go` writes the switch back
//! off there, when the engine turned it on, once the last session of this process that holds the copy lets it go.

use crate::ax::{self, AXError, Element};
use crate::{launch, process};
use objc2_app_kit::NSRunningApplication;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Electron's switch.
const MANUAL: &str = "AXManualAccessibility";
/// A Chromium browser's switch, which every native app also lists.
const ENHANCED: &str = "AXEnhancedUserInterface";

/// How long after the write Chromium has built its pages' trees: its two-second debounce, and a margin.
const SETTLE: Duration = Duration::from_millis(2_500);

/// How long after that a page with nothing in it reads as one Chromium is still building, not as an empty page.
const BUILDING: Duration = Duration::from_secs(3);

/// How long a process found to start no renderer, of a bundle with no renderer helper, is taken for a native app before
/// it is checked again: an app can embed Chromium in a layout that bundle check does not know.
const RECHECK: Duration = Duration::from_secs(1);

/// How long `let_go` waits before it writes a switch off again, after a write the app did not apply.
const RETRY: Duration = Duration::from_millis(100);

/// The argument Chromium starts each page's renderer process with.
const RENDERER: &str = "--type=renderer";

/// What a read of a process's windows can rely on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Readiness {
    /// A native app, or a Chromium app whose pages are readable.
    Ready,
    /// A Chromium app whose pages were switched on less than `SETTLE` ago: they read in part until `until`.
    Settling { until: Instant },
    /// A Chromium app whose pages could not be switched on, or that did not answer in time: they are missing from a
    /// read of its windows, which is no complete read.
    Unreadable,
}

/// What `prepare` found.
#[derive(Debug, PartialEq, Eq)]
pub struct Prepared {
    pub readiness: Readiness,
    /// Until when a page with no content is one Chromium is still building.
    pub building_until: Option<Instant>,
    /// The class of the view a window of this Chromium app holds its page in (`AXDOMClassList`): such a window with no
    /// page in it waits for a renderer, however long that takes. `None` for a native app.
    pub page_host: Option<&'static str>,
    /// Whether the app's Chromium gives an empty element the `AXEmptyGroup` subrole (`launch::marks_empty_groups`): only
    /// then is a childless group with no subrole a frame whose page is not connected yet, and not any empty element.
    pub empty_groups: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// Starts no Chromium renderer, as of this instant.
    Native(Instant),
    /// An Electron app: it lists `AXManualAccessibility` as settable.
    Electron,
    /// A Chromium browser: it starts renderers, and takes `AXEnhancedUserInterface`.
    Browser,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct State {
    kind: Kind,
    /// From when the app's pages are readable: the write and `SETTLE`, or the moment they were found on.
    readable_from: Option<Instant>,
    /// Whether the app's bundle ships Chromium's renderer helper, once its bundle was found: it cannot change while the
    /// process runs, and a native app is classified again every `RECHECK`.
    chromium_bundle: Option<bool>,
    /// Whether the engine wrote the app's switch on, and not another assistive client: `let_go` writes it back off.
    switched: bool,
    /// Whether the app's Chromium tells an empty element from a frame whose page is not connected yet
    /// (`Prepared::empty_groups`), once its bundle was looked at.
    empty_groups: Option<bool>,
}

/// What `advance` asks of an app.
trait App {
    fn starts_renderers(&self) -> bool;
    /// Whether the app's bundle ships Chromium's renderer helper; `None` while the app's bundle cannot be found.
    fn chromium_bundle(&self) -> Option<bool>;
    /// Whether the app's Chromium marks an empty element `AXEmptyGroup`; false while its bundle cannot be found.
    fn marks_empty_groups(&self) -> bool;
    fn settable(&self, attribute: &str) -> Result<bool, AXError>;
    fn read(&self, attribute: &str) -> Result<Option<bool>, AXError>;
    fn write(&self, attribute: &str, on: bool) -> Result<(), AXError>;
}

struct Live {
    pid: i32,
    element: Element,
}

impl Live {
    /// The path of the app's bundle, once LaunchServices lists the app.
    fn bundle(&self) -> Option<String> {
        NSRunningApplication::runningApplicationWithProcessIdentifier(self.pid)
            .and_then(|app| app.bundleURL())
            .and_then(|url| url.path())
            .map(|path| path.to_string())
    }
}

impl App for Live {
    fn starts_renderers(&self) -> bool {
        process::has_child_with_argument(self.pid, RENDERER)
    }

    fn chromium_bundle(&self) -> Option<bool> {
        self.bundle().map(|path| launch::chromium_app(Path::new(&path)))
    }

    fn marks_empty_groups(&self) -> bool {
        self.bundle().is_some_and(|path| launch::marks_empty_groups(Path::new(&path)))
    }

    fn settable(&self, attribute: &str) -> Result<bool, AXError> {
        self.element.settable(attribute)
    }

    fn read(&self, attribute: &str) -> Result<Option<bool>, AXError> {
        match self.element.attribute(attribute) {
            Ok(value) => Ok(value.boolean()),
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT | ax::AX_API_DISABLED)) => Err(error),
            Err(_) => Ok(None),
        }
    }

    fn write(&self, attribute: &str, on: bool) -> Result<(), AXError> {
        self.element.set_bool(attribute, on)
    }
}

/// What is known of each process.
type Known = Arc<Process>;

#[derive(Default)]
struct Process {
    /// What a read found, behind a lock of its own: a read holds it across the app's answers.
    state: Mutex<Option<State>>,
    /// How many sessions of this process attached to the app (`hold`) and have not let it go yet.
    holders: AtomicUsize,
    /// Set once the last of them let go, and cleared when a session attaches again: until then no read switches anything
    /// on, not even one a caller gave up on that only now reaches the app.
    let_go: AtomicBool,
}

fn states() -> &'static Mutex<HashMap<(i32, u64), Known>> {
    static STATES: OnceLock<Mutex<HashMap<(i32, u64), Known>>> = OnceLock::new();
    STATES.get_or_init(Mutex::default)
}

/// What is known of a process that runs now, made when first asked for.
fn known(pid: i32) -> Option<Known> {
    // Keyed by start time too: the OS gives a later process the same id.
    let started = process::started(pid)?;
    Some(Arc::clone(states().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry((pid, started)).or_default()))
}

/// Switches on the pages of a Chromium app before a read of its windows, and says what the read can rely on. A native
/// app is left as it is. Nothing is written once `deadline` passed: the caller has given up on the read.
pub fn prepare(pid: i32, deadline: Instant) -> Prepared {
    let Some(known) = known(pid) else { return ready() };
    // Held across the app's answers, which can take seconds each, so two reads of one app (one a caller gave up on) take
    // turns: the second must not find the switch the first just wrote on and read before it settles. A read of another
    // app waits on none of them.
    let mut state = known.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    // A read a caller gave up on, still running when the session let the app go: the app is the user's again.
    if known.let_go.load(Ordering::SeqCst) {
        return ready();
    }
    if Instant::now() >= deadline {
        return unreadable(*state, state.map(|state| state.kind)).1;
    }
    let (next, prepared) = advance(*state, &Live { pid, element: Element::application(pid) }, &Instant::now);
    *state = next;
    prepared
}

/// Holds a copy the user runs, which a session attached to: reads switch its pages on again, though an earlier session
/// let it go, and it stays switched on until every session of this process that holds it let it go.
pub fn hold(pid: i32) {
    let Some(known) = known(pid) else { return };
    known.holders.fetch_add(1, Ordering::SeqCst);
    known.let_go.store(false, Ordering::SeqCst);
}

/// Drops what is known of a process that quit.
pub fn forget_process(pid: i32) {
    states().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|(known, _), _| *known != pid);
}

/// Lets go of a process that keeps running: a copy the user runs, which a session attached to (`hold`). Once no other
/// session of this process holds it, the switch the engine wrote on is written back off, so the app stops building its
/// pages' trees and its windows move as before; a switch another assistive client turned on is left on. Until a session
/// attaches again, no read switches it on: one a caller gave up on may still reach the app after this returns. False
/// when the switch was still on at `deadline`: the app did not apply the write in time.
pub fn let_go(pid: i32, deadline: Instant) -> bool {
    let started = process::started(pid);
    let known = {
        let mut states = states().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        // An earlier process with this id quit: what is known of it is stale.
        states.retain(|(known, start), _| *known != pid || Some(*start) == started);
        started.and_then(|started| states.get(&(pid, started)).cloned())
    };
    let Some(known) = known else { return true };
    let holders = known.holders.try_update(Ordering::SeqCst, Ordering::SeqCst, |holders| Some(holders.saturating_sub(1))).unwrap_or(0);
    if holders > 1 {
        return true;
    }
    known.let_go.store(true, Ordering::SeqCst);
    // Taken after a read of the app still in progress, which could write the switch on again; one that waits on it
    // finds `let_go` and writes nothing.
    let mut state = known.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let off = switch_off(*state, &Live { pid, element: Element::application(pid) }, deadline, &Instant::now);
    // A session that attaches again starts over: the app is read as it is then.
    *state = None;
    off
}

/// Writes the switch of an app back off when the engine wrote it on, again every `RETRY` until it is off or `deadline`
/// passes: an app busy for longer than a request may take answers none. Electron's write is judged by its answer, a
/// browser's by reading the switch back as false, as when it was switched on: a read that failed proves nothing. True
/// when the switch is off, or was not the engine's.
fn switch_off(state: Option<State>, app: &impl App, deadline: Instant, clock: &dyn Fn() -> Instant) -> bool {
    let Some(State { kind, switched: true, .. }) = state else { return true };
    loop {
        let off = match kind {
            Kind::Electron => app.write(MANUAL, false).is_ok(),
            Kind::Browser => {
                let _ = app.write(ENHANCED, false);
                matches!(app.read(ENHANCED), Ok(Some(false)))
            }
            Kind::Native(_) => return true,
        };
        if off || clock() >= deadline {
            return off;
        }
        std::thread::sleep(RETRY);
    }
}

fn ready() -> Prepared {
    Prepared { readiness: Readiness::Ready, building_until: None, page_host: None, empty_groups: false }
}

/// A read of an app whose pages could not be switched on, or that did not answer in time. `kind` is what the app is
/// known to be, when that is told: a Chromium app's pages that do read are still pages, whose controls take a page's
/// input (a number input's text, not a number).
fn unreadable(previous: Option<State>, kind: Option<Kind>) -> (Option<State>, Prepared) {
    let empty_groups = previous.and_then(|state| state.empty_groups).unwrap_or(false);
    (previous, Prepared { readiness: Readiness::Unreadable, building_until: None, page_host: kind.and_then(page_host), empty_groups })
}

/// The class of the view a window of a Chromium app holds its pages in. A browser window holds a tab's page in its
/// contents container, one per tab of a split view, and its other windows (a bubble, the task manager) hold none. Every
/// window of an Electron app is a web page's (its native dialogs are AppKit's, with no class list): its root view holds
/// them all. A `WebContentsView`'s own view cannot be told from an empty one, which an app can keep beside its page
/// (VS Code does), so it is not one.
fn page_host(kind: Kind) -> Option<&'static str> {
    match kind {
        Kind::Electron => Some("RootView"),
        Kind::Browser => Some("ContentsContainerView"),
        Kind::Native(_) => None,
    }
}

/// What a read can rely on in an app whose pages are readable from `from`. `switched` is whether the engine wrote the
/// switch on.
fn readable(kind: Kind, from: Instant, now: Instant, switched: bool) -> (Option<State>, Prepared) {
    let readiness = if now < from { Readiness::Settling { until: from } } else { Readiness::Ready };
    (
        Some(State { kind, readable_from: Some(from), chromium_bundle: None, switched, empty_groups: None }),
        Prepared { readiness, building_until: Some(from + BUILDING), page_host: page_host(kind), empty_groups: false },
    )
}

/// Which kind of app this is; `None` when that cannot be told yet: it did not answer in time. `chromium_bundle` is what
/// is known of the app's bundle, filled in once the bundle is found: an app LaunchServices doesn't list yet, as just
/// after its launch, is looked at again on the next check.
fn classify(app: &impl App, chromium_bundle: &mut Option<bool>, now: Instant) -> Option<Kind> {
    // A process check, which sends the app nothing: an app that starts no renderer and ships none is never asked about
    // either switch.
    if !app.starts_renderers() {
        if chromium_bundle.is_none() {
            *chromium_bundle = app.chromium_bundle();
        }
        if *chromium_bundle != Some(true) {
            return Some(Kind::Native(now));
        }
    }
    for (attribute, kind) in [(MANUAL, Kind::Electron), (ENHANCED, Kind::Browser)] {
        match app.settable(attribute) {
            Ok(true) => return Some(kind),
            Err(ax::AX_CANNOT_COMPLETE | ax::AX_API_DISABLED) => return None,
            _ => {}
        }
    }
    Some(Kind::Native(now))
}

/// One step: from what was known of an app and what it answers now, what is known next and what a read can rely on.
/// `clock` is read again after a write: the app's answers before it can take seconds, which do not count toward
/// `SETTLE`.
fn advance(previous: Option<State>, app: &impl App, clock: &dyn Fn() -> Instant) -> (Option<State>, Prepared) {
    let now = clock();
    let mut chromium_bundle = previous.and_then(|state| state.chromium_bundle);
    let kind = match previous.map(|state| state.kind) {
        Some(Kind::Native(at)) if now < at + RECHECK => return (previous, ready()),
        Some(kind @ (Kind::Electron | Kind::Browser)) => kind,
        _ => match classify(app, &mut chromium_bundle, now) {
            Some(kind) => kind,
            None => return unreadable(previous, None),
        },
    };
    let same = previous.filter(|state| state.kind == kind);
    let from = same.and_then(|state| state.readable_from);
    let switched = same.is_some_and(|state| state.switched);
    let (state, prepared) = match kind {
        Kind::Native(_) => return (Some(State { kind, readable_from: None, chromium_bundle, switched: false, empty_groups: None }), ready()),
        // Electron reads its switch back as false after a write it applied: once written, it is not read again.
        Kind::Electron => match from {
            Some(from) => readable(kind, from, now, switched),
            None => match app.read(MANUAL) {
                // On already: VoiceOver asked for the complete tree. Electron reads as false a switch another client
                // turned on, which cannot be told from one that is off.
                Ok(Some(true)) => readable(kind, now, now, switched),
                Err(_) => unreadable(previous, Some(kind)),
                Ok(_) => match app.write(MANUAL, true) {
                    Ok(()) => readable(kind, clock() + SETTLE, now, true),
                    // A write that answered an error may still have applied: letting the app go writes it off, and the
                    // next read writes it again.
                    Err(_) => unreadable(
                        Some(State {
                            kind,
                            readable_from: None,
                            chromium_bundle: None,
                            switched: true,
                            empty_groups: same.and_then(|state| state.empty_groups),
                        }),
                        Some(kind),
                    ),
                },
            },
        },
        // A browser's switch is read every time: a window manager can turn it off while it moves a window.
        Kind::Browser => match app.read(ENHANCED) {
            Ok(Some(true)) => readable(kind, from.unwrap_or(now), now, switched),
            Err(_) => unreadable(previous, Some(kind)),
            Ok(_) => {
                // The write's answer is no evidence: a browser answers kAXErrorNotImplemented to a write it applied.
                let _ = app.write(ENHANCED, true);
                let from = clock() + SETTLE;
                match app.read(ENHANCED) {
                    Ok(Some(true)) => readable(kind, from, now, true),
                    // The write may have applied though the read back failed: a later read that finds the switch on still
                    // waits out `SETTLE` from this write, and letting the app go writes it off.
                    _ => unreadable(
                        Some(State {
                            kind,
                            readable_from: Some(from),
                            chromium_bundle: None,
                            switched: true,
                            empty_groups: same.and_then(|state| state.empty_groups),
                        }),
                        Some(kind),
                    ),
                }
            }
        },
    };
    // A Chromium app's bundle cannot change while it runs: it is looked at once.
    let empty_groups = same.and_then(|state| state.empty_groups).unwrap_or_else(|| app.marks_empty_groups());
    (state.map(|state| State { empty_groups: Some(empty_groups), ..state }), Prepared { empty_groups, ..prepared })
}

#[cfg(test)]
mod tests {
    use super::{App, BUILDING, ENHANCED, Kind, MANUAL, Prepared, RECHECK, Readiness, SETTLE, State, advance, hold, known, let_go, prepare, switch_off};
    use crate::ax::{self, AXError};
    use std::cell::{Cell, RefCell};
    use std::sync::atomic::Ordering;
    use std::time::{Duration, Instant};

    /// An app that answers from fixed values, and records what was written to it.
    struct Fake {
        renderers: bool,
        chromium: Option<bool>,
        bundle_asked: Cell<usize>,
        empty_groups: bool,
        empty_groups_asked: Cell<usize>,
        settable: Vec<&'static str>,
        /// What each read of the switch answers, in turn; the last answer repeats.
        reads: RefCell<Vec<Result<Option<bool>, AXError>>>,
        write: Result<(), AXError>,
        writes: RefCell<Vec<String>>,
        asked: Cell<usize>,
    }

    impl Fake {
        fn new(renderers: bool, settable: &[&'static str], reads: &[Result<Option<bool>, AXError>]) -> Self {
            Self {
                renderers,
                chromium: Some(false),
                bundle_asked: Cell::new(0),
                empty_groups: false,
                empty_groups_asked: Cell::new(0),
                settable: settable.to_vec(),
                reads: RefCell::new(reads.to_vec()),
                write: Ok(()),
                writes: RefCell::default(),
                asked: Cell::new(0),
            }
        }
    }

    impl App for Fake {
        fn starts_renderers(&self) -> bool {
            self.renderers
        }

        fn chromium_bundle(&self) -> Option<bool> {
            self.bundle_asked.set(self.bundle_asked.get() + 1);
            self.chromium
        }

        fn marks_empty_groups(&self) -> bool {
            self.empty_groups_asked.set(self.empty_groups_asked.get() + 1);
            self.empty_groups
        }

        fn settable(&self, attribute: &str) -> Result<bool, AXError> {
            self.asked.set(self.asked.get() + 1);
            Ok(self.settable.contains(&attribute))
        }

        fn read(&self, _: &str) -> Result<Option<bool>, AXError> {
            self.asked.set(self.asked.get() + 1);
            let mut reads = self.reads.borrow_mut();
            if reads.len() > 1 { reads.remove(0) } else { reads[0] }
        }

        fn write(&self, attribute: &str, on: bool) -> Result<(), AXError> {
            self.asked.set(self.asked.get() + 1);
            self.writes.borrow_mut().push(if on { attribute.to_owned() } else { format!("{attribute} off") });
            self.write
        }
    }

    #[test]
    fn never_asks_an_app_that_starts_no_renderer_about_either_switch() {
        let now = Instant::now();
        // A native app lists AXEnhancedUserInterface as settable too.
        let app = Fake::new(false, &[ENHANCED], &[Ok(Some(false))]);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Ready);
        assert_eq!(app.asked.get(), 0);
        assert!(matches!(state, Some(State { kind: Kind::Native(_), .. })));
        // Checked again only after RECHECK.
        let (_, again) = advance(state, &app, &|| now + RECHECK / 2);
        assert_eq!(again.readiness, Readiness::Ready);
        // Its bundle is looked at once: a recheck looks for renderers only.
        let (rechecked, _) = advance(state, &app, &|| now + RECHECK);
        let _ = advance(rechecked, &app, &|| now + RECHECK * 2);
        assert_eq!(app.bundle_asked.get(), 1);
        // A bundle not found yet is looked for again on the next check.
        let mut launching = Fake::new(false, &[MANUAL], &[Ok(Some(false))]);
        launching.chromium = None;
        let (unfound, _) = advance(None, &launching, &|| now);
        launching.chromium = Some(true);
        let (found, switched) = advance(unfound, &launching, &|| now + RECHECK);
        assert_eq!(found.map(|state| state.kind), Some(Kind::Electron));
        assert!(matches!(switched.readiness, Readiness::Settling { .. }));
        let late = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true))]);
        let (state, prepared) = advance(state, &late, &|| now + RECHECK);
        assert_eq!(state.map(|state| state.kind), Some(Kind::Browser));
        assert!(matches!(prepared.readiness, Readiness::Settling { .. }));
    }

    #[test]
    fn switches_electron_on_once_and_waits_out_the_debounce() {
        let now = Instant::now();
        // Electron reads its switch back as false after a write it applied.
        let app = Fake::new(true, &[MANUAL, ENHANCED], &[Ok(Some(false))]);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(
            prepared,
            Prepared {
                readiness: Readiness::Settling { until: now + SETTLE },
                building_until: Some(now + SETTLE + BUILDING),
                page_host: Some("RootView"),
                empty_groups: false
            }
        );
        assert_eq!(app.writes.borrow().as_slice(), [MANUAL]);
        let (state, prepared) = advance(state, &app, &|| now + SETTLE);
        assert_eq!(prepared.readiness, Readiness::Ready);
        assert_eq!(app.writes.borrow().len(), 1);
        let (_, prepared) = advance(state, &app, &|| now + SETTLE + BUILDING);
        assert_eq!(prepared.building_until, Some(now + SETTLE + BUILDING));
    }

    #[test]
    fn takes_a_switch_found_on_as_readable_at_once() {
        let now = Instant::now();
        for (settable, kind, host) in [(&[MANUAL][..], Kind::Electron, "RootView"), (&[ENHANCED][..], Kind::Browser, "ContentsContainerView")] {
            let app = Fake::new(true, settable, &[Ok(Some(true))]);
            let (state, prepared) = advance(None, &app, &|| now);
            assert_eq!(prepared, Prepared { readiness: Readiness::Ready, building_until: Some(now + BUILDING), page_host: Some(host), empty_groups: false });
            assert_eq!(state.map(|state| state.kind), Some(kind));
            assert!(app.writes.borrow().is_empty());
        }
    }

    #[test]
    fn judges_a_browsers_write_by_reading_it_back() {
        let now = Instant::now();
        // The write answers kAXErrorNotImplemented, and applied.
        let mut app = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true))]);
        app.write = Err(ax::AX_NOT_IMPLEMENTED);
        let (_, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + SETTLE });
        // A write the browser did not apply reads back false: its pages stay unreadable, and the next read tries again.
        let refused = Fake::new(true, &[ENHANCED], &[Ok(Some(false))]);
        let (state, prepared) = advance(None, &refused, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        let (_, _) = advance(state, &refused, &|| now + Duration::from_millis(10));
        assert_eq!(refused.writes.borrow().len(), 2);
        // A write that applied, though its read back stalled: the next read finds the switch on and still waits.
        let stalled = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Err(ax::AX_CANNOT_COMPLETE), Ok(Some(true))]);
        let (state, prepared) = advance(None, &stalled, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        // Its pages that do read are still a browser's.
        assert_eq!(prepared.page_host, Some("ContentsContainerView"));
        let (_, prepared) = advance(state, &stalled, &|| now + Duration::from_millis(10));
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + SETTLE });
        // So are those of a browser whose switch read stalls once it was found on.
        let found = Fake::new(true, &[ENHANCED], &[Ok(Some(true)), Err(ax::AX_CANNOT_COMPLETE)]);
        let (state, _) = advance(None, &found, &|| now);
        let (_, prepared) = advance(state, &found, &|| now + SETTLE);
        assert_eq!(
            prepared,
            Prepared { readiness: Readiness::Unreadable, building_until: None, page_host: Some("ContentsContainerView"), empty_groups: false }
        );
    }

    #[test]
    fn switches_a_browser_on_again_after_something_turned_it_off() {
        let now = Instant::now();
        let app = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true)), Ok(Some(true)), Ok(Some(false)), Ok(Some(true))]);
        let (state, _) = advance(None, &app, &|| now);
        let (state, prepared) = advance(state, &app, &|| now + SETTLE);
        assert_eq!(prepared.readiness, Readiness::Ready);
        let later = now + SETTLE + BUILDING;
        let (_, prepared) = advance(state, &app, &|| later);
        assert_eq!(prepared.readiness, Readiness::Settling { until: later + SETTLE });
        assert_eq!(app.writes.borrow().len(), 2);
    }

    #[test]
    fn reads_an_app_that_does_not_answer_as_unreadable_and_asks_again() {
        let now = Instant::now();
        let stalled = Fake::new(true, &[MANUAL], &[Err(ax::AX_CANNOT_COMPLETE)]);
        let (state, prepared) = advance(None, &stalled, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        assert_eq!(prepared.page_host, Some("RootView"));
        assert_eq!(state, None);
        let mut refused = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        refused.write = Err(ax::AX_FAILURE);
        let (state, prepared) = advance(None, &refused, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        // Not taken for readable: the next read writes the switch again.
        assert_eq!(state.and_then(|state| state.readable_from), None);
        let _ = advance(state, &refused, &|| now + Duration::from_millis(10));
        assert_eq!(refused.writes.borrow().len(), 2);
    }

    #[test]
    fn switches_on_a_chromium_app_whose_first_renderer_does_not_run_yet() {
        let now = Instant::now();
        // An Electron app can show a native dialog before its first window: its windows with no page read in part, and
        // the dialog reads whole once the tree settles.
        let mut app = Fake::new(false, &[MANUAL, ENHANCED], &[Ok(Some(false))]);
        app.chromium = Some(true);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + SETTLE });
        assert_eq!(prepared.page_host, Some("RootView"));
        assert_eq!(state.map(|state| state.kind), Some(Kind::Electron));
        assert_eq!(app.writes.borrow().as_slice(), [MANUAL]);
    }

    #[test]
    fn counts_the_settling_time_from_after_the_write() {
        let now = Instant::now();
        // Each answer of a busy app takes a second.
        let ticks = Cell::new(0);
        let clock = || {
            ticks.set(ticks.get() + 1);
            now + Duration::from_secs(ticks.get() - 1)
        };
        let app = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        let (_, prepared) = advance(None, &app, &clock);
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + Duration::from_secs(1) + SETTLE });
    }

    #[test]
    fn switches_off_on_letting_go_only_what_the_engine_switched_on() {
        let now = Instant::now();
        let past = || now;
        // Electron, switched on by the engine, and read again after the debounce.
        let electron = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        let (state, _) = advance(None, &electron, &|| now);
        let (state, _) = advance(state, &electron, &|| now + SETTLE);
        assert!(switch_off(state, &electron, now, &past));
        assert_eq!(electron.writes.borrow().as_slice(), [MANUAL.to_owned(), format!("{MANUAL} off")]);
        // A browser, switched on by the engine, whose write answers kAXErrorNotImplemented: judged by the read back.
        let mut browser = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true)), Ok(Some(true)), Ok(Some(false))]);
        browser.write = Err(ax::AX_NOT_IMPLEMENTED);
        let (state, _) = advance(None, &browser, &|| now);
        let (state, _) = advance(state, &browser, &|| now + SETTLE);
        assert!(switch_off(state, &browser, now, &past));
        assert_eq!(browser.writes.borrow().as_slice(), [ENHANCED.to_owned(), format!("{ENHANCED} off")]);
        // A switch another assistive client turned on is left on.
        for settable in [MANUAL, ENHANCED] {
            let theirs = Fake::new(true, &[settable], &[Ok(Some(true))]);
            let (state, _) = advance(None, &theirs, &|| now);
            assert!(switch_off(state, &theirs, now, &past));
            assert!(theirs.writes.borrow().is_empty());
        }
        // A native app is never written to.
        let native = Fake::new(false, &[ENHANCED], &[Ok(Some(false))]);
        let (state, _) = advance(None, &native, &|| now);
        assert!(switch_off(state, &native, now, &past));
        assert_eq!(native.asked.get(), 0);
    }

    #[test]
    fn writes_a_switch_off_again_until_the_app_applies_it_or_time_runs_out() {
        let now = Instant::now();
        let switched = |kind| Some(State { kind, readable_from: Some(now), chromium_bundle: None, switched: true, empty_groups: None });
        // A busy browser: the first write is not applied, the second is.
        let browser = Fake::new(true, &[ENHANCED], &[Ok(Some(true)), Ok(Some(false))]);
        assert!(switch_off(switched(Kind::Browser), &browser, now + SETTLE, &Instant::now));
        assert_eq!(browser.writes.borrow().len(), 2);
        // An Electron app that answers no write: false once the deadline passed.
        let mut electron = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        electron.write = Err(ax::AX_CANNOT_COMPLETE);
        let ticks = Cell::new(0);
        let clock = || {
            ticks.set(ticks.get() + 1);
            now + Duration::from_millis(60 * ticks.get())
        };
        assert!(!switch_off(switched(Kind::Electron), &electron, now + Duration::from_millis(100), &clock));
        assert_eq!(electron.writes.borrow().len(), 2);
    }

    #[test]
    fn takes_only_a_switch_read_back_as_false_for_a_browser_let_go() {
        let now = Instant::now();
        let switched = Some(State { kind: Kind::Browser, readable_from: Some(now), chromium_bundle: None, switched: true, empty_groups: None });
        // The write fails and the read back answers no value: the switch may still be on, so the let-go says so.
        let mut browser = Fake::new(true, &[ENHANCED], &[Ok(None)]);
        browser.write = Err(ax::AX_FAILURE);
        let ticks = Cell::new(0);
        let clock = || {
            ticks.set(ticks.get() + 1);
            now + Duration::from_millis(60 * ticks.get())
        };
        assert!(!switch_off(switched, &browser, now + Duration::from_millis(100), &clock));
        assert_eq!(browser.writes.borrow().len(), 2);
    }

    #[test]
    fn lets_go_of_an_electron_switch_whose_write_answered_an_error() {
        let now = Instant::now();
        let mut app = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        app.write = Err(ax::AX_FAILURE);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        // The write may have applied: letting the app go writes it off.
        assert!(state.is_some_and(|state| state.switched));
        app.write = Ok(());
        assert!(switch_off(state, &app, now, &|| now));
        assert_eq!(app.writes.borrow().last().map(String::as_str), Some("AXManualAccessibility off"));
    }

    #[test]
    fn looks_at_a_chromium_apps_bundle_once_for_how_it_marks_empty_elements() {
        let now = Instant::now();
        let mut app = Fake::new(true, &[ENHANCED], &[Ok(Some(true))]);
        app.empty_groups = true;
        let (state, prepared) = advance(None, &app, &|| now);
        assert!(prepared.empty_groups);
        let (_, prepared) = advance(state, &app, &|| now + SETTLE);
        assert!(prepared.empty_groups);
        assert_eq!(app.empty_groups_asked.get(), 1);
        // A native app's bundle is never asked.
        let native = Fake::new(false, &[ENHANCED], &[Ok(Some(false))]);
        let (_, prepared) = advance(None, &native, &|| now);
        assert!(!prepared.empty_groups);
        assert_eq!(native.empty_groups_asked.get(), 0);
    }

    #[test]
    fn switches_nothing_on_once_let_go_until_a_session_holds_the_app_again() {
        // This test process: a native app, so nothing is written to it.
        let pid = i32::try_from(std::process::id()).unwrap();
        let later = Instant::now() + Duration::from_secs(60);
        let process = known(pid).unwrap();
        hold(pid);
        hold(pid);
        // Another session still holds it.
        assert!(let_go(pid, later));
        assert!(!process.let_go.load(Ordering::SeqCst));
        assert!(let_go(pid, later));
        assert!(process.let_go.load(Ordering::SeqCst));
        // A read that reaches the app only now, as one a caller gave up on, reads nothing of it and writes nothing.
        assert_eq!(prepare(pid, later).page_host, None);
        assert_eq!(*process.state.lock().unwrap(), None);
        hold(pid);
        let _ = prepare(pid, later);
        assert!(process.state.lock().unwrap().is_some());
        // A read whose deadline passed writes nothing either.
        *process.state.lock().unwrap() = None;
        let _ = prepare(pid, Instant::now());
        assert_eq!(*process.state.lock().unwrap(), None);
        assert!(let_go(pid, later));
    }
}
