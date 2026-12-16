//! Launching an app: always a new process, started with `CreateProcessW`
//! with exactly the environment the caller gives (and the launch token),
//! never this process's own, so the run's secrets stay behind. An app whose
//! executable hands the launch to another process and exits (a launcher, or
//! a single-instance app) is followed to the process that carries the
//! token.

use super::process::{self, Process, TOKEN_VARIABLE};
use super::{wide, window_list};
use crate::failure::{Failure, Outcome, codes};
use crate::runs::TypingRun;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{CloseHandle, ERROR_BAD_EXE_FORMAT, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND};
use windows::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW};
use windows::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, PROCESS_INFORMATION, STARTF_USESHOWWINDOW, STARTUPINFOW, WaitForInputIdle,
};
use windows::Win32::UI::WindowsAndMessaging::{SW_SHOWNOACTIVATE, SW_SHOWNORMAL};
use windows::core::{PCWSTR, PWSTR};

/// The copies of an app that run now, for a session that attaches to one. Not on Windows yet: the engine refuses
/// `attach` there, and a call that reaches the driver anyway is refused rather than answered with a copy it cannot vouch
/// for.
pub fn running(_path: Option<&str>, _target: Option<&str>) -> Outcome<Vec<serde_json::Value>> {
    Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "attaching to a running copy of an app is not supported on Windows"))
}

/// Sends a running app the reopen event. Not on Windows, where no session attaches to a running copy.
pub fn reopen(_pid: i32, _started: Option<u64>, _input_id: Option<u32>, _deadline: Instant) -> Outcome<serde_json::Value> {
    Err(Failure::refused(codes::ACTION_NOT_SUPPORTED, "reopening a running copy of an app is not supported on Windows"))
}

/// What `launch` was asked to start.
pub struct LaunchRequest {
    /// An `.exe` path, launched as it is.
    pub path: Option<String>,
    /// An installed app: an executable's name, looked up as Windows' Run dialog does (`App Paths`, then `PATH`).
    pub bundle_id: Option<String>,
    pub arguments: Vec<String>,
    /// Local file paths to open on launch, passed as positional arguments after `arguments`.
    pub open_files: Vec<String>,
    /// The whole environment the app is started with.
    pub environment: Vec<(String, String)>,
    /// Marks the process the launch starts.
    pub token: String,
    pub activate: bool,
    /// The whole launch's budget.
    pub timeout: Duration,
    /// How long the search for the app's process may take once its executable started, within `timeout`.
    pub claim: Duration,
    /// When the caller asked, which `timeout` counts from.
    pub asked: Instant,
    /// Names the launch, so `cancel_input` can stop it before the process starts.
    pub input_id: Option<u32>,
}

/// The process a launch started.
#[derive(Serialize)]
pub struct Launched {
    pub pid: i32,
    pub app: String,
    /// When the process started, in microseconds since the epoch, read as it was claimed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started: Option<f64>,
    /// The processes running the same executable before the launch.
    pub running_before: Vec<i32>,
}

/// A value of the registry, as text.
fn registry_text(root: HKEY, key: &str, value: Option<&str>) -> Option<String> {
    let key = wide(key);
    let value = value.map(wide);
    let name = value.as_ref().map_or(PCWSTR::null(), |value| PCWSTR(value.as_ptr()));
    let mut size = 0u32;
    // `RRF_RT_REG_SZ` also reads a `REG_EXPAND_SZ` value, expanded; asking for that type by name fails without `RRF_NOEXPAND`.
    let flags = RRF_RT_REG_SZ;
    if unsafe { RegGetValueW(root, PCWSTR(key.as_ptr()), name, flags, None, None, Some(&mut size)) }.is_err() || size == 0 {
        return None;
    }
    let mut buffer = vec![0u16; size as usize / 2 + 1];
    unsafe { RegGetValueW(root, PCWSTR(key.as_ptr()), name, flags, None, Some(buffer.as_mut_ptr().cast()), Some(&mut size)) }.ok().ok()?;
    let text = super::from_wide(&buffer);
    (!text.is_empty()).then_some(text.trim_matches('"').to_owned())
}

/// The executable an installed app's name stands for: a registered `App Paths` entry (`msedge`, `winword`), else the
/// first match on the environment's `PATH`, as `Win`+`R` finds one. A name that is a path is taken as it is, when it
/// names an `.exe`: `CreateProcessW` runs a `.bat` or `.cmd` through `cmd.exe`, which reads the command line by rules
/// of its own, not the C runtime's ones the arguments are quoted for.
fn installed(name: &str, environment: &[(String, String)]) -> Option<PathBuf> {
    if name.contains(['\\', '/']) {
        let path = PathBuf::from(name);
        return (path.is_file() && is_exe(&path)).then_some(path);
    }
    let file = if name.to_ascii_lowercase().ends_with(".exe") { name.to_owned() } else { format!("{name}.exe") };
    let key = format!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{file}");
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        if let Some(path) = registry_text(root, &key, None).map(PathBuf::from).filter(|path| path.is_file()) {
            return Some(path);
        }
    }
    let path = environment.iter().find(|(variable, _)| variable.eq_ignore_ascii_case("PATH")).map(|(_, value)| value.as_str()).unwrap_or_default();
    std::env::split_paths(path).map(|directory| directory.join(&file)).find(|candidate| candidate.is_file())
}

/// Whether a path names an `.exe`, the only file a launch runs.
fn is_exe(path: &Path) -> bool {
    path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("exe"))
}

/// One argument as the C runtime splits a command line back into `argv`: quoted when it holds a space, a tab, or a
/// quote, or is empty, with the backslashes before a quote doubled.
fn quote(argument: &str) -> String {
    if !argument.is_empty() && !argument.contains([' ', '\t', '"', '\n']) {
        return argument.to_owned();
    }
    let mut out = String::from('"');
    let mut backslashes = 0;
    for character in argument.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                out.push_str(&"\\".repeat(backslashes * 2 + 1));
                out.push('"');
                backslashes = 0;
            }
            _ => {
                out.push_str(&"\\".repeat(backslashes));
                out.push(character);
                backslashes = 0;
            }
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

/// The command line of a launch: the executable, then each argument, then each file to open.
fn command_line(executable: &Path, arguments: &[String], open_files: &[String]) -> String {
    std::iter::once(quote(&executable.to_string_lossy()))
        .chain(arguments.iter().map(|argument| quote(argument)))
        .chain(open_files.iter().map(|file| quote(file)))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Validates `open_files`: each entry must be a non-empty path without NUL bytes that exists and is readable on disk.
fn validate_open_files(open_files: &[String]) -> Outcome<()> {
    for (index, file) in open_files.iter().enumerate() {
        if file.is_empty() || file.trim().is_empty() {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("open_files item {index} must be a non-empty file path")));
        }
        if file.contains('\0') {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("open_files item {index} holds a NUL character")));
        }
        let path = Path::new(file);
        let metadata = std::fs::metadata(path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" does not exist"))
            } else {
                Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" cannot be accessed: {error}"))
            }
        })?;
        if !metadata.is_file() && !metadata.is_dir() {
            return Err(Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" is not a regular file or directory")));
        }
        if metadata.is_file() {
            std::fs::File::open(path)
                .map_err(|error| Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" cannot be accessed: {error}")))?;
        } else {
            std::fs::read_dir(path)
                .map_err(|error| Failure::refused(codes::INVALID_ARGS, format!("open_files path \"{file}\" cannot be accessed: {error}")))?;
        }
    }
    Ok(())
}

/// The environment block of a launch: every variable given and the launch token, one entry per name (Windows reads
/// names in any case), sorted as Windows keeps a block, each `NAME=value` NUL-terminated, and one more NUL to end it.
/// A name or a value with a NUL, or a name with `=`, is refused: it would end its entry early and start another, or
/// end the block, which can drop the launch token.
fn environment_block(environment: &[(String, String)], token: &str) -> Outcome<Vec<u16>> {
    if let Some((name, _)) = environment.iter().find(|(name, value)| name.contains(['\0', '=']) || value.contains('\0')) {
        let shown: String = name.chars().filter(|character| *character != '\0').collect();
        return Err(Failure::refused(
            codes::INVALID_ARGS,
            format!("the environment variable \"{shown}\" has a NUL in its name or value, or a = in its name, which Windows cannot carry"),
        ));
    }
    let mut entries: Vec<(String, String)> =
        environment.iter().filter(|(name, _)| !name.is_empty() && !name.eq_ignore_ascii_case(TOKEN_VARIABLE)).cloned().collect();
    entries.push((TOKEN_VARIABLE.to_owned(), token.to_owned()));
    entries.sort_by_key(|(name, _)| name.to_uppercase());
    entries.dedup_by(|later, earlier| later.0.eq_ignore_ascii_case(&earlier.0));
    let mut block: Vec<u16> = Vec::new();
    for (name, value) in entries {
        block.extend(format!("{name}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

/// The failure of a launch none of whose processes carries its token, with the copies that ran before it.
fn unclaimed(executable: &str, before: &[i32]) -> Failure {
    Failure::unconfirmed(codes::TIMEOUT, format!("{executable} started and exited, and no process it left carries this launch's token"))
        .with_details(serde_json::json!({ "kind": "unclaimed", "running_before": before }))
}

/// Starts a new process of the app, with exactly the environment given and the launch token, in the background unless
/// `activate`, and answers it once it waits for input. One that exits at once, or a console program, may hand the launch
/// on: the process that carries the token, and shows a window, is the app.
pub fn launch(request: LaunchRequest) -> Outcome<Launched> {
    let started = request.asked;
    let run = TypingRun::start(request.input_id);
    validate_open_files(&request.open_files)?;
    let executable = match (&request.path, &request.bundle_id) {
        (Some(path), _) => {
            let path = PathBuf::from(path);
            if !path.is_file() || !is_exe(&path) {
                return Err(Failure::refused(codes::APP_NOT_FOUND, format!("{} is not an .exe file", path.display())));
            }
            path
        }
        (None, Some(name)) => installed(name, &request.environment).ok_or_else(|| {
            if name.contains(['\\', '/']) {
                Failure::refused(codes::APP_NOT_FOUND, format!("{name} is not an .exe file"))
            } else {
                Failure::refused(codes::APP_NOT_FOUND, format!("no installed app is named \"{name}\": none is registered under App Paths or found on PATH"))
            }
        })?,
        (None, None) => return Err(Failure::refused(codes::INVALID_ARGS, "a launch needs an executable path or an app name")),
    };
    let label = executable.display().to_string();
    let before = process::running_image(&label);
    let mut command = super::text_arg(&command_line(&executable, &request.arguments, &request.open_files), "launch")?;
    let block = environment_block(&request.environment, &request.token)?;
    let application = wide(&label);
    let directory = executable.parent().map(|parent| wide(&parent.to_string_lossy()));
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        dwFlags: STARTF_USESHOWWINDOW,
        // The app's first window shows without taking the keyboard from whoever is at the machine.
        wShowWindow: if request.activate { SW_SHOWNORMAL.0 as u16 } else { SW_SHOWNOACTIVATE.0 as u16 },
        ..Default::default()
    };
    let mut information = PROCESS_INFORMATION::default();
    if run.cancelled() || started.elapsed() >= request.timeout {
        return Err(Failure::refused(codes::TIMEOUT, format!("the launch of {label} was given up before it started")));
    }
    let created = unsafe {
        CreateProcessW(
            PCWSTR(application.as_ptr()),
            Some(PWSTR(command.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_UNICODE_ENVIRONMENT | CREATE_NEW_PROCESS_GROUP,
            Some(block.as_ptr().cast()),
            directory.as_ref().map_or(PCWSTR::null(), |directory| PCWSTR(directory.as_ptr())),
            &startup,
            &mut information,
        )
    };
    if let Err(error) = created {
        let code = error.code();
        let failure = if code == ERROR_FILE_NOT_FOUND.to_hresult() || code == ERROR_PATH_NOT_FOUND.to_hresult() {
            Failure::refused(codes::APP_NOT_FOUND, format!("{label} could not be found"))
        } else if code == ERROR_BAD_EXE_FORMAT.to_hresult() {
            Failure::refused(codes::ACTION_FAILED, format!("{label} is not a program Windows can run on this machine"))
        } else {
            Failure::refused(codes::ACTION_FAILED, format!("Windows could not start {label}: {}", error.message()))
        };
        return Err(failure.with_details(serde_json::json!({ "kind": "not_started" })));
    }
    unsafe {
        let _ = CloseHandle(information.hThread);
    }
    let process = Process(information.hProcess);
    let pid = information.dwProcessId as i32;
    let claim_until = (Instant::now() + request.claim).min(started + request.timeout);
    // Ready once its first thread waits for input and it shows a window. `WaitForInputIdle` answers at once, with no
    // wait, for a program with no message queue (a console program, or a launcher that starts the app and exits before
    // it reads input), so a process that idles is the app only once it also shows a window.
    let wait = claim_until.saturating_duration_since(Instant::now()).as_millis().min(u128::from(u32::MAX)) as u32;
    let idle = unsafe { WaitForInputIdle(process.0, wait) } == 0;
    if idle && process.running() && window_list::list(pid).is_ok_and(|windows| !windows.is_empty()) {
        return Ok(launched(pid, &executable, before));
    }
    // It exited, shows no window yet, or waits for no input: a launcher, or an app that hands the launch to its running
    // copy, whose own children carry the token. The first process to show a window is the app, the one started ahead
    // of a carrier; once the search's time is up with no window, the app is the process started while it runs, else
    // the first carrier. A launcher whose first window is another program's (an updater, a crash reporter) loses the
    // launch to it: the token cannot tell the two apart.
    loop {
        let running = process.running();
        if running && window_list::list(pid).is_ok_and(|windows| !windows.is_empty()) {
            return Ok(launched(pid, &executable, before));
        }
        let carriers: Vec<i32> = process::carrying(&request.token).unwrap_or_default().into_iter().filter(|carrier| *carrier != pid).collect();
        if let Some(windowed) = carriers.iter().copied().find(|carrier| window_list::list(*carrier).is_ok_and(|windows| !windows.is_empty())) {
            return Ok(launched(windowed, &executable, before));
        }
        if Instant::now() >= claim_until {
            if process.running() {
                return Ok(launched(pid, &executable, before));
            }
            return match carriers.first() {
                Some(first) => Ok(launched(*first, &executable, before)),
                None => Err(unclaimed(&label, &before)),
            };
        }
        sleep(Duration::from_millis(50));
    }
}

fn launched(pid: i32, executable: &Path, running_before: Vec<i32>) -> Launched {
    let app = executable.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    Launched { pid, app, started: process::started(pid).map(|started| started as f64), running_before }
}

#[cfg(test)]
mod tests {
    use super::{command_line, environment_block, quote, validate_open_files};
    use std::path::Path;

    #[test]
    fn quotes_an_argument_the_way_the_c_runtime_reads_it_back() {
        assert_eq!(quote("plain"), "plain");
        assert_eq!(quote(""), "\"\"");
        assert_eq!(quote("two words"), "\"two words\"");
        assert_eq!(quote("say \"hi\""), "\"say \\\"hi\\\"\"");
        assert_eq!(quote("C:\\dir with space\\"), "\"C:\\dir with space\\\\\"");
        assert_eq!(
            command_line(Path::new("C:\\Program Files\\App\\app.exe"), &["--flag".into(), "a b".into()], &["C:\\docs\\my file.txt".into()]),
            "\"C:\\Program Files\\App\\app.exe\" --flag \"a b\" \"C:\\docs\\my file.txt\""
        );
    }

    #[test]
    fn validates_open_files_on_windows() {
        assert!(validate_open_files(&[]).is_ok());
        for bad in ["", "   ", "C:\\bad\0file.txt", "C:\\definitely\\missing\\eng-1859.txt"] {
            let refused = validate_open_files(&[bad.to_owned()]).expect_err(bad);
            assert_eq!(refused.code, crate::failure::codes::INVALID_ARGS);
        }
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert!(validate_open_files(&[manifest.to_string_lossy().into_owned()]).is_ok());
        assert!(validate_open_files(&[env!("CARGO_MANIFEST_DIR").to_owned()]).is_ok());
    }

    #[test]
    fn writes_one_entry_per_name_and_the_token() {
        let block = environment_block(&[("Path".into(), "C:\\x".into()), ("PATH".into(), "C:\\y".into()), ("e2e_desktop_launch".into(), "old".into())], "new")
            .expect("a valid environment");
        let text = String::from_utf16(&block).expect("utf-16");
        assert_eq!(text, "E2E_DESKTOP_LAUNCH=new\0Path=C:\\x\0\0");
    }

    #[test]
    fn refuses_an_entry_that_would_end_early_or_split() {
        for (name, value) in [("A\0B", "x"), ("A=B", "x"), ("A", "x\0B=y"), ("A", "x\0\0")] {
            let refused = environment_block(&[(name.into(), value.into())], "token").expect_err(name);
            assert_eq!(refused.code, crate::failure::codes::INVALID_ARGS);
        }
    }
}
