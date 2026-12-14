/** Page registry for the BiDi testbed web app. */

import { renderHome } from './home.mjs';
import { renderNavigation } from './navigation.mjs';
import { renderCookies, renderDashboard, renderLogin } from './auth.mjs';
import { renderControls } from './controls.mjs';
import { renderInteractions } from './interactions.mjs';
import { renderKeyboard } from './keyboard.mjs';
import { renderFrames } from './frames.mjs';
import { renderPopup, renderTabs } from './tabs.mjs';
import { renderDialogs } from './dialogs.mjs';
import { renderVisual } from './visual.mjs';
import { renderAppPatterns } from './app-patterns.mjs';
import { renderForms } from './forms.mjs';
import { renderComponents } from './components.mjs';
import { renderSpaAndSession } from './spa-and-session.mjs';

export const pages = {
  '/': renderHome,
  '/navigation': renderNavigation,
  '/login': renderLogin,
  '/dashboard': renderDashboard,
  '/cookies': renderCookies,
  '/controls': renderControls,
  '/interactions': renderInteractions,
  '/keyboard': renderKeyboard,
  '/frames': renderFrames,
  '/tabs': renderTabs,
  '/tabs/popup': renderPopup,
  '/dialogs': renderDialogs,
  '/visual': renderVisual,
  '/app-patterns': renderAppPatterns,
  '/forms': renderForms,
  '/components': renderComponents,
  '/spa-and-session': renderSpaAndSession,
};
