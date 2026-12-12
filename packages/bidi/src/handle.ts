/**
 * The session handle `worker.open()` hands core: a plain object of the
 * contract's members over one `BidiSurface`, so the surface's own methods
 * and state stay the engine's.
 */

import { LOCATOR_ACTION_KINDS, POINTER_ACTION_KINDS, type EngineSessionHandle } from '@e2e-dev/core/engine';
import { createBrowser } from './browser.ts';
import type { BidiExtension } from './fixtures.ts';
import { screenMembers, urlResolver } from './page-members.ts';
import type { BidiSurface } from './surface.ts';

export function sessionHandle(surface: BidiSurface): EngineSessionHandle<BidiExtension> {
  const resolveUrl = urlResolver(surface.app);
  return {
    observe: (options, call) => surface.observe(options, call),
    locate: (expression, call) => surface.locate(expression, call),
    perform: (ref, action, call) => surface.perform(ref, action, call),
    actions: { kinds: [...LOCATOR_ACTION_KINDS, 'blur', 'multiTap', 'scrollTo'], modifiers: true },
    performAt: (point, action, call) => surface.performAt(point, action, call),
    pointerActions: { kinds: POINTER_ACTION_KINDS },
    measureViewportIntersection: (ref, call) => surface.measureViewportIntersection(ref, call),
    info: async () => surface.info(),
    // Resolved here, so every caller (`app.open`, the agent's `navigate`) meets the scheme rule `goto` does.
    navigate: async ({ url }, call) => surface.navigate(resolveUrl(url), 'complete', call, 'navigation'),
    back: (call) => surface.back(call),
    resize: (size, call) => surface.resize(size, call),
    restart: (call) => surface.restart(call),
    reset: (call) => surface.reset(call),
    flush: (call) => surface.flush(call),
    keyboard: {
      type: ({ text, replace }, call) => surface.typeText(text, replace === true, call),
      press: ({ key, modifiers }, call) => surface.pressKey(modifiers === undefined || modifiers.length === 0 ? key : [...modifiers, key].join('+'), call),
    },
    screens: {
      list: (call) => surface.listScreens(call),
      focus: ({ id }, call) => surface.focusScreen(id, call),
      close: ({ id }, call) => surface.closeScreen(id, call),
      open: (call) => surface.openScreen(call),
    },
    storage: {
      get: (call) => surface.getStorage(call),
      set: (storage, call) => surface.setStorage(storage, call),
    },
    artifacts: {
      // Both browsers paint the whole page past the viewport, and the masks with it.
      screenshot: (options, call) => surface.screenshot(options, call),
    },
    extend(step) {
      const { members, metadata, browser } = createBrowser(surface, step, resolveUrl);
      return {
        context: members,
        metadata,
        aliases: { browser },
        screen: (screen, _info, screenStep) => ({ ...screenMembers(surface, screen, screenStep, resolveUrl) }),
      };
    },
    dispose: (options) => surface.dispose(options),
  };
}
