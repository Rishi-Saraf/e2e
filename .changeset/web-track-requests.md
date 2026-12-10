---
'@e2e-dev/web': patch
---

Add `context.trackRequests()` for passive request logging and assertions, and `{ times }` on `context.route()`.

- `context.trackRequests(pattern?, { captureBodies? })` returns an `expect()`-able `RequestTracker` with `.requests()`, `.count`, `.first()`, `.last()`, `.at(i)`, cursor-based `.waitFor(predicate?, { stage?, timeout? })` (working after the triggering action), `.clear()`, `.stop()`, and `[Symbol.asyncDispose]()`.
- `expect(tracker)` supports auto-retrying `toHaveCount(n)` and `toHaveBeenCalled()` (with `.not` and `expect.soft`), failing fast when monotonic counts can no longer match.
- Bounded `http(s)` response bodies are buffered eagerly by default (`captureBodies: true`) so `response.body()`, `text()`, and `json()` keep working after navigation.
- `context.route(pattern, handler, { times })` limits a route to handling at most `times` matching requests before unregistering itself.
