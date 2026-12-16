/**
 * Platform-aware screen terminology shared between the engine session adapter
 * and agent presentation layers: browser `tab` vs desktop/Electron `window`.
 */

/** How screens are named in prose and error messages: a browser `tab` or a desktop/Electron `window`. */
export type ScreenKind = 'tab' | 'window';

/** Native desktop platforms whose focus follows the OS focused window rather than browser background-tab rules. */
const NATIVE_DESKTOP_PLATFORMS: ReadonlySet<string> = new Set(['macos', 'windows', 'linux', 'desktop']);

/** Platforms whose multi-screen surfaces are application windows rather than browser tabs. */
const WINDOW_PLATFORMS: ReadonlySet<string> = new Set([...NATIVE_DESKTOP_PLATFORMS, 'electron']);

/**
 * Returns `'window'` for desktop and Electron targets and `'tab'` otherwise,
 * so screen headers, tool output, and session errors match the target's surface.
 */
export function screenKindForPlatform(platform: string | undefined): ScreenKind {
  return platform !== undefined && WINDOW_PLATFORMS.has(platform.toLowerCase()) ? 'window' : 'tab';
}

/**
 * True for native desktop platforms (`macos`, `windows`, `linux`, `desktop`),
 * where newly opened windows can take focus immediately and closing an active
 * window returns to the app's focused window (unlike web and Electron).
 */
export function isNativeDesktopPlatform(platform: string | undefined): boolean {
  return platform !== undefined && NATIVE_DESKTOP_PLATFORMS.has(platform.toLowerCase());
}
