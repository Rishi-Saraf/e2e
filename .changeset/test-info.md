---
'e2e': minor
---

**Breaking:** Pass `TestInfo` or `WorkerInfo` as a new argument to the `TestFn`, `SetupFn`, `TestHookFn`, `SuiteHookFn`, and `FixtureFn` callback types. Code that defines tests, hooks, and fixtures keeps compiling; code that calls a value of one of these types directly now passes the info argument.

#### Migration

```diff
  function wrap(body: TestFn<Pick<TestFixtures, 'app'>>): TestFn<Pick<TestFixtures, 'app'>> {
-   return async ({ app }) => body({ app });
+   return async ({ app }, testInfo) => body({ app }, testInfo);
  }
```

`TestFn` and `SetupFn` take `testInfo` second, `TestHookFn` and `SuiteHookFn` take their info second, and `FixtureFn` takes it third, after `use`.

Add `test.info()`, the `testInfo` and `workerInfo` arguments, the `TEST_WORKER_INDEX` and `TEST_PARALLEL_INDEX` environment variables, and test annotations.

```ts
test('checks out', { annotation: { type: 'issue', description: 'https://example.com/1' } }, async ({ app }, testInfo) => {
  testInfo.annotations.push({ type: 'worker', description: String(testInfo.workerIndex) });
  await app.open('/cart');
});
```

- Tests, `test.setup`, `test.each`, `test.for`, `beforeEach`, `afterEach`, and test-scoped fixtures receive `TestInfo`: the test's identity, `target`, `config`, `retry`, `repeatEachIndex`, `workerIndex`, `parallelIndex`, `timeout`, `duration`, `expectedStatus`, `status`, `error`, `errors`, `annotations`, `outputDir`, and `outputPath()`.
- `beforeAll`, `afterAll`, and worker-scoped fixtures receive `WorkerInfo`: `workerIndex`, `parallelIndex`, `target`, and `config`.
- `status`, `error`, and `errors` are set before `afterEach` hooks and fixture teardowns run, with secrets redacted.
- `{ annotation }` on `describe`, `test`, and `test.setup`, and entries pushed to `testInfo.annotations`, are redacted and written to `report.json`, JUnit, CTRF, Markdown, `trace.md`, and the list reporter.

See [`test.info`](https://e2e.com/docs/reference/test#test-info) and [`annotation`](https://e2e.com/docs/reference/test#annotation).
