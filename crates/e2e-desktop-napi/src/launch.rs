//! Launching an app: always a new instance, through LaunchServices
//! (`open -n`). The app gets launchd's environment plus the variables the
//! caller names, and never this process's environment, so the run's secrets
//! stay behind.

use crate::failure::{Failure, Outcome, codes};
use objc2::rc::Retained;
use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
use objc2_foundation::{NSDictionary, NSString, NSURL};
use serde::Serialize;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

/// The variable that carries a launch's token into the process it starts.
pub const TOKEN_VARIABLE: &str = "E2E_DESKTOP_LAUNCH";

/// The environment entry of a launch's token.
pub fn token_marker(token: &str) -> String {
    format!("{TOKEN_VARIABLE}={token}")
}

/// The argument that carries a launch's token into an app whose environment macOS hides: `-E2EDesktopLaunch=<token>`,
/// one entry, so no app reads the token as a file or a URL to open.
pub fn token_argument(token: &str) -> String {
    format!("-E2EDesktopLaunch={token}")
}

/// What `launch` was asked to start.
pub struct LaunchRequest {
    /// A `.app` bundle path, launched as it is.
    pub path: Option<String>,
    /// A bundle id or an app name, looked up among the installed apps.
    pub bundle_id: Option<String>,
    pub arguments: Vec<String>,
    /// Local file paths to open as LaunchServices documents on launch.
    pub open_files: Vec<String>,
    /// The whole environment `open` runs with, which the app inherits.
    pub environment: Vec<(String, String)>,
    /// Marks the process the launch starts.
    pub token: String,
    pub activate: bool,
    /// The whole launch's budget: `open`, then the search for the process it started.
    pub timeout: Duration,
    /// How long the search for the process may take once `open` has exited, within `timeout`: a slow `open` (a cold
    /// start, Gatekeeper checking a new build) does not eat into it.
    pub claim: Duration,
    /// When the caller asked, which `timeout` counts from: the lookup and the signature check before `open` take time.
    pub asked: Instant,
    /// Names the launch, so `cancel_input` can stop it before `open` runs.
    pub input_id: Option<u32>,
}

/// The process a launch started.
#[derive(Serialize)]
pub struct Launched {
    pub pid: i32,
    pub app: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    /// When the process started, in microseconds since the epoch, read as it was claimed: it tells the process from a
    /// later one the OS gives the same id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started: Option<f64>,
    /// The copies of the app that ran before the launch. An app that runs one copy at a time hands the launch to one
    /// of them and exits, which the caller can then say.
    pub running_before: Vec<i32>,
}

/// The folders an app named by its name is looked for in, in order.
fn app_folders() -> Vec<String> {
    let mut folders =
        vec!["/Applications".to_owned(), "/Applications/Utilities".to_owned(), "/System/Applications".to_owned(), "/System/Applications/Utilities".to_owned()];
    if let Ok(home) = std::env::var("HOME") {
        folders.push(format!("{home}/Applications"));
    }
    folders
}

/// The bundle of an installed app: by bundle id first, then by name in the usual folders, in any case, then by name
/// through LaunchServices.
fn installed(target: &str) -> Option<Retained<NSURL>> {
    let workspace = NSWorkspace::sharedWorkspace();
    if let Some(url) = workspace.URLForApplicationWithBundleIdentifier(&NSString::from_str(target)) {
        return Some(url);
    }
    let wanted = format!("{}.app", target.trim_end_matches(".app")).to_lowercase();
    for folder in app_folders() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if name == wanted {
                return Some(NSURL::fileURLWithPath(&NSString::from_str(&entry.path().to_string_lossy())));
            }
        }
    }
    // An app LaunchServices knows by name anywhere else, such as a build in a project's directory or a subfolder of
    // Applications. Deprecated for `URLForApplicationWithBundleIdentifier`, which takes no name.
    #[allow(deprecated)]
    let path = workspace.fullPathForApplication(&NSString::from_str(target))?;
    Some(NSURL::fileURLWithPath(&path))
}

/// The bundle a launch or a look for running copies means, and its bundle id: a `.app` path as it is, else an installed
/// app by bundle id or name.
fn resolve(path: Option<&str>, target: Option<&str>) -> Outcome<(String, String)> {
    let url = match (path, target) {
        (Some(path), _) => {
            if !Path::new(path).join("Contents/Info.plist").exists() {
                return Err(Failure::refused(codes::APP_NOT_FOUND, format!("{path} is not an app bundle")));
            }
            NSURL::fileURLWithPath(&NSString::from_str(path))
        }
        (None, Some(target)) => {
            installed(target).ok_or_else(|| Failure::refused(codes::APP_NOT_FOUND, format!("no installed app has the name or bundle id \"{target}\"")))?
        }
        (None, None) => return Err(Failure::refused(codes::INVALID_ARGS, "a launch needs a bundle path or a bundle id")),
    };
    let bundle = url.path().map(|path| path.to_string()).ok_or_else(|| Failure::refused(codes::APP_NOT_FOUND, "the app has no path on disk"))?;
    let bundle_id = bundle_id_of(&url).ok_or_else(|| Failure::refused(codes::APP_NOT_FOUND, format!("{bundle} declares no CFBundleIdentifier")))?;
    Ok((bundle, bundle_id))
}

/// A copy of an app that runs now, which a session may attach to.
#[derive(Serialize)]
pub struct RunningCopy {
    pub pid: i32,
    pub app: String,
    pub bundle_id: String,
    /// When the process started, in microseconds since the epoch: it tells the process from a later one the OS gives
    /// the same id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started: Option<f64>,
    /// The app is the active one, in front of every other.
    pub active: bool,
}

/// The copies of an app that run now. For a `.app` path, only copies started from that bundle, so a copy of another
/// build with the same bundle id is not taken; for a bundle id or a name, every copy of that bundle id. A copy that
/// is quitting, or whose start time cannot be read, or that quit while it was read, is left out, and so is a copy an e2e
/// run launched, or one that cannot be told from such a copy.
pub fn running(path: Option<&str>, target: Option<&str>) -> Outcome<Vec<RunningCopy>> {
    let (bundle, bundle_id) = resolve(path, target)?;
    let wanted = path.map(|_| std::fs::canonicalize(&bundle).unwrap_or_else(|_| bundle.clone().into()));
    let mut copies = Vec::new();
    for app in NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(&bundle_id)).iter() {
        if app.isTerminated() {
            continue;
        }
        if let Some(wanted) = &wanted {
            let Some(at) = app.bundleURL().and_then(|url| url.path()).map(|path| path.to_string()) else { continue };
            if std::fs::canonicalize(&at).unwrap_or_else(|_| at.into()) != *wanted {
                continue;
            }
        }
        let pid = app.processIdentifier();
        let Some(started) = crate::process::started(pid) else { continue };
        // A copy an e2e run launched is that run's, which its end or a later sweep quits; one that cannot be read may be.
        if crate::process::launched_by_engine(pid) != Some(false) {
            continue;
        }
        // The copy may have quit between the listing and the read, and its process id gone to another process: the start time is
        // that copy's only while the id still names a live copy of the bundle.
        let still = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .is_some_and(|now| !now.isTerminated() && now.bundleIdentifier().is_some_and(|id| id.to_string() == bundle_id));
        if !still {
            continue;
        }
        let name = app.localizedName().map(|name| name.to_string());
        let app_name = name.unwrap_or_else(|| Path::new(&bundle).file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default());
        copies.push(RunningCopy { pid, app: app_name, bundle_id: bundle_id.clone(), started: Some(started as f64), active: app.isActive() });
    }
    Ok(copies)
}

/// The process ids of an app's copies running now.
pub fn running_copies(bundle_id: &str) -> Vec<i32> {
    NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(bundle_id)).iter().map(|app| app.processIdentifier()).collect()
}

/// The bundle id of a bundle on disk.
fn bundle_id_of(url: &NSURL) -> Option<String> {
    let path = url.path()?.to_string();
    let plist = Path::new(&path).join("Contents/Info.plist");
    let dictionary: Option<Retained<NSDictionary<NSString, objc2::runtime::AnyObject>>> =
        unsafe { objc2::msg_send![objc2::class!(NSDictionary), dictionaryWithContentsOfFile: &*NSString::from_str(&plist.to_string_lossy())] };
    let value = dictionary?.objectForKey(&NSString::from_str("CFBundleIdentifier"))?;
    let string = value.downcast::<NSString>().ok()?;
    Some(string.to_string())
}

/// Whether macOS hides the environment of the bundle's process from other
/// processes, from its signature (`codesign -dvv`).
fn hides_environment(bundle: &str) -> bool {
    let output =
        Command::new("/usr/bin/codesign").arg("-dvv").arg(bundle).env_clear().stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output();
    let Ok(output) = output else { return false };
    hidden_by(&String::from_utf8_lossy(&output.stderr))
}

/// Whether a signature, as `codesign -dvv` prints it, is one whose process
/// macOS hides the environment of: Apple's own apps (a platform identifier),
/// Apple's App Store apps (Numbers, Pages, Xcode: signed by Apple Mac OS
/// Application Signing, with no platform identifier), and builds signed with
/// the `restrict` flag. Every Mac App Store app carries that signature, so
/// each gets the token as an argument too, which the claim reads only when
/// the environment is hidden.
fn hidden_by(signature: &str) -> bool {
    signature.lines().any(|line| {
        line.starts_with("Platform identifier=")
            || line == "Authority=Apple Mac OS Application Signing"
            || (line.starts_with("CodeDirectory ") && line.contains("restrict"))
    })
}

/// Validates `open_files`, canonicalizes each path on disk, and checks read access: an absolute POSIX path starting
/// with `/` ensures `/usr/bin/open` treats each entry as a local file rather than a flag or URL, and grants sandboxed
/// apps a security-scoped extension for the real path.
fn validate_open_files(open_files: &[String]) -> Outcome<Vec<String>> {
    let mut validated = Vec::with_capacity(open_files.len());
    for (index, file) in open_files.iter().enumerate() {
        if file.is_empty() || file.trim().is_empty() {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("open_files item {index} must be a non-empty file path")));
        }
        if file.contains('\0') {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("open_files item {index} holds a NUL character")));
        }
        let resolved = std::fs::canonicalize(Path::new(file)).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" does not exist"))
            } else {
                Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" cannot be accessed: {error}"))
            }
        })?;
        // `O_NONBLOCK` prevents blocking indefinitely on a FIFO before checking the opened descriptor's type.
        let opened = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&resolved)
            .map_err(|error| Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" cannot be accessed: {error}")))?;
        let metadata = opened
            .metadata()
            .map_err(|error| Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" cannot be accessed: {error}")))?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" is not a regular file or directory")));
        }
        validated.push(resolved.to_string_lossy().into_owned());
    }
    Ok(validated)
}

/// Builds the arguments for `/usr/bin/open`: opens `open_files` as LaunchServices documents with `-a <bundle>` when
/// present so sandboxed apps receive file access, and passes raw CLI `arguments` after `--args`.
fn open_command_args(bundle: &str, open_files: &[String], arguments: &[String], token: &str, activate: bool, hide_env: bool) -> Vec<String> {
    let mut args = vec!["-n".to_owned()];
    if !activate {
        args.push("-g".to_owned());
    }
    args.push("--env".to_owned());
    args.push(token_marker(token));
    if open_files.is_empty() {
        args.push(bundle.to_owned());
    } else {
        args.push("-a".to_owned());
        args.push(bundle.to_owned());
        args.extend(open_files.iter().cloned());
    }
    args.push("--args".to_owned());
    args.extend(arguments.iter().cloned());
    if hide_env {
        args.push(token_argument(token));
    }
    args
}

/// Starts a new instance of the app with `open -n`, run with exactly the
/// environment given (LaunchServices hands the app the environment of the
/// process that asks), and finds the process it started: the new copy whose
/// environment carries the launch token. Document paths in `open_files` pass
/// before `--args` with `-a <bundle>` so LaunchServices grants sandboxed apps
/// security-scoped file access. An app whose environment macOS hides also gets
/// the token as its last argument (`-E2EDesktopLaunch=<token>`, which AppKit
/// ignores), which stays readable. A copy with neither is never taken: it may
/// be one the user opened meanwhile.
pub fn launch(request: LaunchRequest) -> Outcome<Launched> {
    let started = request.asked;
    let run = crate::input::TypingRun::start(request.input_id);
    let open_files = validate_open_files(&request.open_files)?;
    let (bundle, bundle_id) = resolve(request.path.as_deref(), request.bundle_id.as_deref())?;
    let before = running_copies(&bundle_id);
    let token = request.token.clone();

    let hide_env = hides_environment(&bundle);
    let mut command = Command::new("/usr/bin/open");
    command.env_clear().envs(request.environment.iter().map(|(name, value)| (name.as_str(), value.as_str())));
    command.args(open_command_args(&bundle, &open_files, &request.arguments, &token, request.activate, hide_env));
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    // The lookup and `codesign` above can take a while: an app the caller gave up on is never started.
    if run.cancelled() || started.elapsed() >= request.timeout {
        return Err(Failure::refused(codes::TIMEOUT, format!("the launch of {bundle} was given up before open ran")));
    }
    let mut child = command.spawn().map_err(|error| Failure::refused(codes::INTERNAL, format!("could not run open: {error}")))?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => {
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                // The copies that ran before: an app that always runs, such as Finder, refuses a second copy, and the caller
                // then says to attach to the one that runs.
                return Err(Failure::refused(codes::ACTION_FAILED, format!("open could not start {bundle}: {}", stderr.trim()))
                    .with_details(serde_json::json!({ "kind": "not_started", "running_before": before })));
            }
            Ok(None) if started.elapsed() >= request.timeout => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Failure::unconfirmed(codes::TIMEOUT, format!("opening {bundle} did not finish in time")));
            }
            Ok(None) => sleep(Duration::from_millis(10)),
            Err(error) => return Err(Failure::unconfirmed(codes::INTERNAL, format!("open failed: {error}"))),
        }
    }

    let marker = token_marker(&token);
    let claim_until = (Instant::now() + request.claim).min(started + request.timeout);
    loop {
        let fresh: Vec<i32> = running_copies(&bundle_id).into_iter().filter(|pid| !before.contains(pid)).collect();
        for pid in &fresh {
            let ours = match crate::process::carries(*pid, &marker) {
                Some(carried) => carried,
                None => crate::process::holds_argument(*pid, &token_argument(&token)),
            };
            if ours {
                return Ok(launched(*pid, &bundle, &bundle_id, before));
            }
        }
        if Instant::now() >= claim_until {
            return Err(unclaimed(&bundle, &before));
        }
        sleep(Duration::from_millis(50));
    }
}

/// What `reopen` came to.
#[derive(Serialize)]
pub struct Reopened {
    /// Whether the reopen event was sent: not when the app had a window already.
    pub sent: bool,
    /// Whether the app shows a window now, within the time the call had.
    pub window: bool,
}

/// How long `reopen` waits for the window the event opens, at most.
const REOPEN_WINDOW_WAIT: Duration = Duration::from_secs(3);

/// Whether the app lists a window now.
fn has_window(pid: i32) -> Outcome<bool> {
    crate::windows::list(pid).map(|windows| !windows.is_empty())
}

/// Sends a running app that shows no window the reopen event (`kAEReopenApplication`), as a click on its Dock icon does,
/// and waits for the window it opens: Finder opens one, and so do most apps that run on with their last window closed.
/// The event goes through LaunchServices with `open -g -b`, which leaves the app in the background and the user's front
/// app in front, and which needs no Automation permission, as an Apple Event this process sent itself would. LaunchServices
/// takes the app by bundle id, so the event is sent only while `pid` is the one copy of its bundle that runs: with two it
/// could reach the other. An app with a window already gets nothing. A menu bar app may open no window, which is no
/// failure: `window` says what the app did. A call cancelled through `input_id`, or past `deadline`, before the event goes
/// sends none.
pub fn reopen(pid: i32, started: Option<u64>, input_id: Option<u32>, deadline: Instant) -> Outcome<Reopened> {
    let run = crate::input::TypingRun::start(input_id);
    // The id may now name a later process the OS gave it: that one, of whatever app, is never sent the event.
    let same_copy = || match started {
        Some(started) if crate::process::started(pid) != Some(started) => {
            Err(Failure::refused(codes::APP_NOT_FOUND, format!("process {pid} is no longer the copy the session attached to")))
        }
        _ => Ok(()),
    };
    let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
        .filter(|app| !app.isTerminated())
        .ok_or_else(|| Failure::refused(codes::APP_NOT_FOUND, format!("no app runs as process {pid}")))?;
    let bundle_id = app
        .bundleIdentifier()
        .map(|id| id.to_string())
        .ok_or_else(|| Failure::refused(codes::ACTION_NOT_SUPPORTED, format!("process {pid} has no bundle id to reopen it by")))?;
    same_copy()?;
    // A list that fails says nothing about the windows, and an app that has one needs no event.
    if has_window(pid)? {
        return Ok(Reopened { sent: false, window: true });
    }
    let copies: Vec<i32> = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(&bundle_id))
        .iter()
        .filter(|copy| !copy.isTerminated())
        .map(|copy| copy.processIdentifier())
        .collect();
    if copies != [pid] {
        return Err(Failure::refused(
            codes::ACTION_NOT_SUPPORTED,
            format!("{} copies of {bundle_id} run, and the reopen event names the app by its bundle id, so it could reach another copy", copies.len()),
        ));
    }
    // The window read and the lookups above take time: an open the caller gave up on sends the app nothing.
    if run.cancelled() || Instant::now() >= deadline {
        return Err(Failure::refused(codes::TIMEOUT, format!("the reopen of {bundle_id} was given up before open ran")));
    }
    same_copy()?;
    // With no environment of this process: should the app quit before the event goes, `open` starts it again, and that copy
    // must not get the run's variables.
    let mut child = Command::new("/usr/bin/open")
        .env_clear()
        .arg("-g")
        .arg("-b")
        .arg(&bundle_id)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| Failure::refused(codes::INTERNAL, format!("could not run open: {error}")))?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => {
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                return Err(Failure::refused(codes::ACTION_FAILED, format!("open could not reopen {bundle_id}: {}", stderr.trim())));
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(Failure::unconfirmed(codes::TIMEOUT, format!("reopening {bundle_id} did not finish in time")));
            }
            Ok(None) => sleep(Duration::from_millis(10)),
            Err(error) => return Err(Failure::unconfirmed(codes::INTERNAL, format!("open failed: {error}"))),
        }
    }
    let wait_until = deadline.min(Instant::now() + REOPEN_WINDOW_WAIT);
    loop {
        // A list that fails while the app opens its window is read again.
        if has_window(pid).unwrap_or(false) {
            return Ok(Reopened { sent: true, window: true });
        }
        if Instant::now() >= wait_until {
            return Ok(Reopened { sent: true, window: false });
        }
        sleep(Duration::from_millis(50));
    }
}

/// The failure of a launch none of whose new processes carries its token, with the copies that ran before it: the
/// caller reads them from `running_before` to say a running copy may have taken the launch.
fn unclaimed(bundle: &str, before: &[i32]) -> Failure {
    Failure::unconfirmed(codes::TIMEOUT, format!("{bundle} was opened, but no new process carries this launch's token"))
        .with_details(serde_json::json!({ "kind": "unclaimed", "running_before": before }))
}

/// Whether the app shows in the Dock; `None` when no app runs as `pid`. One that does not is an accessory, such as a
/// menu bar app, which may run with no window at all.
pub fn in_dock(pid: i32) -> Option<bool> {
    NSRunningApplication::runningApplicationWithProcessIdentifier(pid).map(|app| app.activationPolicy() == NSApplicationActivationPolicy::Regular)
}

fn launched(pid: i32, bundle: &str, bundle_id: &str, running_before: Vec<i32>) -> Launched {
    let name = NSRunningApplication::runningApplicationWithProcessIdentifier(pid).and_then(|app| app.localizedName()).map(|name| name.to_string());
    let app = name.unwrap_or_else(|| Path::new(bundle).file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default());
    Launched { pid, app, bundle_id: Some(bundle_id.to_owned()), started: crate::process::started(pid).map(|started| started as f64), running_before }
}

#[cfg(test)]
mod tests {
    use super::{Launched, hidden_by, open_command_args, token_argument, unclaimed, validate_open_files};
    use crate::failure::codes;

    #[test]
    fn names_the_copies_that_ran_before_the_launch() {
        let launched = |running_before| Launched { pid: 7, app: "Form".to_owned(), bundle_id: None, started: None, running_before };
        assert_eq!(serde_json::to_value(launched(vec![3, 5])).unwrap(), serde_json::json!({ "pid": 7, "app": "Form", "running_before": [3, 5] }));
        assert_eq!(serde_json::to_value(launched(vec![])).unwrap(), serde_json::json!({ "pid": 7, "app": "Form", "running_before": [] }));
    }

    #[test]
    fn names_the_copies_that_ran_before_an_unclaimed_launch() {
        let failure = unclaimed("Form.app", &[3, 5]);
        assert_eq!(failure.details, Some(serde_json::json!({ "kind": "unclaimed", "running_before": [3, 5] })));
        assert_eq!(unclaimed("Form.app", &[]).details, Some(serde_json::json!({ "kind": "unclaimed", "running_before": [] })));
    }

    #[test]
    fn spells_the_launch_token_as_one_argument() {
        assert_eq!(token_argument("8ff2bdfb-142f"), "-E2EDesktopLaunch=8ff2bdfb-142f");
    }

    #[test]
    fn tells_which_signatures_hide_the_environment() {
        // Calculator, Numbers (an Apple App Store app), a `restrict` build, and a third-party Developer ID app.
        assert!(hidden_by("Platform identifier=27\nAuthority=macOS Software Signing\n"));
        assert!(hidden_by(
            "CodeDirectory v=20500 size=1 flags=0x12000(library-validation,runtime) hashes=1\nAuthority=Apple Mac OS Application Signing\nTeamIdentifier=JCRTNEU7GK\n"
        ));
        assert!(hidden_by("CodeDirectory v=20400 size=1 flags=0x800(restrict) hashes=1\n"));
        assert!(!hidden_by("CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1\nAuthority=Developer ID Application: Slack Technologies\n"));
    }

    #[test]
    fn builds_open_args_without_open_files() {
        let args = open_command_args("/System/Applications/Preview.app", &[], &["-ApplePersistenceIgnoreState".into(), "YES".into()], "tok-1", false, true);
        assert_eq!(
            args,
            vec![
                "-n",
                "-g",
                "--env",
                "E2E_DESKTOP_LAUNCH=tok-1",
                "/System/Applications/Preview.app",
                "--args",
                "-ApplePersistenceIgnoreState",
                "YES",
                "-E2EDesktopLaunch=tok-1",
            ]
        );
    }

    #[test]
    fn passes_open_files_through_launchservices_before_args() {
        let files = vec!["/private/tmp/a.png".to_owned(), "/private/tmp/b.pdf".to_owned()];
        let args = open_command_args("/System/Applications/Preview.app", &files, &["-ApplePersistenceIgnoreState".into(), "YES".into()], "tok-2", true, false);
        assert_eq!(
            args,
            vec![
                "-n",
                "--env",
                "E2E_DESKTOP_LAUNCH=tok-2",
                "-a",
                "/System/Applications/Preview.app",
                "/private/tmp/a.png",
                "/private/tmp/b.pdf",
                "--args",
                "-ApplePersistenceIgnoreState",
                "YES",
            ]
        );
    }

    #[test]
    fn validates_and_canonicalizes_open_files() {
        assert_eq!(validate_open_files(&[]).unwrap(), Vec::<String>::new());
        for bad in ["", "   ", "/tmp/bad\0file", "/definitely/does/not/exist/eng-1859.png"] {
            let error = validate_open_files(&[bad.to_owned()]).expect_err(bad);
            assert_eq!(error.code, codes::INVALID_ARGS);
        }
        let manifest = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let resolved = validate_open_files(&[manifest.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(resolved, vec![std::fs::canonicalize(&manifest).unwrap().to_string_lossy().into_owned()]);
        // Readable directories (such as macOS document packages or folders) are accepted.
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        assert!(validate_open_files(&[dir.to_string_lossy().into_owned()]).is_ok());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let scratch = std::env::temp_dir().join(format!("e2e-open-files-unreadable-{}", std::process::id()));
            std::fs::write(&scratch, b"blocked").unwrap();
            std::fs::set_permissions(&scratch, std::fs::Permissions::from_mode(0o000)).unwrap();
            let result = validate_open_files(&[scratch.to_string_lossy().into_owned()]);
            let _ = std::fs::set_permissions(&scratch, std::fs::Permissions::from_mode(0o600));
            let _ = std::fs::remove_file(&scratch);
            if unsafe { libc::geteuid() } != 0 {
                let error = result.expect_err("unreadable file should be refused");
                assert_eq!(error.code, codes::INVALID_ARGS);
                assert!(error.message.contains("cannot be accessed"), "unexpected message: {}", error.message);
            }

            // A FIFO with no writer must be rejected immediately rather than blocking on open.
            let fifo = std::env::temp_dir().join(format!("e2e-open-files-fifo-{}", std::process::id()));
            let _ = std::fs::remove_file(&fifo);
            let c_fifo = std::ffi::CString::new(fifo.to_string_lossy().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) }, 0);
            let fifo_result = validate_open_files(&[fifo.to_string_lossy().into_owned()]);
            let _ = std::fs::remove_file(&fifo);
            let error = fifo_result.expect_err("FIFO should be refused");
            assert_eq!(error.code, codes::INVALID_ARGS);
            assert!(error.message.contains("not a regular file or directory"), "unexpected message: {}", error.message);
        }
    }
}
