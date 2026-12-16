---
'@e2e-dev/desktop': patch
---

On macOS, the desktop engine reads and drives the web content of Electron apps, such as VS Code and Slack, and of Chromium browsers. Chromium builds a page's accessibility tree only once an assistive app asks for it, so the engine asks the first time it reads a window of an app that starts Chromium renderers, and that read waits about 2.5 seconds for the tree; it never asks a native app. Unnamed wrapper elements don't count toward `maxDepth` and aren't controls, `getByTestId` finds an element's HTML `id`, and `selectOption` chooses a `<select>`'s option by its text. Password fields in a page's accessibility tree are masked in screenshots, inside a closed shadow root or a frame too (a field the page hides from accessibility, such as under `aria-hidden`, is not), and in Chromium 151 or later (Electron 44 or later), a frame whose page Chromium hasn't added to the tree yet is masked whole, as is a focusable element with no content, which reads the same.
