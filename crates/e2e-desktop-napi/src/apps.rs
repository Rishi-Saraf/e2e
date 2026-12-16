//! Discovering installed and running macOS apps, resolving localized display
//! names (with NFC normalization and case-insensitive matching), and ranking
//! close-match suggestions when no app matches.

use crate::failure::{Failure, Outcome, codes};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
use objc2_foundation::{NSArray, NSBundle, NSDictionary, NSFileManager, NSLocale, NSString, NSURL};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Maximum number of close-match suggestions included in an `APP_NOT_FOUND` message.
const MAX_SUGGESTIONS: usize = 5;

/// An installed or running macOS app returned by `list_apps`.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredApp {
    pub bundle_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub localized_name: Option<String>,
    pub app_path: String,
    pub running: bool,
}

/// Internal discovery record carrying all known aliases used during name resolution.
#[derive(Clone, Debug)]
struct AppEntry {
    app: DiscoveredApp,
    aliases: Vec<String>,
}

/// Normalizes a string to Unicode NFC using Foundation's canonical composition,
/// so NFD filesystem or Finder strings match NFC user input.
pub fn nfc(text: &str) -> String {
    if text.is_ascii() {
        return text.to_owned();
    }
    NSString::from_str(text).precomposedStringWithCanonicalMapping().to_string()
}

/// Strips a single trailing `.app` suffix (case-insensitively) without slicing inside a UTF-8 char.
fn strip_app_suffix(text: &str) -> &str {
    let bytes = text.as_bytes();
    if bytes.len() >= 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".app") { &text[..text.len() - 4] } else { text }
}

/// Applies Unicode case folding (`ß` -> `ss`, final sigma `ς` -> `σ`) after lowercasing.
fn case_fold(text: &str) -> String {
    let lower = text.to_lowercase();
    if !lower.contains(['ß', 'ς']) {
        return lower;
    }
    lower.replace('ß', "ss").replace('ς', "σ")
}

/// Normalizes a display name preserving literal whitespace (only NFC, `.app` strip, trim, and lowercase),
/// so exact filename matching prefers literal spacing (e.g. `"Foo Bar"` over `"Foo  Bar"`).
fn literal_name_key(text: &str) -> String {
    strip_app_suffix(nfc(text).trim()).to_lowercase()
}

/// Normalizes a display name for case-insensitive, NFC-aware, whitespace-folded comparison
/// (folding typographic spaces such as `U+00A0` NBSP into ordinary ASCII spaces).
fn normalize_name_key(text: &str) -> String {
    let composed = nfc(text);
    let stripped = strip_app_suffix(composed.trim());
    let folded_ws: String = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    case_fold(&folded_ws)
}

/// Normalizes a bundle identifier for case-insensitive comparison.
fn normalize_id_key(text: &str) -> String {
    case_fold(nfc(text).trim())
}

/// Standard macOS folders where installed `.app` bundles live, in priority order.
fn app_folders() -> Vec<PathBuf> {
    let mut folders = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/Applications/Utilities"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        folders.push(PathBuf::from(home).join("Applications"));
    }
    folders.push(PathBuf::from("/System/Library/CoreServices/Applications"));
    folders
}

/// Whether a directory entry name ends with `.app` (case-insensitively).
fn is_app_bundle_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".app")
}

/// Bundle paths partitioned into top-level application folders and nested subfolders
/// (`vendor` directories and `Contents/Applications` inside top-level `.app` bundles).
struct CollectedBundles {
    top_level: Vec<PathBuf>,
    nested: Vec<PathBuf>,
}

/// Collects `.app` bundle paths from `roots` in two phases:
/// 1. All top-level bundles across every root in folder-priority order, so a vendor subfolder
///    under `/Applications` never shadows a standard top-level app in `/System/Applications`.
/// 2. One level of non-hidden vendor subdirectories and `Contents/Applications` inside
///    top-level app bundles (such as Xcode's Instruments and Accessibility Inspector).
fn collect_bundle_paths_in(roots: &[PathBuf]) -> CollectedBundles {
    let root_set: HashSet<PathBuf> = roots.iter().cloned().collect();
    let mut top_level_bundles = Vec::new();
    let mut nested_bundles = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut nested_dirs: Vec<PathBuf> = Vec::new();

    // Phase 1: top-level bundles in every root.
    for folder in roots {
        let Ok(entries) = std::fs::read_dir(folder) else { continue };
        let mut top_level = Vec::new();
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            if name.starts_with('.') {
                continue;
            }
            if is_app_bundle_name(&name) {
                top_level.push((name.to_lowercase(), path));
            } else if !root_set.contains(&path) && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                subdirs.push((name.to_lowercase(), path));
            }
        }
        top_level.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
        for (_, path) in top_level {
            let bundled_apps = path.join("Contents/Applications");
            if bundled_apps.is_dir() {
                nested_dirs.push(bundled_apps);
            }
            if path.join("Contents/Info.plist").exists() && seen_paths.insert(path.clone()) {
                top_level_bundles.push(path);
            }
        }

        subdirs.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
        for (_, subdir) in subdirs {
            nested_dirs.push(subdir);
        }
    }

    // Phase 2: vendor subfolders and `Contents/Applications` inside top-level bundles.
    for subdir in nested_dirs {
        let Ok(children) = std::fs::read_dir(&subdir) else { continue };
        let mut nested = Vec::new();
        for child in children.flatten() {
            let name = child.file_name();
            let name_str = name.to_string_lossy();
            if is_app_bundle_name(&name_str) {
                nested.push((name_str.to_lowercase(), child.path()));
            }
        }
        nested.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));
        for (_, path) in nested {
            if path.join("Contents/Info.plist").exists() && seen_paths.insert(path.clone()) {
                nested_bundles.push(path);
            }
        }
    }

    CollectedBundles { top_level: top_level_bundles, nested: nested_bundles }
}

/// Finds a bundle by `.app` filename stem, preferring a literal NFC case-insensitive match
/// before falling back to whitespace- and Unicode-case-folded matching.
fn find_bundle_by_filename<'a>(bundles: &'a [PathBuf], literal_wanted: &str, folded_wanted: &str) -> Option<&'a PathBuf> {
    if let Some(found) = bundles.iter().find(|path| path.file_stem().is_some_and(|stem| literal_name_key(&stem.to_string_lossy()) == literal_wanted)) {
        return Some(found);
    }
    bundles.iter().find(|path| path.file_stem().is_some_and(|stem| normalize_name_key(&stem.to_string_lossy()) == folded_wanted))
}

/// Reads a string value from an `NSDictionary` by key, returning `None` when absent or empty.
fn dict_string(dict: &NSDictionary<NSString, AnyObject>, key: &str) -> Option<String> {
    let value = dict.objectForKey(&NSString::from_str(key))?;
    let string = value.downcast::<NSString>().ok()?;
    let text = nfc(&string.to_string());
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Loads a plist dictionary from disk using Foundation (handles XML, binary plists, `.strings`, and `.loctable`).
fn load_plist_dict(path: &Path) -> Option<Retained<NSDictionary<NSString, AnyObject>>> {
    let path_str = path.to_string_lossy();
    unsafe { objc2::msg_send![objc2::class!(NSDictionary), dictionaryWithContentsOfFile: &*NSString::from_str(&path_str)] }
}

/// Adds `candidate` to `aliases` if non-empty and not already represented (by normalized name key).
fn push_alias(aliases: &mut Vec<String>, candidate: &str) {
    let normalized = nfc(candidate);
    let trimmed = strip_app_suffix(normalized.trim()).trim();
    if trimmed.is_empty() {
        return;
    }
    let key = normalize_name_key(trimmed);
    if !aliases.iter().any(|existing| normalize_name_key(existing) == key) {
        aliases.push(trimmed.to_owned());
    }
}

/// Extracts `CFBundleDisplayName` and `CFBundleName` from a localization dictionary.
fn localized_names_from_dict(dict: &NSDictionary<NSString, AnyObject>) -> (Option<String>, Option<String>) {
    (dict_string(dict, "CFBundleDisplayName"), dict_string(dict, "CFBundleName"))
}

/// Candidate locale keys to probe in `InfoPlist.loctable` and `<locale>.lproj/InfoPlist.strings`
/// for a BCP-47 language identifier (for example `"ko-KR"` -> `["ko-KR", "ko_KR", "ko"]`,
/// `"zh-Hans-CN"` -> `["zh-Hans-CN", "zh_CN", "zh-Hans", "zh_Hans", "zh"]`).
fn locale_candidates(language: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |value: String| {
        if !value.is_empty() && !out.contains(&value) {
            out.push(value);
        }
    };
    let trimmed = language.trim();
    if trimmed.is_empty() {
        return out;
    }
    push(trimmed.to_owned());
    push(trimmed.replace('-', "_"));
    let parts: Vec<&str> = trimmed.split(['-', '_']).filter(|part| !part.is_empty()).collect();
    if parts.len() >= 3 {
        // e.g. `zh-Hans-CN` -> `zh_CN`, `zh-Hans`, `zh_Hans`, `zh`
        push(format!("{}_{}", parts[0], parts[parts.len() - 1]));
        push(format!("{}-{}", parts[0], parts[1]));
        push(format!("{}_{}", parts[0], parts[1]));
    }
    if parts.len() >= 2 {
        push(format!("{}_{}", parts[0], parts[1]));
        push(format!("{}-{}", parts[0], parts[1]));
    }
    if let Some(base) = parts.first() {
        push((*base).to_owned());
    }
    out
}

/// Reads the localized `CFBundleDisplayName` / `CFBundleName` of a bundle for the user's
/// preferred macOS UI languages (`NSLocale.preferredLanguages`).
///
/// A non-bundled CLI process like `node` has no `.lproj` localizations of its own, so
/// `NSFileManager.displayNameAtPath:` and `NSBundle.localizedInfoDictionary` often fall back
/// to English even when macOS runs in Korean or Japanese. Probing the bundle's own
/// `InfoPlist.loctable` and `<locale>.lproj/InfoPlist.strings` using the user's preferred
/// languages gives the actual localized Finder/Dock display name.
fn preferred_bundle_localized_names(
    path: &Path,
    bundle: Option<&NSBundle>,
    preferred_languages: &NSArray<NSString>,
    preferred_locale_keys: &[String],
) -> (Option<String>, Option<String>) {
    let resources = path.join("Contents/Resources");

    // Combine NSBundle's own matched localizations with direct BCP-47 fallback keys.
    let mut keys: Vec<String> = Vec::new();
    if let Some(bundle) = bundle {
        let available = bundle.localizations();
        if !available.is_empty() {
            let matched = NSBundle::preferredLocalizationsFromArray_forPreferences(&available, Some(preferred_languages));
            for loc in matched.iter() {
                for key in locale_candidates(&loc.to_string()) {
                    if !keys.contains(&key) {
                        keys.push(key);
                    }
                }
            }
        }
    }
    for key in preferred_locale_keys {
        if !keys.contains(key) {
            keys.push(key.clone());
        }
    }

    // 1. Modern macOS system apps store InfoPlist localizations in `InfoPlist.loctable`.
    let loctable_path = resources.join("InfoPlist.loctable");
    if loctable_path.exists()
        && let Some(loctable) = load_plist_dict(&loctable_path)
    {
        for key in &keys {
            let Some(value) = loctable.objectForKey(&NSString::from_str(key)) else { continue };
            let Ok(locale_dict) = value.downcast::<NSDictionary>() else { continue };
            // SAFETY: `InfoPlist.loctable` locale entries map NSString keys to plist values.
            let typed: &NSDictionary<NSString, AnyObject> = unsafe { &*(Retained::as_ptr(&locale_dict).cast()) };
            let (display, name) = localized_names_from_dict(typed);
            if display.is_some() || name.is_some() {
                return (display, name);
            }
        }
    }

    // 2. Classic `.lproj/InfoPlist.strings` localization bundles.
    for key in &keys {
        let strings_path = resources.join(format!("{key}.lproj")).join("InfoPlist.strings");
        if strings_path.exists()
            && let Some(dict) = load_plist_dict(&strings_path)
        {
            let (display, name) = localized_names_from_dict(&dict);
            if display.is_some() || name.is_some() {
                return (display, name);
            }
        }
    }

    (None, None)
}

/// Reads bundle metadata and current-locale display names for a `.app` bundle on disk.
fn read_bundle_entry(path: &Path, file_manager: &NSFileManager, preferred_languages: &NSArray<NSString>, preferred_locale_keys: &[String]) -> Option<AppEntry> {
    let plist = load_plist_dict(&path.join("Contents/Info.plist"))?;
    let bundle_id = dict_string(&plist, "CFBundleIdentifier")?;
    let info_display = dict_string(&plist, "CFBundleDisplayName");
    let info_name = dict_string(&plist, "CFBundleName");
    let file_stem = path.file_stem().map(|stem| nfc(&stem.to_string_lossy())).filter(|stem| !stem.trim().is_empty());

    let canonical_name = info_display.clone().or_else(|| info_name.clone()).or_else(|| file_stem.clone())?;

    let app_path = path.to_string_lossy().into_owned();
    let ns_path = NSString::from_str(&app_path);

    let fs_display = {
        let raw = nfc(&file_manager.displayNameAtPath(&ns_path).to_string());
        let cleaned = strip_app_suffix(raw.trim()).trim().to_owned();
        (!cleaned.is_empty()).then_some(cleaned)
    };

    let bundle = NSBundle::bundleWithPath(&ns_path);
    let (bundle_loc_display, bundle_loc_name) = match bundle.as_ref().and_then(|b| b.localizedInfoDictionary()) {
        Some(localized) => localized_names_from_dict(&localized),
        None => (None, None),
    };
    let (pref_loc_display, pref_loc_name) = preferred_bundle_localized_names(path, bundle.as_deref(), preferred_languages, preferred_locale_keys);

    // `NSFileManager.displayNameAtPath:` falls back to the raw filename when a bundle has no
    // localization; treat it as localized only when it differs from the on-disk filename.
    let file_stem_key = file_stem.as_deref().map(normalize_name_key);
    let localized_fs_display = fs_display.as_ref().filter(|display| file_stem_key.as_deref() != Some(normalize_name_key(display).as_str()));

    // Select the authoritative host-locale display name first, then report it only when it differs
    // from the canonical name so a matching CFBundleDisplayName never falls back to a short CFBundleName.
    let canonical_key = normalize_name_key(&canonical_name);
    let preferred_localized =
        pref_loc_display.as_ref().or(pref_loc_name.as_ref()).or(localized_fs_display).or(bundle_loc_display.as_ref()).or(bundle_loc_name.as_ref());
    let localized_name = preferred_localized.filter(|candidate| normalize_name_key(candidate) != canonical_key).cloned();

    let mut aliases = Vec::new();
    push_alias(&mut aliases, &canonical_name);
    if let Some(ref localized) = localized_name {
        push_alias(&mut aliases, localized);
    }
    for candidate in
        [info_display, info_name, file_stem, pref_loc_display, pref_loc_name, fs_display, bundle_loc_display, bundle_loc_name].into_iter().flatten()
    {
        push_alias(&mut aliases, &candidate);
    }

    Some(AppEntry { app: DiscoveredApp { bundle_id, name: canonical_name, localized_name, app_path, running: false }, aliases })
}

/// Whether a running `Accessory` (menu bar / `LSUIElement`) app lives at a standalone `.app`
/// bundle outside macOS system/framework helper locations, so user and project-built menu-bar
/// apps appear in discovery without pulling in system background daemons or nested login items.
fn is_standalone_running_accessory(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    if !is_app_bundle_name(name) || !path.join("Contents/Info.plist").exists() {
        return false;
    }
    let path_str = path.to_string_lossy();
    for prefix in ["/System/Library/", "/usr/", "/Library/Apple/", "/Library/PrivateFrameworks/", "/Library/Application Support/"] {
        if path_str.starts_with(prefix) {
            return false;
        }
    }
    for ancestor in path.parent().into_iter().flat_map(Path::ancestors) {
        let Some(component) = ancestor.file_name().and_then(|value| value.to_str()) else { continue };
        let lower = component.to_lowercase();
        if lower.ends_with(".app")
            || lower.ends_with(".framework")
            || lower.ends_with(".xpc")
            || lower.ends_with(".appex")
            || lower.ends_with(".plugin")
            || lower.ends_with(".bundle")
            || matches!(lower.as_str(), "loginitems" | "xpcservices" | "helpers" | "plugins" | "frameworks")
        {
            return false;
        }
    }
    true
}

/// Enumerates live macOS GUI applications freshly via `proc_listallpids` and
/// `NSRunningApplication::runningApplicationWithProcessIdentifier`.
///
/// Unlike `NSWorkspace::sharedWorkspace().runningApplications()`, this does not
/// depend on the main `NSRunLoop` running to stay fresh in a long-lived CLI or
/// Node.js process.
fn running_applications_fresh() -> Vec<Retained<NSRunningApplication>> {
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return Vec::new();
    }
    let mut pids = vec![0i32; count as usize + 64];
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr() as *mut libc::c_void, (pids.len() * std::mem::size_of::<i32>()) as i32) };
    if filled <= 0 {
        return Vec::new();
    }
    pids.truncate((filled as usize).min(pids.len()));

    let mut apps = Vec::new();
    let mut seen_pids = HashSet::new();
    for pid in pids {
        if pid <= 0 || !seen_pids.insert(pid) {
            continue;
        }
        let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else { continue };
        if app.isTerminated() {
            continue;
        }
        if app.activationPolicy() == NSApplicationActivationPolicy::Prohibited {
            continue;
        }
        apps.push(app);
    }
    apps
}

/// Discovers installed apps from `roots` (in folder-priority order) plus live running GUI apps.
/// When `deduplicate_by_id` is true, keeps the first installed bundle per bundle identifier.
fn discover_entries_in(roots: &[PathBuf], deduplicate_by_id: bool, include_running: bool) -> Vec<AppEntry> {
    let file_manager = NSFileManager::defaultManager();
    let preferred_languages = NSLocale::preferredLanguages();
    let mut preferred_locale_keys = Vec::new();
    for language in preferred_languages.iter() {
        for key in locale_candidates(&language.to_string()) {
            if !preferred_locale_keys.contains(&key) {
                preferred_locale_keys.push(key);
            }
        }
    }
    let mut entries: Vec<AppEntry> = Vec::new();
    let mut indices_by_id: HashMap<String, Vec<usize>> = HashMap::new();

    let collected = collect_bundle_paths_in(roots);
    for bundle_path in collected.top_level.into_iter().chain(collected.nested) {
        let Some(entry) = read_bundle_entry(&bundle_path, &file_manager, &preferred_languages, &preferred_locale_keys) else { continue };
        let key = normalize_id_key(&entry.app.bundle_id);
        if deduplicate_by_id && indices_by_id.contains_key(&key) {
            continue;
        }
        let idx = entries.len();
        indices_by_id.entry(key).or_default().push(idx);
        entries.push(entry);
    }

    if include_running {
        for running_app in running_applications_fresh() {
            let policy = running_app.activationPolicy();
            let Some(bundle_id) = running_app.bundleIdentifier().map(|id| id.to_string()).filter(|id| !id.is_empty()) else {
                continue;
            };
            let running_localized = running_app.localizedName().map(|name| nfc(&name.to_string())).filter(|name| !name.trim().is_empty());
            let id_key = normalize_id_key(&bundle_id);

            if let Some(indices) = indices_by_id.get(&id_key) {
                for &idx in indices {
                    let entry = &mut entries[idx];
                    entry.app.running = true;
                    if let Some(ref localized) = running_localized {
                        push_alias(&mut entry.aliases, localized);
                        if entry.app.localized_name.is_none() && normalize_name_key(localized) != normalize_name_key(&entry.app.name) {
                            entry.app.localized_name = Some(localized.clone());
                        }
                    }
                }
                continue;
            }

            let Some(bundle_path) = running_app.bundleURL().and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string())) else {
                continue;
            };
            // Include running Regular apps with an existing bundle and standalone Accessory
            // menu-bar apps (e.g. project builds), skipping deleted bundles and system agents.
            let allowed = match policy {
                NSApplicationActivationPolicy::Regular => bundle_path.join("Contents/Info.plist").exists(),
                NSApplicationActivationPolicy::Accessory => is_standalone_running_accessory(&bundle_path),
                _ => false,
            };
            if !allowed {
                continue;
            }
            let Some(mut entry) = read_bundle_entry(&bundle_path, &file_manager, &preferred_languages, &preferred_locale_keys) else {
                continue;
            };
            entry.app.running = true;
            if let Some(ref localized) = running_localized {
                push_alias(&mut entry.aliases, localized);
                if entry.app.localized_name.is_none() && normalize_name_key(localized) != normalize_name_key(&entry.app.name) {
                    entry.app.localized_name = Some(localized.clone());
                }
            }
            let idx = entries.len();
            indices_by_id.entry(id_key).or_default().push(idx);
            entries.push(entry);
        }
    }

    entries
}

/// Lists installed and running desktop apps on this Mac, sorted running-first and alphabetically.
pub fn list_apps() -> Outcome<Vec<DiscoveredApp>> {
    let mut apps: Vec<DiscoveredApp> = discover_entries_in(&app_folders(), true, true).into_iter().map(|entry| entry.app).collect();
    apps.sort_by(|left, right| {
        let left_label = left.localized_name.as_deref().unwrap_or(&left.name).to_lowercase();
        let right_label = right.localized_name.as_deref().unwrap_or(&right.name).to_lowercase();
        (!left.running)
            .cmp(&(!right.running))
            .then_with(|| left_label.cmp(&right_label))
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
            .then_with(|| left.bundle_id.to_lowercase().cmp(&right.bundle_id.to_lowercase()))
    });
    Ok(apps)
}

/// Matches `target` against discovered apps in strict precedence order:
/// 1. exact bundle ID,
/// 2. exact canonical `name`,
/// 3. exact host-locale `localized_name`,
/// 4. remaining metadata aliases.
fn match_entry<'a>(target: &str, entries: &'a [AppEntry]) -> Option<&'a AppEntry> {
    let id_key = normalize_id_key(target);
    if id_key.is_empty() {
        return None;
    }
    if let Some(entry) = entries.iter().find(|entry| normalize_id_key(&entry.app.bundle_id) == id_key) {
        return Some(entry);
    }
    let name_key = normalize_name_key(target);
    if name_key.is_empty() {
        return None;
    }
    if let Some(entry) = entries.iter().find(|entry| normalize_name_key(&entry.app.name) == name_key) {
        return Some(entry);
    }
    if let Some(entry) = entries.iter().find(|entry| entry.app.localized_name.as_deref().is_some_and(|loc| normalize_name_key(loc) == name_key)) {
        return Some(entry);
    }
    entries.iter().find(|entry| entry.aliases.iter().any(|alias| normalize_name_key(alias) == name_key))
}

/// Reads localized display names across all locales shipped in a bundle (`InfoPlist.loctable` and `*.lproj/InfoPlist.strings`).
/// Used only as a fallback when no primary match succeeded, so localized names work even when the host OS runs in another locale.
fn all_locale_names_of(bundle_path: &Path) -> Vec<String> {
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut record = |candidate: String| {
        let trimmed = strip_app_suffix(candidate.trim()).trim();
        if trimmed.is_empty() {
            return;
        }
        let key = normalize_name_key(trimmed);
        if seen.insert(key) {
            names.push(trimmed.to_owned());
        }
    };

    let resources = bundle_path.join("Contents/Resources");

    if let Some(loctable) = load_plist_dict(&resources.join("InfoPlist.loctable")) {
        for key in loctable.allKeys().iter() {
            let Some(value) = loctable.objectForKey(&key) else { continue };
            let Ok(locale_dict) = value.downcast::<NSDictionary>() else { continue };
            // SAFETY: `InfoPlist.loctable` locale entries map NSString keys to plist values (NSString for display/bundle names).
            let typed: &NSDictionary<NSString, AnyObject> = unsafe { &*(Retained::as_ptr(&locale_dict).cast()) };
            for field in ["CFBundleDisplayName", "CFBundleName"] {
                if let Some(name) = dict_string(typed, field) {
                    record(name);
                }
            }
        }
    }

    if let Ok(entries) = std::fs::read_dir(&resources) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            if !file_name.to_string_lossy().ends_with(".lproj") {
                continue;
            }
            let strings_path = entry.path().join("InfoPlist.strings");
            if !strings_path.exists() {
                continue;
            }
            if let Some(dict) = load_plist_dict(&strings_path) {
                for field in ["CFBundleDisplayName", "CFBundleName"] {
                    if let Some(name) = dict_string(&dict, field) {
                        record(name);
                    }
                }
            }
        }
    }

    names
}

/// Resolves an installed macOS app inside `roots` by bundle ID, exact `.app` filename,
/// LaunchServices, and canonical or localized display name.
fn resolve_installed_in(target: &str, roots: &[PathBuf], use_workspace: bool) -> Outcome<Retained<NSURL>> {
    let normalized = nfc(target);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err(Failure::refused(codes::APP_NOT_FOUND, format!("no installed app has the name or bundle id \"{target}\"")));
    }

    let workspace = use_workspace.then(NSWorkspace::sharedWorkspace);

    // 1. Fast path: exact bundle identifier lookup through LaunchServices.
    if let Some(ref ws) = workspace
        && let Some(url) = ws.URLForApplicationWithBundleIdentifier(&NSString::from_str(trimmed))
    {
        return Ok(url);
    }

    // 2. Exact `.app` filename lookup across top-level standard roots (preferring literal spacing
    // before whitespace/Unicode case folding), before LaunchServices or vendor subfolders, so
    // side-by-side and renamed builds stay directly addressable and preserve folder priority.
    let literal_wanted = literal_name_key(trimmed);
    let wanted = normalize_name_key(trimmed);
    let collected = collect_bundle_paths_in(roots);
    if !wanted.is_empty()
        && let Some(bundle_path) = find_bundle_by_filename(&collected.top_level, &literal_wanted, &wanted)
    {
        return Ok(NSURL::fileURLWithPath(&NSString::from_str(&bundle_path.to_string_lossy())));
    }

    // 3. LaunchServices name lookup catches exact-named apps outside top-level standard folders
    // (such as Finder in CoreServices, Xcode's Instruments, or project builds) before nested
    // vendor bundles, metadata aliases, or running-app entries can shadow them. Deprecated for
    // `URLForApplicationWithBundleIdentifier`, which takes no name.
    if let Some(ref ws) = workspace {
        #[allow(deprecated)]
        if let Some(path) = ws.fullPathForApplication(&NSString::from_str(trimmed))
            && Path::new(&path.to_string()).join("Contents/Info.plist").exists()
        {
            return Ok(NSURL::fileURLWithPath(&path));
        }
    }

    // 4. Exact `.app` filename lookup in nested vendor subfolders and `Contents/Applications`
    // when LaunchServices did not already resolve the name.
    if !wanted.is_empty()
        && let Some(bundle_path) = find_bundle_by_filename(&collected.nested, &literal_wanted, &wanted)
    {
        return Ok(NSURL::fileURLWithPath(&NSString::from_str(&bundle_path.to_string_lossy())));
    }

    // 5. Tiered metadata match (bundle ID -> canonical name -> host localized name -> aliases).
    let mut entries = discover_entries_in(roots, false, use_workspace);
    entries.retain(|entry| Path::new(&entry.app.app_path).join("Contents/Info.plist").exists());
    if let Some(entry) = match_entry(trimmed, &entries) {
        return Ok(NSURL::fileURLWithPath(&NSString::from_str(&entry.app.app_path)));
    }

    // 6. Fallback: match localized names from any locale table inside discovered bundles
    // (for example, `"계산기"` on an English-locale macOS host), retaining scanned names
    // so near misses in non-host locales still get close-match suggestions.
    if !wanted.is_empty() {
        for entry in &mut entries {
            let extra_names = all_locale_names_of(Path::new(&entry.app.app_path));
            if extra_names.iter().any(|name| normalize_name_key(name) == wanted) {
                return Ok(NSURL::fileURLWithPath(&NSString::from_str(&entry.app.app_path)));
            }
            if !extra_names.is_empty() {
                let mut existing: HashSet<String> = entry.aliases.iter().map(|alias| normalize_name_key(alias)).collect();
                for name in extra_names {
                    if existing.insert(normalize_name_key(&name)) {
                        entry.aliases.push(name);
                    }
                }
            }
        }
    }

    let suggestions = suggest_apps(trimmed, &entries, MAX_SUGGESTIONS);
    Err(Failure::refused(codes::APP_NOT_FOUND, not_found_message(target, &suggestions)))
}

/// Resolves an installed macOS app by bundle ID, English name, or localized display name.
/// Returns `APP_NOT_FOUND` with up to 5 close-match suggestions when nothing matches.
pub fn resolve_installed(target: &str) -> Outcome<Retained<NSURL>> {
    resolve_installed_in(target, &app_folders(), true)
}

/// Formats the `APP_NOT_FOUND` message with close-match suggestions when available.
fn not_found_message(target: &str, suggestions: &[&AppEntry]) -> String {
    if suggestions.is_empty() {
        return format!("no installed app has the name or bundle id \"{target}\"");
    }
    let formatted: Vec<String> = suggestions
        .iter()
        .map(|entry| {
            let label = entry.app.localized_name.as_deref().unwrap_or(&entry.app.name);
            format!("{label} ({})", entry.app.bundle_id)
        })
        .collect();
    format!("no installed app has the name or bundle id \"{target}\"; did you mean: {}", formatted.join(", "))
}

/// Computes the Levenshtein edit distance between two Unicode scalar slices.
fn levenshtein(left: &[char], right: &[char]) -> usize {
    if left.is_empty() {
        return right.len();
    }
    if right.is_empty() {
        return left.len();
    }
    let mut prev: Vec<usize> = (0..=right.len()).collect();
    let mut curr = vec![0usize; right.len() + 1];
    for (i, &l_ch) in left.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &r_ch) in right.iter().enumerate() {
            let cost = usize::from(l_ch != r_ch);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[right.len()]
}

/// Scores how closely `candidate` matches `query` (both already normalized and case-folded).
/// Returns `(tier, distance)` where lower is better, or `None` when not a close match.
fn match_score(query: &str, query_chars: &[char], candidate: &str) -> Option<(u8, usize)> {
    if query.is_empty() || candidate.is_empty() {
        return None;
    }
    let cand_chars: Vec<char> = candidate.chars().collect();
    if candidate.starts_with(query) {
        return Some((1, cand_chars.len().saturating_sub(query_chars.len())));
    }
    if cand_chars.len() >= 2 && cand_chars.len() * 2 >= query_chars.len() && query.starts_with(candidate) {
        return Some((2, query_chars.len().saturating_sub(cand_chars.len())));
    }
    if candidate.contains(query) {
        return Some((3, cand_chars.len().saturating_sub(query_chars.len())));
    }
    if cand_chars.len() >= 2 && cand_chars.len() * 2 >= query_chars.len() && query.contains(candidate) {
        return Some((3, query_chars.len().saturating_sub(cand_chars.len())));
    }
    if query_chars.len() < 2 || cand_chars.len() < 2 {
        return None;
    }
    let max_len = query_chars.len().max(cand_chars.len());
    let max_dist = if max_len <= 2 {
        0
    } else if max_len <= 4 {
        1
    } else if max_len <= 8 {
        2
    } else {
        (max_len / 3).min(3)
    };
    if max_dist == 0 || query_chars.len().abs_diff(cand_chars.len()) > max_dist {
        return None;
    }
    let dist = levenshtein(query_chars, &cand_chars);
    (dist <= max_dist && dist * 3 <= max_len).then_some((4, dist))
}

/// Sort key for close-match suggestions (lower sorts earlier).
#[derive(Eq, PartialEq, Ord, PartialOrd)]
struct SuggestionRank {
    tier: u8,
    distance: usize,
    not_running: bool,
    label: String,
    bundle_id: String,
}

/// Returns up to `limit` close-match app suggestions for `target`, ranked by prefix, substring, and edit similarity.
fn suggest_apps<'a>(target: &str, entries: &'a [AppEntry], limit: usize) -> Vec<&'a AppEntry> {
    let query_id = normalize_id_key(target);
    let query_name = normalize_name_key(target);
    if query_name.is_empty() && query_id.is_empty() {
        return Vec::new();
    }
    let query_name_chars: Vec<char> = query_name.chars().collect();
    let query_id_chars: Vec<char> = query_id.chars().collect();

    let mut ranked: Vec<(SuggestionRank, &'a AppEntry)> = Vec::new();

    for entry in entries {
        let mut best: Option<(u8, usize)> = None;
        let mut consider = |score: Option<(u8, usize)>| {
            if let Some(candidate) = score
                && best.is_none_or(|current| candidate < current)
            {
                best = Some(candidate);
            }
        };

        let bundle_lower = normalize_id_key(&entry.app.bundle_id);
        consider(match_score(&query_id, &query_id_chars, &bundle_lower));
        if let Some(last_segment) = bundle_lower.rsplit('.').next() {
            consider(match_score(&query_name, &query_name_chars, last_segment));
        }

        let name_lower = normalize_name_key(&entry.app.name);
        consider(match_score(&query_name, &query_name_chars, &name_lower));

        if let Some(ref localized) = entry.app.localized_name {
            let localized_lower = normalize_name_key(localized);
            consider(match_score(&query_name, &query_name_chars, &localized_lower));
        }

        for alias in &entry.aliases {
            let alias_lower = normalize_name_key(alias);
            consider(match_score(&query_name, &query_name_chars, &alias_lower));
        }

        if let Some((tier, distance)) = best {
            let label = entry.app.localized_name.as_deref().unwrap_or(&entry.app.name).to_lowercase();
            ranked.push((SuggestionRank { tier, distance, not_running: !entry.app.running, label, bundle_id: bundle_lower }, entry));
        }
    }

    ranked.sort_by(|left, right| left.0.cmp(&right.0));
    let mut seen_ids = HashSet::new();
    let mut suggestions = Vec::new();
    for (rank, entry) in ranked {
        if seen_ids.insert(rank.bundle_id) {
            suggestions.push(entry);
            if suggestions.len() >= limit {
                break;
            }
        }
    }
    suggestions
}

#[cfg(test)]
mod tests {
    use super::{
        AppEntry, DiscoveredApp, discover_entries_in, is_standalone_running_accessory, list_apps, match_entry, nfc, not_found_message, resolve_installed,
        resolve_installed_in, strip_app_suffix, suggest_apps,
    };
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn entry(bundle_id: &str, name: &str, localized_name: Option<&str>, running: bool) -> AppEntry {
        let mut aliases = vec![name.to_owned()];
        if let Some(loc) = localized_name {
            aliases.push(loc.to_owned());
        }
        AppEntry {
            app: DiscoveredApp {
                bundle_id: bundle_id.to_owned(),
                name: name.to_owned(),
                localized_name: localized_name.map(str::to_owned),
                app_path: format!("/System/Applications/{name}.app"),
                running,
            },
            aliases,
        }
    }

    fn temp_apps_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("e2e-desktop-apps-{label}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_fake_bundle(root: &Path, bundle_dir_name: &str, bundle_id: &str, bundle_name: &str, display_name: Option<&str>) -> PathBuf {
        let bundle = root.join(bundle_dir_name);
        let contents = bundle.join("Contents");
        std::fs::create_dir_all(&contents).unwrap();
        let display_xml = display_name.map(|name| format!("  <key>CFBundleDisplayName</key><string>{name}</string>\n")).unwrap_or_default();
        let plist = format!(
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
                "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n",
                "<plist version=\"1.0\"><dict>\n",
                "  <key>CFBundleIdentifier</key><string>{bundle_id}</string>\n",
                "  <key>CFBundleName</key><string>{bundle_name}</string>\n",
                "{display_xml}",
                "</dict></plist>\n",
            ),
            bundle_id = bundle_id,
            bundle_name = bundle_name,
            display_xml = display_xml,
        );
        std::fs::write(contents.join("Info.plist"), plist).unwrap();
        bundle
    }

    fn write_lproj_strings(bundle: &Path, locale: &str, display_name: &str, bundle_name: &str) {
        let lproj = bundle.join("Contents/Resources").join(format!("{locale}.lproj"));
        std::fs::create_dir_all(&lproj).unwrap();
        let strings = format!("\"CFBundleDisplayName\" = \"{display_name}\";\n\"CFBundleName\" = \"{bundle_name}\";\n");
        std::fs::write(lproj.join("InfoPlist.strings"), strings).unwrap();
    }

    #[test]
    fn normalizes_nfd_korean_and_strips_app_suffix() {
        // NFD Hangul Jamo for "계산기" -> NFC "계산기".
        let nfd_calculator = "\u{1100}\u{1168}\u{1109}\u{1161}\u{11AB}\u{1100}\u{1175}";
        assert_eq!(nfc(nfd_calculator), "계산기");
        assert_eq!(strip_app_suffix("Calculator.APP"), "Calculator");
        assert_eq!(strip_app_suffix("계산기.app"), "계산기");
        assert_eq!(strip_app_suffix("com.apple.calculator"), "com.apple.calculator");
    }

    #[test]
    fn matches_bundle_id_english_name_localized_nbsp_and_unicode_case_folding() {
        let entries = vec![
            entry("com.apple.calculator", "Calculator", Some("계산기"), false),
            entry("com.apple.systempreferences", "System Settings", Some("시스템 설정"), true),
            entry("com.apple.Notes", "Notes", Some("Σημειώσεις"), false),
            entry("com.apple.findmy", "Find My", Some("나의\u{00A0}찾기"), false),
            entry("dev.example.strasse", "Straße Test", None, false),
        ];

        assert_eq!(match_entry("com.apple.calculator", &entries).unwrap().app.bundle_id, "com.apple.calculator");
        assert_eq!(match_entry("COM.APPLE.NOTES", &entries).unwrap().app.bundle_id, "com.apple.Notes");
        assert_eq!(match_entry("calculator", &entries).unwrap().app.bundle_id, "com.apple.calculator");
        assert_eq!(match_entry("Calculator.app", &entries).unwrap().app.bundle_id, "com.apple.calculator");
        assert_eq!(match_entry("계산기", &entries).unwrap().app.bundle_id, "com.apple.calculator");
        // NFD input still matches NFC entry.
        let nfd_calculator = "\u{1100}\u{1168}\u{1109}\u{1161}\u{11AB}\u{1100}\u{1175}";
        assert_eq!(match_entry(nfd_calculator, &entries).unwrap().app.bundle_id, "com.apple.calculator");
        assert_eq!(match_entry("시스템 설정", &entries).unwrap().app.bundle_id, "com.apple.systempreferences");
        // Ordinary ASCII space matches non-breaking space U+00A0.
        assert_eq!(match_entry("나의 찾기", &entries).unwrap().app.bundle_id, "com.apple.findmy");
        // Full Unicode case folding for German sharp s and Greek final sigma.
        assert_eq!(match_entry("STRASSE TEST", &entries).unwrap().app.bundle_id, "dev.example.strasse");
        assert_eq!(match_entry("ΣΗΜΕΙΏΣΕΙΣ", &entries).unwrap().app.bundle_id, "com.apple.Notes");
        assert!(match_entry("계산", &entries).is_none());
    }

    #[test]
    fn canonical_name_beats_localized_name_and_alias_in_match_entry() {
        // Running app with localized alias "Siri" must not shadow canonical "Siri".
        let entries = vec![entry("com.apple.campo", "Siri AI", Some("Siri"), true), entry("com.apple.siri.launcher", "Siri", None, false)];
        assert_eq!(match_entry("Siri", &entries).unwrap().app.bundle_id, "com.apple.siri.launcher");
        assert_eq!(match_entry("Siri AI", &entries).unwrap().app.bundle_id, "com.apple.campo");
    }

    #[test]
    fn exact_filename_folder_order_and_localization_metadata_behave_consistently() {
        objc2::rc::autoreleasepool(|_| {
            let root = temp_apps_dir("precedence");
            let user_root = root.join("Applications");
            let system_root = root.join("SystemApplications");
            let vendor_dir = user_root.join("VendorSuite");
            std::fs::create_dir_all(&vendor_dir).unwrap();
            std::fs::create_dir_all(&system_root).unwrap();

            // Vendor subfolder under higher-priority root must not shadow top-level bundle in a later root.
            let _vendor_calc = write_fake_bundle(&vendor_dir, "Calculator.app", "org.review.vendor-calc", "Calculator", Some("Calculator"));
            let system_calc = write_fake_bundle(&system_root, "Calculator.app", "com.apple.calculator", "Calculator", Some("Calculator"));

            // Side-by-side builds sharing CFBundleName where "Beta ZedReview" sorts before "ZedReview".
            let stable = write_fake_bundle(&user_root, "ZedReview.app", "dev.review.zed", "ZedReview", Some("ZedReview"));
            let beta = write_fake_bundle(&user_root, "Beta ZedReview.app", "dev.review.zed.beta", "ZedReview", Some("Beta ZedReview"));

            // Renamed second installation sharing the exact same bundle identifier.
            let copy_one = write_fake_bundle(&user_root, "AlphaReview.app", "org.review.alpha", "AlphaReview", Some("AlphaReview"));
            let copy_two = write_fake_bundle(&user_root, "AlphaReview 2.app", "org.review.alpha", "AlphaReview", Some("AlphaReview"));

            // Renamed unlocalized bundle must not report its filename as a localized translation.
            let _renamed = write_fake_bundle(&user_root, "Renamed File.app", "org.review.renamed", "Display Probe", Some("Display Probe"));

            // Matching localized CFBundleDisplayName must not fall back to a short CFBundleName.
            let docs_bundle = write_fake_bundle(&user_root, "Review Documents.app", "org.review.docs", "RevDocs", Some("Review Documents"));
            for locale in ["en", "ko", "ja", "Base"] {
                write_lproj_strings(&docs_bundle, locale, "Review Documents", "RevDocs");
            }

            // Literal spacing in exact filename beats double-space sibling that sorts earlier.
            let single_space = write_fake_bundle(&user_root, "Astra Sample.app", "dev.astra.single", "Astra Sample", Some("Astra Sample"));
            let double_space = write_fake_bundle(&user_root, "Astra  Sample.app", "dev.astra.double", "Astra  Sample", Some("Astra  Sample"));

            // Nested vendor Finder.app must not shadow LaunchServices' /System/Library/CoreServices/Finder.app.
            let _vendor_finder = write_fake_bundle(&vendor_dir, "Finder.app", "dev.review.vendor-finder", "Finder", Some("Finder"));

            // Standalone accessory vs nested helper check.
            assert!(is_standalone_running_accessory(&stable));
            let nested_helper = write_fake_bundle(&stable.join("Contents/Library/LoginItems"), "Helper.app", "dev.review.helper", "Helper", None);
            assert!(!is_standalone_running_accessory(&nested_helper));

            let roots = vec![user_root.clone(), system_root.clone()];

            assert_eq!(resolve_installed_in("Astra Sample", &roots, false).unwrap().path().unwrap().to_string(), single_space.to_string_lossy());
            assert_eq!(resolve_installed_in("Astra  Sample", &roots, false).unwrap().path().unwrap().to_string(), double_space.to_string_lossy());
            assert_eq!(resolve_installed_in("Finder", &roots, true).unwrap().path().unwrap().to_string(), "/System/Library/CoreServices/Finder.app",);

            assert_eq!(resolve_installed_in("Calculator", &roots, false).unwrap().path().unwrap().to_string(), system_calc.to_string_lossy());
            assert_eq!(resolve_installed_in("Calculator.app", &roots, false).unwrap().path().unwrap().to_string(), system_calc.to_string_lossy());

            assert_eq!(resolve_installed_in("ZedReview", &roots, false).unwrap().path().unwrap().to_string(), stable.to_string_lossy());
            assert_eq!(resolve_installed_in("ZedReview.app", &roots, false).unwrap().path().unwrap().to_string(), stable.to_string_lossy());
            assert_eq!(resolve_installed_in("Beta ZedReview", &roots, false).unwrap().path().unwrap().to_string(), beta.to_string_lossy());

            assert_eq!(resolve_installed_in("AlphaReview", &roots, false).unwrap().path().unwrap().to_string(), copy_one.to_string_lossy());
            assert_eq!(resolve_installed_in("AlphaReview 2", &roots, false).unwrap().path().unwrap().to_string(), copy_two.to_string_lossy());
            assert_eq!(resolve_installed_in("AlphaReview 2.app", &roots, false).unwrap().path().unwrap().to_string(), copy_two.to_string_lossy());

            let discovered = discover_entries_in(&roots, true, false);
            let renamed_entry = discovered.iter().find(|item| item.app.bundle_id == "org.review.renamed").unwrap();
            assert_eq!(renamed_entry.app.name, "Display Probe");
            assert_eq!(renamed_entry.app.localized_name, None);

            let docs_entry = discovered.iter().find(|item| item.app.bundle_id == "org.review.docs").unwrap();
            assert_eq!(docs_entry.app.name, "Review Documents");
            assert_eq!(docs_entry.app.localized_name, None);

            let _ = std::fs::remove_dir_all(&root);
        });
    }

    #[test]
    fn suggests_close_matches_without_short_substring_noise() {
        let mut apps_entry = entry("com.apple.apps.launcher", "Apps", Some("앱"), false);
        apps_entry.aliases.push("App".to_owned());
        let entries = vec![
            entry("com.apple.calculator", "Calculator", Some("계산기"), false),
            entry("com.apple.iCal", "Calendar", Some("캘린더"), false),
            entry("com.apple.systempreferences", "System Settings", Some("시스템 설정"), true),
            entry("com.apple.Notes", "Notes", Some("메모"), false),
            entry("com.apple.TV", "TV", None, false),
            apps_entry,
        ];

        let prefix = suggest_apps("계산", &entries, 5);
        assert_eq!(prefix.len(), 1);
        assert_eq!(prefix[0].app.bundle_id, "com.apple.calculator");
        assert_eq!(not_found_message("계산", &prefix), "no installed app has the name or bundle id \"계산\"; did you mean: 계산기 (com.apple.calculator)");

        let substring = suggest_apps("설정", &entries, 5);
        assert_eq!(substring[0].app.bundle_id, "com.apple.systempreferences");

        let typo_ko = suggest_apps("계산가", &entries, 5);
        assert_eq!(typo_ko[0].app.bundle_id, "com.apple.calculator");

        let typo_en = suggest_apps("Calclator", &entries, 5);
        assert_eq!(typo_en[0].app.bundle_id, "com.apple.calculator");

        // Short aliases ("App", "TV", "Notes") must not trigger noisy suggestions on unrelated longer names.
        assert!(suggest_apps("WhatsApp", &entries, 5).is_empty());
        assert!(suggest_apps("zzz-tvos", &entries, 5).is_empty());
        assert!(suggest_apps("Notes for Bob", &entries, 5).is_empty());
        let unrelated = suggest_apps("zzzz-nonexistent-app", &entries, 5);
        assert!(unrelated.is_empty());
        assert_eq!(not_found_message("zzzz-nonexistent-app", &unrelated), "no installed app has the name or bundle id \"zzzz-nonexistent-app\"");
    }

    #[test]
    fn serializes_discovered_app_as_camel_case_and_omits_absent_localized_name() {
        let localized = entry("com.apple.calculator", "Calculator", Some("계산기"), true).app;
        assert_eq!(
            serde_json::to_value(&localized).unwrap(),
            serde_json::json!({
                "bundleId": "com.apple.calculator",
                "name": "Calculator",
                "localizedName": "계산기",
                "appPath": "/System/Applications/Calculator.app",
                "running": true,
            })
        );

        let plain = entry("com.apple.finder", "Finder", None, true).app;
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            serde_json::json!({
                "bundleId": "com.apple.finder",
                "name": "Finder",
                "appPath": "/System/Applications/Finder.app",
                "running": true,
            })
        );
    }

    #[test]
    fn resolves_live_macos_apps_by_localized_and_english_names() {
        objc2::rc::autoreleasepool(|_| {
            let apps = list_apps().expect("list_apps should succeed on macOS");
            assert!(!apps.is_empty());
            let calculator = apps.iter().find(|app| app.bundle_id == "com.apple.calculator").expect("Calculator should be listed");
            assert!(calculator.app_path.ends_with("Calculator.app"));
            // CoreServices utility apps (e.g. Archive Utility) are discovered even when stopped.
            assert!(apps.iter().any(|app| app.bundle_id == "com.apple.archiveutility"), "Archive Utility should be listed");
            // Apps whose only localized difference is U+00A0 NBSP must not duplicate their canonical name.
            if let Some(app_store) = apps.iter().find(|app| app.bundle_id == "com.apple.AppStore") {
                assert_ne!(app_store.localized_name.as_deref(), Some("App\u{00A0}Store"));
            }

            // Exact filename beats running app alias when Siri.app exists.
            if Path::new("/System/Applications/Siri.app").exists() {
                let siri = resolve_installed("Siri").expect("should resolve Siri");
                assert!(siri.path().unwrap().to_string().ends_with("/Siri.app"));
            }

            let calc_ko = resolve_installed("계산기").expect("should resolve 계산기");
            assert!(calc_ko.path().unwrap().to_string().ends_with("Calculator.app"));

            // Ordinary space matches Apple's NBSP Korean Find My name.
            if Path::new("/System/Applications/FindMy.app").exists() {
                let findmy_ko = resolve_installed("나의 찾기").expect("should resolve 나의 찾기 with ordinary space");
                assert!(findmy_ko.path().unwrap().to_string().ends_with("FindMy.app"));
            }

            let nfd_calc_ko = "\u{1100}\u{1168}\u{1109}\u{1161}\u{11AB}\u{1100}\u{1175}";
            let calc_nfd = resolve_installed(nfd_calc_ko).expect("should resolve NFD 계산기");
            assert!(calc_nfd.path().unwrap().to_string().ends_with("Calculator.app"));

            let calc_en = resolve_installed("Calculator").expect("should resolve Calculator");
            assert!(calc_en.path().unwrap().to_string().ends_with("Calculator.app"));

            let settings_ko = resolve_installed("시스템 설정").expect("should resolve 시스템 설정");
            assert!(settings_ko.path().unwrap().to_string().ends_with("System Settings.app"));

            let settings_en = resolve_installed("System Settings").expect("should resolve System Settings");
            assert!(settings_en.path().unwrap().to_string().ends_with("System Settings.app"));

            let notes_ko = resolve_installed("메모").expect("should resolve 메모");
            assert!(notes_ko.path().unwrap().to_string().ends_with("Notes.app"));

            // Foreign-locale exact match and near-miss suggestion (German & Japanese Calculator).
            let calc_de = resolve_installed("Rechner").expect("should resolve German Rechner");
            assert!(calc_de.path().unwrap().to_string().ends_with("Calculator.app"));
            let near_de = resolve_installed("Rechne").expect_err("German near miss should suggest Calculator");
            assert_eq!(near_de.code, crate::failure::codes::APP_NOT_FOUND);
            assert!(near_de.message.contains("com.apple.calculator"), "unexpected message: {}", near_de.message);

            let calc_ja = resolve_installed("計算機").expect("should resolve Japanese 計算機");
            assert!(calc_ja.path().unwrap().to_string().ends_with("Calculator.app"));
            let near_ja = resolve_installed("計算").expect_err("Japanese near miss should suggest Calculator");
            assert_eq!(near_ja.code, crate::failure::codes::APP_NOT_FOUND);
            assert!(near_ja.message.contains("com.apple.calculator"), "unexpected message: {}", near_ja.message);

            let near_miss = resolve_installed("Calclator").expect_err("typo should fail with suggestions");
            assert_eq!(near_miss.code, crate::failure::codes::APP_NOT_FOUND);
            assert!(near_miss.message.contains("did you mean:"), "unexpected message: {}", near_miss.message);
            assert!(near_miss.message.contains("com.apple.calculator"), "unexpected message: {}", near_miss.message);

            // Unrelated names must not produce noisy short-alias suggestions.
            let unrelated = resolve_installed("zzzz-nonexistent-app").expect_err("unrelated name should fail");
            assert!(!unrelated.message.contains("did you mean:"), "unexpected noisy suggestion: {}", unrelated.message);

            if calculator.localized_name.as_deref() == Some("계산기") {
                let ko_near_miss = resolve_installed("계산").expect_err("partial Korean name should suggest Calculator");
                assert_eq!(ko_near_miss.code, crate::failure::codes::APP_NOT_FOUND);
                assert!(ko_near_miss.message.contains("계산기 (com.apple.calculator)"), "unexpected message: {}", ko_near_miss.message);
            }
        });
    }
}
