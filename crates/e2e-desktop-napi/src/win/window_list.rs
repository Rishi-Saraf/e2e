//! The windows of one process: its top-level windows in z-order, each with
//! its title, focus, and frame. A menu, a drop-down list, or a tooltip the
//! app shows is a top-level popup of its own on Windows; it is no window of
//! the list, and a snapshot reads it over the window it belongs to
//! (`popups`).

use super::from_wide;
use crate::failure::{Failure, Outcome, codes};
use serde::Serialize;
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GA_PARENT, GA_ROOT, GA_ROOTOWNER, GUITHREADINFO, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetAncestor, GetClassNameW, GetForegroundWindow,
    GetGUIThreadInfo, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow,
    IsWindowVisible, WS_CAPTION, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW, WS_POPUP,
};
use windows::core::BOOL;

/// A rectangle in screen pixels, top-left origin.
#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn from_rect(rect: RECT) -> Self {
        Rect { x: f64::from(rect.left), y: f64::from(rect.top), width: f64::from(rect.right - rect.left), height: f64::from(rect.bottom - rect.top) }
    }

    pub fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }
}

/// One window of the app, as `listWindows` answers.
#[derive(Serialize)]
pub struct WindowInfo {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The app's active window: the one its keyboard input goes to, which it keeps while the app is in the background.
    pub is_focused: bool,
    /// The app's first window that no other window owns, which stands for the app while none is active.
    pub is_main: bool,
    pub visible: bool,
    pub accessible: bool,
    pub minimized: bool,
    pub pid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Rect>,
}

/// A window's id as the engine names it: its handle, which Windows keeps to 32 bits on every architecture.
pub fn id_of(hwnd: HWND) -> u32 {
    hwnd.0 as usize as u32
}

/// The handle an id names.
pub fn handle(id: u32) -> HWND {
    HWND(id as usize as *mut _)
}

/// The process that owns a window.
pub fn owner_pid(hwnd: HWND) -> i32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid as i32
}

/// The thread that owns a window.
pub fn owner_thread(hwnd: HWND) -> u32 {
    unsafe { GetWindowThreadProcessId(hwnd, None) }
}

pub fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) };
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

pub fn title(hwnd: HWND) -> Option<String> {
    let length = unsafe { GetWindowTextLengthW(hwnd) };
    if length <= 0 {
        return None;
    }
    let mut buffer = vec![0u16; length as usize + 1];
    let read = unsafe { GetWindowTextW(hwnd, &mut buffer) };
    let text = from_wide(&buffer[..read.max(0) as usize]);
    (!text.is_empty()).then_some(text)
}

/// The window's frame as it shows on screen: without the invisible resize borders Windows 10 and later draw around a
/// window, which a capture of the window leaves out too.
pub fn frame(hwnd: HWND) -> Option<Rect> {
    let mut rect = RECT::default();
    let shown = unsafe { DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, (&mut rect as *mut RECT).cast(), size_of::<RECT>() as u32) };
    if shown.is_err() || rect.right <= rect.left {
        unsafe { GetWindowRect(hwnd, &mut rect) }.ok()?;
    }
    Some(Rect::from_rect(rect))
}

/// Whether the desktop window manager hides the window: one on another virtual desktop, or a packaged app's window
/// that is not shown yet.
fn cloaked(hwnd: HWND) -> bool {
    let mut value = 0u32;
    let read = unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut value as *mut u32).cast(), size_of::<u32>() as u32) };
    read.is_ok() && value != 0
}

fn style(hwnd: HWND) -> u32 {
    unsafe { GetWindowLongW(hwnd, GWL_STYLE) as u32 }
}

fn ex_style(hwnd: HWND) -> u32 {
    unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 }
}

/// Classes of the popups Windows itself draws for an app: a menu, a combo box's drop-down list, a tooltip.
const POPUP_CLASSES: [&str; 4] = ["#32768", "ComboLBox", "tooltips_class32", "SysShadow"];

/// Whether a top-level window is a transient popup of the app (a menu, a drop-down, a tooltip) rather than a window of
/// its own: a popup with no title bar that another window owns or that stays off the taskbar.
pub fn transient(hwnd: HWND) -> bool {
    if POPUP_CLASSES.contains(&class_name(hwnd).as_str()) {
        return true;
    }
    let style = style(hwnd);
    let ex_style = ex_style(hwnd);
    let popup = style & WS_POPUP.0 != 0 && style & WS_CAPTION.0 != WS_CAPTION.0;
    let owned = !unsafe { GetWindow(hwnd, GW_OWNER) }.unwrap_or_default().is_invalid();
    popup && ex_style & WS_EX_APPWINDOW.0 == 0 && (owned || ex_style & WS_EX_TOOLWINDOW.0 != 0)
}

/// Every top-level window of `pid`, front to back.
fn top_level(pid: i32) -> Vec<HWND> {
    struct Search {
        pid: i32,
        found: Vec<HWND>,
    }
    unsafe extern "system" fn each(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let search = unsafe { &mut *(lparam.0 as *mut Search) };
        if owner_pid(hwnd) == search.pid {
            search.found.push(hwnd);
        }
        true.into()
    }
    let mut search = Search { pid, found: Vec::new() };
    unsafe {
        let _ = EnumWindows(Some(each), LPARAM(&mut search as *mut Search as isize));
    }
    search.found
}

/// Whether a top-level window is one of the app's windows the list holds: shown or minimized, not hidden by the window
/// manager, with an area, and no transient popup.
fn listed(hwnd: HWND) -> bool {
    let minimized = unsafe { IsIconic(hwnd) }.as_bool();
    if !(unsafe { IsWindowVisible(hwnd) }.as_bool() || minimized) || cloaked(hwnd) || transient(hwnd) {
        return false;
    }
    minimized || frame(hwnd).is_some_and(|rect| rect.width >= 1.0 && rect.height >= 1.0)
}

/// The window a thread's keyboard input goes to, which Windows keeps for the thread while its app is in the background.
pub fn active_window(thread: u32) -> Option<HWND> {
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    unsafe { GetGUIThreadInfo(thread, &mut info) }.ok()?;
    (!info.hwndActive.is_invalid()).then_some(info.hwndActive)
}

/// The control of a thread that holds its keyboard focus, which Windows keeps while its app is in the background.
pub fn focus_window(thread: u32) -> Option<HWND> {
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    unsafe { GetGUIThreadInfo(thread, &mut info) }.ok()?;
    (!info.hwndFocus.is_invalid()).then_some(info.hwndFocus)
}

/// The top-level window a window is part of.
pub fn root(hwnd: HWND) -> HWND {
    unsafe { GetAncestor(hwnd, GA_ROOT) }
}

/// Whether a window takes the user's input. Windows gives none to a disabled window or to any window inside one, as a
/// window is while a dialog is open over it; the controls in it still read as enabled themselves.
pub fn takes_input(hwnd: HWND) -> bool {
    let top = root(hwnd);
    let mut window = hwnd;
    loop {
        if !unsafe { IsWindowEnabled(window) }.as_bool() {
            return false;
        }
        if window == top {
            return true;
        }
        window = unsafe { GetAncestor(window, GA_PARENT) };
    }
}

/// The window that owns a popup, followed to the window no other owns.
pub fn root_owner(hwnd: HWND) -> HWND {
    unsafe { GetAncestor(hwnd, GA_ROOTOWNER) }
}

pub fn foreground() -> Option<HWND> {
    let hwnd = unsafe { GetForegroundWindow() };
    (!hwnd.is_invalid()).then_some(hwnd)
}

/// The windows of one process, front to back.
pub fn list(pid: i32) -> Outcome<Vec<WindowInfo>> {
    if !super::process::alive(pid) {
        return Err(Failure::refused(codes::APP_NOT_FOUND, format!("no process {pid} is running")));
    }
    let windows: Vec<HWND> = top_level(pid).into_iter().filter(|hwnd| listed(*hwnd)).collect();
    let foreground = foreground();
    let mut main_taken = false;
    let mut out = Vec::with_capacity(windows.len());
    for hwnd in windows {
        let active = active_window(owner_thread(hwnd));
        let minimized = unsafe { IsIconic(hwnd) }.as_bool();
        let owned = !unsafe { GetWindow(hwnd, GW_OWNER) }.unwrap_or_default().is_invalid();
        let is_main = !owned && !main_taken;
        main_taken |= is_main;
        out.push(WindowInfo {
            id: id_of(hwnd).to_string(),
            title: title(hwnd),
            is_focused: active == Some(hwnd) || foreground == Some(hwnd),
            is_main,
            visible: !minimized && unsafe { IsWindowVisible(hwnd) }.as_bool(),
            accessible: true,
            minimized,
            pid,
            bounds: frame(hwnd),
        });
    }
    Ok(out)
}

/// The handle of a window of `pid` by its id, while it stays open.
pub fn find(pid: i32, id: u32) -> Outcome<HWND> {
    let hwnd = handle(id);
    if id != 0 && unsafe { IsWindow(Some(hwnd)) }.as_bool() && owner_pid(hwnd) == pid {
        return Ok(hwnd);
    }
    if !super::process::alive(pid) {
        return Err(Failure::refused(codes::APP_NOT_FOUND, format!("no process {pid} is running")));
    }
    Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("the app has no window {id}")))
}

/// Whether a window of `pid` is gone: destroyed, hidden for good, or its app quit.
pub fn closed(pid: i32, id: u32) -> bool {
    let hwnd = handle(id);
    !super::process::alive(pid) || !unsafe { IsWindow(Some(hwnd)) }.as_bool() || owner_pid(hwnd) != pid || !listed(hwnd)
}

/// Whether a point lies inside a rectangle.
fn contains(rect: Rect, (x, y): (f64, f64)) -> bool {
    x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height
}

/// The window of the app a popup shows over, among `windows` (front to back). Its owner when the popup shows over it;
/// else the frontmost window it shows over, as a framework that owns every popup by the app's active window (Windows
/// Forms) shows a context menu over another window; else, over none, its owner or its thread's active window. A
/// popup's top-left corner is where it was opened (a context menu's click, the bottom of a drop-down's box), and its
/// center stands in for a popup moved to fit the screen.
fn popup_home(popup: HWND, windows: &[HWND]) -> Option<HWND> {
    let owner = Some(root_owner(popup)).filter(|owner| *owner != popup && windows.contains(owner));
    let rect = frame(popup)?;
    let anchors = [(rect.x + 1.0, rect.y + 1.0), rect.center()];
    let over = |window: &HWND| frame(*window).is_some_and(|shown| anchors.iter().any(|anchor| contains(shown, *anchor)));
    if let Some(owner) = owner.filter(over) {
        return Some(owner);
    }
    if let Some(front) = windows.iter().find(|window| over(window)) {
        return Some(*front);
    }
    owner.or_else(|| active_window(owner_thread(popup)).filter(|active| windows.contains(active)))
}

/// Whether a transient popup shows over `window`, as a snapshot assigns it (`popups`): it is read as part of that
/// window and of no other.
pub fn popup_of(popup: HWND, window: HWND) -> bool {
    transient(popup) && popups(owner_pid(popup), window).contains(&popup)
}

/// The transient popups of `pid` on screen that show over `window`: the menus, drop-down lists, and tooltips it shows,
/// front to back. A shadow Windows draws under a menu is no popup of its own.
pub fn popups(pid: i32, window: HWND) -> Vec<HWND> {
    let all = top_level(pid);
    let windows: Vec<HWND> = all.iter().copied().filter(|hwnd| listed(*hwnd)).collect();
    all.into_iter()
        .filter(|hwnd| *hwnd != window && unsafe { IsWindowVisible(*hwnd) }.as_bool() && transient(*hwnd) && !cloaked(*hwnd))
        .filter(|hwnd| class_name(*hwnd) != "SysShadow")
        .filter(|hwnd| frame(*hwnd).is_some_and(|rect| rect.width >= 1.0 && rect.height >= 1.0))
        .filter(|hwnd| popup_home(*hwnd, &windows) == Some(window))
        .collect()
}
