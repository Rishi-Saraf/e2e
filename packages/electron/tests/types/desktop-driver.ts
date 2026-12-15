/**
 * Compile-time assertion that the desktop engine's native driver, as the
 * build writes its functions from the crate into `packages/desktop/src/native.ts`,
 * takes every call this engine makes the way it makes it. A call the crate
 * drops, or an argument it adds or now requires, fails the typecheck here
 * (see `DesktopDriver`).
 */
import type * as native from '../../../desktop/src/native.ts';
import type { DesktopDriver } from '../../src/desktop-driver.ts';

declare const driver: typeof native;
void (driver satisfies DesktopDriver);
