/**
 * `screen.mouse` steps bound to one desktop screen: physical pointer moves,
 * button presses, and releases in that window's coordinates.
 */

import { rejectUnknownOptions, TestError, timeoutOption, type EngineStepFactory } from '@e2e-dev/core/engine';
import type { DesktopMouse, DesktopMouseButton, DesktopMouseButtonOptions, DesktopMouseMoveOptions } from './fixtures.ts';
import type { DesktopSurface } from './surface.ts';

/** Maximum explicit `steps` accepted by `screen.mouse.move`, matching `MAX_STEPS` in the native driver. */
const MAX_MOUSE_STEPS = 1_000;

/** Validates `options` for `screen.mouse.down`/`up` and returns the chosen button (default `'left'`). */
function parseButton(options: DesktopMouseButtonOptions | undefined, method: 'down' | 'up'): DesktopMouseButton {
  rejectUnknownOptions(`screen.mouse.${method}`, options, ['button', 'timeout']);
  const chosen = options?.button === undefined ? 'left' : options.button;
  if (chosen !== 'left' && chosen !== 'right' && chosen !== 'middle') {
    throw new TestError('INVALID_ARGUMENT', `screen.mouse.${method} takes { button: 'left' | 'right' | 'middle' }`);
  }
  return chosen;
}

/** Short step label for a non-default mouse button. */
function buttonLabel(options: DesktopMouseButtonOptions | undefined): string {
  const button = typeof options === 'object' && options !== null ? options.button : undefined;
  return typeof button === 'string' && button !== 'left' ? button : '';
}

/** Short step label for finite `(x, y)` coordinates. */
function pointLabel(x: unknown, y: unknown): string {
  return typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y) ? `(${x}, ${y})` : '';
}

/** Mouse steps bound to one screen's `EngineStepFactory` so every call targets that window. */
export function createDesktopMouse(surface: () => DesktopSurface, step: EngineStepFactory): DesktopMouse {
  return {
    move: step<[x: number, y: number, options?: DesktopMouseMoveOptions], void>(
      { name: 'screen.mouse.move', label: pointLabel, timeout: (_x, _y, options) => timeoutOption(options) },
      async (call, x, y, options) => {
        if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) {
          throw new TestError('INVALID_ARGUMENT', 'screen.mouse.move(x, y) takes two finite numbers');
        }
        rejectUnknownOptions('screen.mouse.move', options, ['steps', 'timeout']);
        if (options?.steps !== undefined && (typeof options.steps !== 'number' || !Number.isInteger(options.steps) || options.steps < 1 || options.steps > MAX_MOUSE_STEPS)) {
          throw new TestError('INVALID_ARGUMENT', `screen.mouse.move({ steps }) takes a whole number from 1 to ${MAX_MOUSE_STEPS}`);
        }
        await surface().mouseMove(x, y, options?.steps, call);
      },
    ),
    down: step<[options?: DesktopMouseButtonOptions], void>(
      { name: 'screen.mouse.down', label: buttonLabel, timeout: (options) => timeoutOption(options) },
      async (call, options) => {
        const button = parseButton(options, 'down');
        await surface().mouseDown(button, call);
      },
    ),
    up: step<[options?: DesktopMouseButtonOptions], void>(
      { name: 'screen.mouse.up', label: buttonLabel, timeout: (options) => timeoutOption(options) },
      async (call, options) => {
        const button = parseButton(options, 'up');
        await surface().mouseUp(button, call);
      },
    ),
  };
}
