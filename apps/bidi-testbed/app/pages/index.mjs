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
};
