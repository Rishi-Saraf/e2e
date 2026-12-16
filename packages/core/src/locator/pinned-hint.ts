/**
 * The hint for a locator or an assertion that found nothing on a context's
 * own `screen`: that screen stays on the first one, and a test written for a
 * `screen` that followed the active tab looks for its element on the wrong
 * one once the app opens another.
 */

import { FIRST_SCREEN } from '../engine/contract.ts';
import { diagnosticCall, type EngineCall, type TargetSession } from '../engine/surface.ts';

/** A title longer than this is left out of the hint's `screens({ title })`: the matcher would not fit a line. */
const MAX_QUOTED_TITLE = 80;

/**
 * What to add to an error that found nothing on `screen`, or nothing to add:
 * only for the pinned first screen of an engine that addresses screens, and
 * only when its listing says another screen is the active one. One listing,
 * on the failure path; a listing that fails adds nothing, so the error it
 * would explain is still the one thrown.
 */
export async function pinnedScreenHint(windows: TargetSession['windows'], screen: string | undefined, operation: () => EngineCall): Promise<string> {
  if (screen !== FIRST_SCREEN || !windows.addressable) return '';
  let title: string;
  try {
    const { screens, activeId, primaryId } = await windows.list(diagnosticCall(operation()));
    if (activeId === primaryId || primaryId === undefined || !screens.some((each) => each.id === primaryId)) return '';
    const active = screens.find((each) => each.id === activeId);
    if (active === undefined) return '';
    ({ title } = active);
  } catch {
    return '';
  }
  if (title === '' || title.length > MAX_QUOTED_TITLE) {
    return 'screen stays on the first screen, and another is active: take it with context.waitForScreen() or context.screens()';
  }
  // A title with a quote or a backslash in it is written as JSON, which is the same string in a test file.
  const literal = /['\\\n\r]/.test(title) ? JSON.stringify(title) : `'${title}'`;
  return `screen stays on the first screen, and ${JSON.stringify(title)} is active: take it with context.waitForScreen() or context.screens({ title: ${literal} })`;
}
