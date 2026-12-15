# Browser automation testbed

This internal app tests browser automation on Chromium and Firefox. Run the commands below from this directory.

## Run the web app

```bash
pnpm run app
```

The server listens on `http://127.0.0.1:4281` (override with `PORT`) and starts a second cross-origin listener on `http://127.0.0.1:4282` (override with `CROSS_PORT`) for cross-origin iframe tests.

The test scripts start this server automatically, so ports `4281` and `4282` (or `PORT` / `CROSS_PORT`) must be free before running tests.

## Run the test suite

Run `pnpm run build` from the repository root first. Then run the tests from this directory.

```bash
# Default target (Chromium)
pnpm run test

# Firefox
pnpm run test:firefox

# Both Chromium and Firefox in one run
pnpm run test:all

# Headed mode (Chromium)
pnpm run test:headed

# Agentic suite (requires AI_GATEWAY_API_KEY)
AI_GATEWAY_API_KEY=... pnpm run test:agent
```

To select a browser with `--target`, use `pnpm run test:all --target firefox` or run the `e2e` CLI directly. The other browser scripts set their own target.

## Pages and features covered

| Path | Surface |
| --- | --- |
| `/` | Navigation hub linking every test page |
| `/navigation` | `navigate` (`load` / `domcontentloaded`), `reload`, `back`, `forward`, `url`, `title`, `waitForURL`, `toHaveURL`, `toHaveTitle`, `toHaveClass`, `evaluate` |
| `/login`, `/dashboard`, `/cookies` | `cookies`, `setCookies`, `clearCookies`, `HttpOnly` + `localStorage` session save/restore, `context.create()` multi-user isolation |
| `/controls` | Inputs, secrets, checkboxes, switches, radios, `<select>`, delayed enabled, disclosure, tabs, locators, `focus`/`blur`, `setInputFiles` (direct & file chooser) |
| `/interactions` | `tap`, `doubleTap`, `secondaryTap`, multi-tap, modifiers, `hover`, `longPress`, pointer & HTML5 drag-and-drop, viewport point actions, `scrollIntoView`, `scrollTo`, `swipe`, `mouse.wheel`, `toBeInViewport` |
| `/keyboard` | `locator.press`, `screen.keyboard` (`press`/`down`/`up`/`type`), `contenteditable` |
| `/frames` | Same-origin iframe, nested iframe, cross-origin iframe (`frameLocator`), Open Shadow DOM, `aria-disabled` shadow host |
| `/tabs` | `context.screens()`, `newScreen()`, `waitForScreen()`, popup lifecycle, background-tab actions, `window.opener` & `localStorage` sync |
| `/dialogs` | `onDialog` (`accept`, `dismiss`, custom), `alert`, `confirm`, `prompt`, chained & delayed dialogs, `beforeunload` |
| `/visual` | `setViewport` breakpoints, viewport/full-page/clipped/locator screenshots, password masking (main document & iframe), console error & 500 fetch triggers |
| `/app-patterns` | Sticky header occlusion, async skeletons, mid-action stale-node re-renders, optimistic & rejected detached checkboxes, animated drawer, ARIA combobox, dropdown menus, SVG targets, transforms, wrapped links |
| `/forms` | Special HTML5 inputs (`number`, `date`, `time`, `datetime-local`, `color`, `range`), multiline textarea, rich `contenteditable`, Unicode/emoji, `display:none` & wrapped `.sr-only` checkboxes, optgroups, async select, disabled fieldset, validation, label/button/Shadow DOM file uploads |
| `/components` | Closed & Nested Shadow DOM, `delegatesFocus`, Shadow `contenteditable`, `srcdoc`/dynamic/shadow-hosted/shadow-containing iframes, below-the-fold cross-origin iframe |
| `/spa-and-session` | SPA `pushState`/`replaceState`/`hashchange` back & forward, immediate `scrollTo`, iframe/popup/onload dialogs, auth failure & logout, `app.open({ restart: true })`/`context.storage.clear()`, cookie attributes, Open & Closed Shadow DOM password masking |
