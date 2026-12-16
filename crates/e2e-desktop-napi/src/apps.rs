//! Discovering installed and running macOS apps, resolving localized display
//! names (with NFC normalization and case-insensitive matching), and ranking
//! close-match suggestions when no app matches.

use crate::failure::{Failure, Outcome, codes};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSApplicationActivationPolicy, NSWorkspace};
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
    NSString::from_str(text).precomposedStringWithCanonicalMapping().to_string()
}

/// Strips a single trailing `.app` suffix (case-insensitively) without slicing inside a UTF-8 char.
fn strip_app_suffix(text: &str) -> &str {
    let bytes = text.as_bytes();
    if bytes.len() >= 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".app") {
        &text[..text.len() - 4]
    } else {
        text
    }
}

/// Normalizes a display name for case-insensitive, NFC-aware comparison.
fn normalize_name_key(text: &str) -> String {
    strip_app_suffix(nfc(text).trim()).trim().to_lowercase()
}

/// Normalizes a bundle identifier for case-insensitive comparison.
fn normalize_id_key(text: &str) -> String {
    nfc(text).trim().to_lowercase()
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
    folders
}

/// Whether a directory entry name ends with `.app` (case-insensitively).
fn is_app_bundle_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 4 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".app")
}

/// Collects `.app` bundle paths from standard application folders and one level of
/// non-hidden subdirectories (such as vendor subfolders inside `/Applications`).
fn collect_bundle_paths() -> Vec<PathBuf> {
    let roots = app_folders();
    let root_set: HashSet<PathBuf> = roots.iter().cloned().collect();
    let mut bundles = Vec::new();
    let mut seen_paths = HashSet::new();

    let mut push_bundle = |path: PathBuf| {
        if path.join("Contents/Info.plist").exists() && seen_paths.insert(path.clone()) {
            bundles.push(path);
        }
    };

    for folder in &roots {
        let Ok(entries) = std::fs::read_dir(folder) else { continue };
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            if name.starts_with('.') {
                continue;
            }
            if is_app_bundle_name(&name) {
                push_bundle(path);
            } else if !root_set.contains(&path) && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                subdirs.push(path);
            }
        }
        // Scan one level deep inside vendor subfolders (never recursing into `.app` bundles).
        for subdir in subdirs {
            let Ok(children) = std::fs::read_dir(&subdir) else { continue };
            for child in children.flatten() {
                let name = child.file_name();
                let name_str = name.to_string_lossy();
                if is_app_bundle_name(&name_str) {
                    push_bundle(child.path());
                }
            }
        }
    }
    bundles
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
    let key = trimmed.to_lowercase();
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
fn read_bundle_entry(
    path: &Path,
    file_manager: &NSFileManager,
    preferred_languages: &NSArray<NSString>,
    preferred_locale_keys: &[String],
) -> Option<AppEntry> {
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

    // Prefer user-locale localized name when it differs from canonical name (fixes CLI processes like `node`
    // where `displayNameAtPath:` falls back to English despite `NSLocale.preferredLanguages` being non-English).
    let canonical_key = normalize_name_key(&canonical_name);
    let localized_name = [
        pref_loc_display.as_ref(),
        pref_loc_name.as_ref(),
        fs_display.as_ref(),
        bundle_loc_display.as_ref(),
        bundle_loc_name.as_ref(),
    ]
    .into_iter()
    .flatten()
    .find(|candidate| normalize_name_key(candidate) != canonical_key)
    .cloned();

    let mut aliases = Vec::new();
    push_alias(&mut aliases, &canonical_name);
    if let Some(ref localized) = localized_name {
        push_alias(&mut aliases, localized);
    }
    for candidate in [info_display, info_name, file_stem, pref_loc_display, pref_loc_name, fs_display, bundle_loc_display, bundle_loc_name]
        .into_iter()
        .flatten()
    {
        push_alias(&mut aliases, &candidate);
    }

    Some(AppEntry { app: DiscoveredApp { bundle_id, name: canonical_name, localized_name, app_path, running: false }, aliases })
}

/// Discovers installed apps from standard macOS folders plus running GUI apps from `NSWorkspace`.
fn discover_entries() -> Vec<AppEntry> {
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
    let mut index_by_id: HashMap<String, usize> = HashMap::new();

    for bundle_path in collect_bundle_paths() {
        let Some(entry) = read_bundle_entry(&bundle_path, &file_manager, &preferred_languages, &preferred_locale_keys) else { continue };
        let key = normalize_id_key(&entry.app.bundle_id);
        if index_by_id.contains_key(&key) {
            continue;
        }
        index_by_id.insert(key, entries.len());
        entries.push(entry);
    }

    let workspace = NSWorkspace::sharedWorkspace();
    for running_app in workspace.runningApplications().iter() {
        if running_app.isTerminated() {
            continue;
        }
        let policy = running_app.activationPolicy();
        if policy == NSApplicationActivationPolicy::Prohibited {
            continue;
        }
        let Some(bundle_id) = running_app.bundleIdentifier().map(|id| id.to_string()).filter(|id| !id.is_empty()) else {
            continue;
        };
        let running_localized = running_app.localizedName().map(|name| nfc(&name.to_string())).filter(|name| !name.trim().is_empty());
        let id_key = normalize_id_key(&bundle_id);

        if let Some(&idx) = index_by_id.get(&id_key) {
            let entry = &mut entries[idx];
            entry.app.running = true;
            if let Some(ref localized) = running_localized {
                push_alias(&mut entry.aliases, localized);
                if entry.app.localized_name.is_none() && normalize_name_key(localized) != normalize_name_key(&entry.app.name) {
                    entry.app.localized_name = Some(localized.clone());
                }
            }
            continue;
        }

        // Only add non-standard running apps that have a Dock presence (`Regular`), avoiding noisy background Accessory agents.
        if policy != NSApplicationActivationPolicy::Regular {
            continue;
        }
        let Some(bundle_path) = running_app.bundleURL().and_then(|url| url.path()).map(|path| PathBuf::from(path.to_string())) else {
            continue;
        };
        let mut entry = read_bundle_entry(&bundle_path, &file_manager, &preferred_languages, &preferred_locale_keys).unwrap_or_else(|| {
            let fallback_name = running_localized
                .clone()
                .or_else(|| bundle_path.file_stem().map(|stem| nfc(&stem.to_string_lossy())))
                .unwrap_or_else(|| bundle_id.clone());
            let mut aliases = Vec::new();
            push_alias(&mut aliases, &fallback_name);
            AppEntry {
                app: DiscoveredApp {
                    bundle_id: bundle_id.clone(),
                    name: fallback_name,
                    localized_name: None,
                    app_path: bundle_path.to_string_lossy().into_owned(),
                    running: true,
                },
                aliases,
            }
        });
        entry.app.running = true;
        if let Some(ref localized) = running_localized {
            push_alias(&mut entry.aliases, localized);
            if entry.app.localized_name.is_none() && normalize_name_key(localized) != normalize_name_key(&entry.app.name) {
                entry.app.localized_name = Some(localized.clone());
            }
        }
        index_by_id.insert(id_key, entries.len());
        entries.push(entry);
    }

    entries.sort_by(|left, right| {
        let left_label = left.app.localized_name.as_deref().unwrap_or(&left.app.name).to_lowercase();
        let right_label = right.app.localized_name.as_deref().unwrap_or(&right.app.name).to_lowercase();
        (!left.app.running)
            .cmp(&(!right.app.running))
            .then_with(|| left_label.cmp(&right_label))
            .then_with(|| left.app.name.to_lowercase().cmp(&right.app.name.to_lowercase()))
            .then_with(|| left.app.bundle_id.to_lowercase().cmp(&right.app.bundle_id.to_lowercase()))
    });

    entries
}

/// Lists installed and running desktop apps on this Mac.
pub fn list_apps() -> Outcome<Vec<DiscoveredApp>> {
    Ok(discover_entries().into_iter().map(|entry| entry.app).collect())
}

/// Matches `target` against discovered apps by bundle ID first, then by exact NFC case-insensitive name/alias.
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
    entries.iter().find(|entry| {
        normalize_name_key(&entry.app.name) == name_key
            || entry.app.localized_name.as_deref().is_some_and(|loc| normalize_name_key(loc) == name_key)
            || entry.aliases.iter().any(|alias| normalize_name_key(alias) == name_key)
    })
}

/// Reads localized display names across all locales shipped in a bundle (`InfoPlist.loctable` and `*.lproj/InfoPlist.strings`).
/// Used only as a fallback when no primary match succeeded, so localized names work even when the host OS runs in another locale.
fn all_locale_names_of(bundle_path: &Path) -> Vec<String> {
    let mut names = Vec::new();
    let resources = bundle_path.join("Contents/Resources");

    if let Some(loctable) = load_plist_dict(&resources.join("InfoPlist.loctable")) {
        for key in loctable.allKeys().iter() {
            let Some(value) = loctable.objectForKey(&key) else { continue };
            let Ok(locale_dict) = value.downcast::<NSDictionary>() else { continue };
            // SAFETY: `InfoPlist.loctable` locale entries map NSString keys to plist values (NSString for display/bundle names).
            let typed: &NSDictionary<NSString, AnyObject> = unsafe { &*(Retained::as_ptr(&locale_dict).cast()) };
            for field in ["CFBundleDisplayName", "CFBundleName"] {
                if let Some(name) = dict_string(typed, field) {
                    push_alias(&mut names, &name);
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
                        push_alias(&mut names, &name);
                    }
                }
            }
        }
    }

    names
}

/// Resolves an installed macOS app by bundle ID, English name, or localized display name.
/// Returns `APP_NOT_FOUND` with up to 5 close-match suggestions when nothing matches.
pub fn resolve_installed(target: &str) -> Outcome<Retained<NSURL>> {
    let workspace = NSWorkspace::sharedWorkspace();
    let normalized = nfc(target);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err(Failure::refused(codes::APP_NOT_FOUND, format!("no installed app has the name or bundle id \"{target}\"")));
    }

    // Fast path: exact bundle identifier lookup through LaunchServices.
    if let Some(url) = workspace.URLForApplicationWithBundleIdentifier(&NSString::from_str(trimmed)) {
        return Ok(url);
    }

    let entries = discover_entries();
    if let Some(entry) = match_entry(trimmed, &entries) {
        return Ok(NSURL::fileURLWithPath(&NSString::from_str(&entry.app.app_path)));
    }

    // LaunchServices name lookup catches apps outside standard folders (e.g., project builds).
    // Deprecated for `URLForApplicationWithBundleIdentifier`, which takes no name.
    #[allow(deprecated)]
    if let Some(path) = workspace.fullPathForApplication(&NSString::from_str(trimmed)) {
        return Ok(NSURL::fileURLWithPath(&path));
    }

    // Fallback: match localized names from any locale table inside discovered bundles
    // (for example, `"계산기"` on an English-locale macOS host).
    let wanted = normalize_name_key(trimmed);
    if !wanted.is_empty() {
        for entry in &entries {
            if all_locale_names_of(Path::new(&entry.app.app_path)).iter().any(|name| normalize_name_key(name) == wanted) {
                return Ok(NSURL::fileURLWithPath(&NSString::from_str(&entry.app.app_path)));
            }
        }
    }

    let suggestions = suggest_apps(trimmed, &entries, MAX_SUGGESTIONS);
    Err(Failure::refused(codes::APP_NOT_FOUND, not_found_message(target, &suggestions)))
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
    format!("no installed app has the name or bundle id \"{target}\"; did you mean: {}?", formatted.join(", "))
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

/// Scores how closely `candidate` matches `query` (both already normalized and lowercased).
/// Returns `(tier, distance)` where lower is better, or `None` when not a close match.
fn match_score(query: &str, query_chars: &[char], candidate: &str) -> Option<(u8, usize)> {
    if query.is_empty() || candidate.is_empty() {
        return None;
    }
    let cand_chars: Vec<char> = candidate.chars().collect();
    if candidate.starts_with(query) {
        return Some((1, cand_chars.len().saturating_sub(query_chars.len())));
    }
    if cand_chars.len() >= 2 && query.starts_with(candidate) {
        return Some((2, query_chars.len().saturating_sub(cand_chars.len())));
    }
    if candidate.contains(query) {
        return Some((3, cand_chars.len().saturating_sub(query_chars.len())));
    }
    if cand_chars.len() >= 2 && query.contains(candidate) {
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
    ranked.into_iter().take(limit).map(|(_, entry)| entry).collect()
}

#[cfg(test)]
mod tests {
    use super::{AppEntry, DiscoveredApp, list_apps, match_entry, nfc, not_found_message, resolve_installed, strip_app_suffix, suggest_apps};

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
    fn matches_bundle_id_english_name_and_localized_name_across_nfc_and_nfd() {
        let entries = vec![
            entry("com.apple.calculator", "Calculator", Some("계산기"), false),
            entry("com.apple.systempreferences", "System Settings", Some("시스템 설정"), true),
            entry("com.apple.Notes", "Notes", Some("메모"), false),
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
        assert!(match_entry("계산", &entries).is_none());
    }

    #[test]
    fn suggests_close_matches_for_localized_and_english_near_misses() {
        let entries = vec![
            entry("com.apple.calculator", "Calculator", Some("계산기"), false),
            entry("com.apple.iCal", "Calendar", Some("캘린더"), false),
            entry("com.apple.systempreferences", "System Settings", Some("시스템 설정"), true),
            entry("com.apple.Notes", "Notes", Some("메모"), false),
        ];

        let prefix = suggest_apps("계산", &entries, 5);
        assert_eq!(prefix.len(), 1);
        assert_eq!(prefix[0].app.bundle_id, "com.apple.calculator");
        assert_eq!(not_found_message("계산", &prefix), "no installed app has the name or bundle id \"계산\"; did you mean: 계산기 (com.apple.calculator)?");

        let substring = suggest_apps("설정", &entries, 5);
        assert_eq!(substring[0].app.bundle_id, "com.apple.systempreferences");

        let typo_ko = suggest_apps("계산가", &entries, 5);
        assert_eq!(typo_ko[0].app.bundle_id, "com.apple.calculator");

        let typo_en = suggest_apps("Calclator", &entries, 5);
        assert_eq!(typo_en[0].app.bundle_id, "com.apple.calculator");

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

            let calc_ko = resolve_installed("계산기").expect("should resolve 계산기");
            assert!(calc_ko.path().unwrap().to_string().ends_with("Calculator.app"));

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

            let near_miss = resolve_installed("Calclator").expect_err("typo should fail with suggestions");
            assert_eq!(near_miss.code, crate::failure::codes::APP_NOT_FOUND);
            assert!(near_miss.message.contains("did you mean:"), "unexpected message: {}", near_miss.message);
            assert!(near_miss.message.contains("com.apple.calculator"), "unexpected message: {}", near_miss.message);

            if calculator.localized_name.as_deref() == Some("계산기") {
                let ko_near_miss = resolve_installed("계산").expect_err("partial Korean name should suggest Calculator");
                assert_eq!(ko_near_miss.code, crate::failure::codes::APP_NOT_FOUND);
                assert!(ko_near_miss.message.contains("계산기 (com.apple.calculator)"), "unexpected message: {}", ko_near_miss.message);
            }
        });
    }
}
