---
'@e2e-dev/core': patch
'e2e': patch
'@e2e-dev/web': patch
---

`request` takes more of what `fetch` and Playwright take. `body` accepts a `URLSearchParams`, a `FormData`, a `Blob`, an `ArrayBuffer`, or a typed array such as a `Buffer`, beside a string. `params` adds query parameters, which a step label never shows. `signal` ends a call when it aborts, with `ACTION_FAILED`. `failOnStatusCode` fails a call with `ACTION_FAILED` on a 4xx or 5xx answer, so a setup call needs no assertion. `headers` accepts a `Headers` or `[name, value]` entries, which can repeat a name. `WebResponse` gains `ok` and `statusText` on what `request`, `route.fetch()`, and `browser.waitForResponse()` return. They are optional in the type: `request` always sets them, and an `@e2e-dev/web` older than this release sets neither.

In `e2e mcp`, `run_code` has `request` in scope and its calls join the `test_lines` draft. A drafted line now writes an argument it cannot spell, such as a `FormData` or a `Buffer` passed to any fixture, as an expression that throws when the test runs. Before, it wrote `undefined`, and the line ran without the argument. A cancelled `run_code` call now also ends a call its code made before the first `await`. A failed `run_code` call now says a line that failed may have acted before it failed, as a `request` the server answered has. Before, it said the app was where the passing lines left it. The draft's test body now asks for a fixture that a function a line passes only names or reaches through `?.`, as in `const page = browser;`, where it left the fixture out before.

A `Secret` handle passed as the whole `headers` now fails with `POLICY_DENIED`. Before, its name and purpose were sent as headers.
