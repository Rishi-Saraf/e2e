//! Processes: whether one runs, when it started (which tells it from a
//! later process Windows gives the same id), and whether its environment
//! carries a launch token. The environment is read out of the process's own
//! memory (its PEB's process parameters), as Process Explorer reads it: a
//! process this user cannot open for reading answers `None`, no evidence
//! either way.

use super::from_wide;
use std::collections::{HashMap, HashSet};
use windows::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, STILL_ACTIVE};
use windows::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows::Win32::System::Threading::{
    GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_ACCESS_RIGHTS, PROCESS_BASIC_INFORMATION, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROCESS_TERMINATE, PROCESS_VM_READ, QueryFullProcessImageNameW,
};
use windows::core::PWSTR;

/// The variable that carries a launch's token into the process it starts, and into every process that inherits its
/// environment.
pub const TOKEN_VARIABLE: &str = "E2E_DESKTOP_LAUNCH";

/// The largest environment block read, in bytes: far past any real one, so a corrupt size cannot make a read huge.
const MAX_ENVIRONMENT_BYTES: usize = 4 * 1024 * 1024;

/// An open process handle, closed when dropped.
pub struct Process(pub HANDLE);

impl Process {
    pub fn open(pid: i32, access: PROCESS_ACCESS_RIGHTS) -> Option<Self> {
        if pid <= 0 {
            return None;
        }
        unsafe { OpenProcess(access, false, pid as u32) }.ok().map(Process)
    }

    /// Whether the process has not exited.
    pub fn running(&self) -> bool {
        let mut code = 0u32;
        unsafe { GetExitCodeProcess(self.0, &mut code) }.is_ok() && code == STILL_ACTIVE.0 as u32
    }

    /// When the process started, in microseconds since the epoch.
    pub fn started(&self) -> Option<u64> {
        let (mut created, mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
        unsafe { GetProcessTimes(self.0, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
        filetime_micros(created)
    }

    /// The id of the process that started this one, as Windows recorded it in the process itself: unlike a process
    /// list's, it belongs to the same process as this handle, whatever id it had before.
    pub fn parent(&self) -> Option<i32> {
        i32::try_from(basic_information(self)?.InheritedFromUniqueProcessId).ok()
    }

    /// The full path of the process's executable.
    pub fn image(&self) -> Option<String> {
        let mut buffer = vec![0u16; 32_768];
        let mut size = buffer.len() as u32;
        unsafe { QueryFullProcessImageNameW(self.0, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut size) }.ok()?;
        Some(String::from_utf16_lossy(&buffer[..size as usize]))
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

/// A `FILETIME` (100-nanosecond intervals since 1601) in microseconds since the Unix epoch.
fn filetime_micros(time: FILETIME) -> Option<u64> {
    const EPOCH_DIFFERENCE_MICROS: u64 = 11_644_473_600_000_000;
    let ticks = (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime);
    (ticks / 10).checked_sub(EPOCH_DIFFERENCE_MICROS)
}

/// Whether a process with this id runs, this user's or another's: one that cannot be opened at all, as a protected
/// system process, runs too.
pub fn alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid as u32) } {
        Ok(handle) => Process(handle).running(),
        // Access denied: the process exists. Invalid parameter: no process has the id.
        Err(error) => error.code() == windows::Win32::Foundation::E_ACCESSDENIED,
    }
}

/// When a process started, in microseconds since the epoch; `None` when it is not running.
pub fn started(pid: i32) -> Option<u64> {
    let process = Process::open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
    if !process.running() {
        return None;
    }
    process.started()
}

/// A process's basic information: where its PEB is, and the id of the process that started it.
fn basic_information(process: &Process) -> Option<PROCESS_BASIC_INFORMATION> {
    let mut basic = PROCESS_BASIC_INFORMATION::default();
    let mut length = 0u32;
    let status = unsafe {
        NtQueryInformationProcess(
            process.0,
            ProcessBasicInformation,
            (&mut basic as *mut PROCESS_BASIC_INFORMATION).cast(),
            size_of::<PROCESS_BASIC_INFORMATION>() as u32,
            &mut length,
        )
    };
    status.is_ok().then_some(basic)
}

/// Reads `size` bytes at `address` of another process.
fn read(process: &Process, address: usize, size: usize) -> Option<Vec<u8>> {
    let mut buffer = vec![0u8; size];
    let mut done = 0usize;
    unsafe { ReadProcessMemory(process.0, address as *const _, buffer.as_mut_ptr().cast(), size, Some(&mut done)) }.ok()?;
    (done == size).then_some(buffer)
}

fn read_usize(process: &Process, address: usize) -> Option<usize> {
    let bytes = read(process, address, size_of::<usize>())?;
    Some(usize::from_ne_bytes(bytes.try_into().ok()?))
}

/// A process's environment block, as `NAME=value` entries; `None` when it cannot be read. The offsets are those of a
/// 64-bit process (`PEB.ProcessParameters`, and `RTL_USER_PROCESS_PARAMETERS.Environment` and `.EnvironmentSize`),
/// which a 32-bit process under WOW64 has too.
fn environment(process: &Process) -> Option<Vec<String>> {
    const PARAMETERS_IN_PEB: usize = 0x20;
    const ENVIRONMENT_IN_PARAMETERS: usize = 0x80;
    const ENVIRONMENT_SIZE_IN_PARAMETERS: usize = 0x3F0;
    let basic = basic_information(process)?;
    if basic.PebBaseAddress.is_null() {
        return None;
    }
    let parameters = read_usize(process, basic.PebBaseAddress as usize + PARAMETERS_IN_PEB)?;
    if parameters == 0 {
        return None;
    }
    let block = read_usize(process, parameters + ENVIRONMENT_IN_PARAMETERS)?;
    let size = read_usize(process, parameters + ENVIRONMENT_SIZE_IN_PARAMETERS)?.min(MAX_ENVIRONMENT_BYTES);
    if block == 0 || size == 0 {
        return None;
    }
    let bytes = read(process, block, size & !1)?;
    let units: Vec<u16> = bytes.as_chunks::<2>().0.iter().map(|pair| u16::from_ne_bytes(*pair)).collect();
    Some(parse_environment(&units))
}

/// The entries of a UTF-16 environment block: NUL-terminated strings, ended by an empty one.
fn parse_environment(units: &[u16]) -> Vec<String> {
    units.split(|unit| *unit == 0).take_while(|entry| !entry.is_empty()).map(String::from_utf16_lossy).collect()
}

/// Whether an environment entry is `marker`: the names compare in any case, the values exactly.
fn same_entry(entry: &str, marker: &str) -> bool {
    match (entry.split_once('='), marker.split_once('=')) {
        (Some((name, value)), Some((wanted_name, wanted_value))) => name.eq_ignore_ascii_case(wanted_name) && value == wanted_value,
        _ => false,
    }
}

/// One process of the system's list.
struct Listed {
    pid: i32,
    parent: i32,
    name: String,
}

/// Every process running, with its parent; `None` when the list cannot be taken.
fn list() -> Option<Vec<Listed>> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    let snapshot = Process(snapshot);
    let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut out = Vec::new();
    let mut next = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while next.is_ok() {
        out.push(Listed { pid: entry.th32ProcessID as i32, parent: entry.th32ParentProcessID as i32, name: from_wide(&entry.szExeFile) });
        next = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    Some(out)
}

/// The ids of the processes running an executable, by its full path, in any case.
pub fn running_image(image: &str) -> Vec<i32> {
    let wanted = std::path::Path::new(image).file_name().map(|name| name.to_string_lossy().to_lowercase()).unwrap_or_default();
    list()
        .unwrap_or_default()
        .into_iter()
        .filter(|process| process.name.to_lowercase() == wanted)
        .filter(|process| {
            Process::open(process.pid, PROCESS_QUERY_LIMITED_INFORMATION).and_then(|handle| handle.image()).is_some_and(|path| path.eq_ignore_ascii_case(image))
        })
        .map(|process| process.pid)
        .collect()
}

/// Every process the worker may end that carries the launch `token` in its environment, and every live process those
/// started that it may end; `None` when the processes cannot be listed. The process list only proposes a child: its id
/// may go to another process between the list and the check. The child counts only when the process opened under its
/// id names the parent itself (its own record, not the list's) and started after the parent did, since a parent's id
/// may go to another process once the parent exits.
pub fn carrying(token: &str) -> Option<Vec<i32>> {
    let marker = format!("{TOKEN_VARIABLE}={token}");
    let processes = list()?;
    let access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ | PROCESS_TERMINATE;
    let mut owned: Vec<i32> = Vec::new();
    let mut starts: HashMap<i32, u64> = HashMap::new();
    for process in &processes {
        if process.pid == std::process::id() as i32 {
            continue;
        }
        let Some(handle) = Process::open(process.pid, access) else { continue };
        if !handle.running() {
            continue;
        }
        if environment(&handle).is_some_and(|entries| entries.iter().any(|entry| same_entry(entry, &marker))) {
            owned.push(process.pid);
            if let Some(start) = handle.started() {
                starts.insert(process.pid, start);
            }
        }
    }
    // The processes they started, and the ones those started, that the worker may end.
    let mut seen: HashSet<i32> = owned.iter().copied().collect();
    let mut frontier = owned.clone();
    while let Some(parent) = frontier.pop() {
        let Some(parent_start) = starts.get(&parent).copied() else { continue };
        let children: Vec<i32> =
            processes.iter().filter(|process| process.parent == parent && !seen.contains(&process.pid)).map(|process| process.pid).collect();
        for child in children {
            let Some(handle) = Process::open(child, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE) else { continue };
            let Some(start) = handle.started() else { continue };
            if !handle.running() || start < parent_start || handle.parent() != Some(parent) {
                continue;
            }
            seen.insert(child);
            starts.insert(child, start);
            owned.push(child);
            frontier.push(child);
        }
    }
    Some(owned)
}

#[cfg(test)]
mod tests {
    use super::{Process, filetime_micros, parse_environment, same_entry};
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION;

    #[test]
    fn reads_the_parent_a_process_records_for_itself() {
        let mut child = std::process::Command::new("cmd.exe").args(["/d", "/c", "ping -n 3 127.0.0.1 >nul"]).spawn().expect("cmd starts");
        let process = Process::open(child.id() as i32, PROCESS_QUERY_LIMITED_INFORMATION).expect("the child opens");
        let parent = process.parent();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(parent, Some(std::process::id() as i32));
    }

    #[test]
    fn reads_an_environment_block_up_to_its_empty_entry() {
        let block: Vec<u16> = "A=1\0Path=C:\\x\0\0junk\0".encode_utf16().collect();
        assert_eq!(parse_environment(&block), ["A=1", "Path=C:\\x"]);
        assert!(parse_environment(&[0, 0]).is_empty());
    }

    #[test]
    fn matches_a_token_by_its_name_in_any_case_and_its_value_exactly() {
        assert!(same_entry("e2e_desktop_launch=abc", "E2E_DESKTOP_LAUNCH=abc"));
        assert!(!same_entry("E2E_DESKTOP_LAUNCH=abcd", "E2E_DESKTOP_LAUNCH=abc"));
        assert!(!same_entry("E2E_DESKTOP_LAUNCH=ABC", "E2E_DESKTOP_LAUNCH=abc"));
        assert!(!same_entry("=C:=C:\\", "E2E_DESKTOP_LAUNCH=abc"));
    }

    #[test]
    fn counts_a_start_time_from_the_unix_epoch() {
        // 2026-01-01T00:00:00Z.
        let ticks: u64 = (1_767_225_600 + 11_644_473_600) * 10_000_000;
        let time = FILETIME { dwLowDateTime: ticks as u32, dwHighDateTime: (ticks >> 32) as u32 };
        assert_eq!(filetime_micros(time), Some(1_767_225_600_000_000));
    }
}
