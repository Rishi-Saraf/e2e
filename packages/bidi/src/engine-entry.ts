/**
 * `@e2e-dev/bidi/engine`: the `bidi()` factory and its types, without
 * `test`, so a program that drives a browser with `@e2e-dev/core` never loads
 * the test runner. The main entry re-exports all of it beside `test`.
 */

export { bidi } from './engine.ts';
export type { BidiEngine } from './engine.ts';
export { surfaceOf } from './live-surface.ts';
export type { BidiLiveSurface } from './live-surface.ts';
/** The engine factory again, as the default export: what `e2e mcp` calls when `open_session` names this package as its `engine`. */
export { bidi as default } from './engine.ts';
export type { BidiOptions, BidiScreencastOptions, ViewportSize } from './options.ts';
export type { BidiInitScript } from './init-scripts.ts';
export type { BidiMedia } from './media.ts';
export type { BrowserName } from './install/index.ts';
export type { BrowserClock, ClockTicks, ClockTime } from './clock.ts';
export type { NavigationEvent, PageResponse, RouteContinueOverrides, RouteFulfillResponse, RouteMatcher, WebRequest, WebRoute } from './network.ts';
export type { WebMcp, WebMcpTool } from './webmcp.ts';
export type { Dialog, DialogHandler } from './dialogs.ts';
export type { DownloadedFile } from './downloads.ts';
export type { BidiApp, BidiContext, BidiExpectation, BidiContextMembers, BidiExtension, BidiFixtures, BidiKeyboard, BidiMetadata, BidiMouse, BidiScreen, BidiScreenMembers, Cookie, CookieFields, CookieFilter, FrameScreen } from './fixtures.ts';
