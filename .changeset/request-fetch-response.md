---
'e2e': minor
'@e2e-dev/core': minor
---

**Breaking:** Change `request` to return a Fetch `Response` as soon as headers arrive. The call timeout ends there. Read the body once, or call `clone()` before reading.

#### Migration

```diff
  const response = await request.get('/api/orders');
- const type = response.headers['content-type'];
- const cookies = response.headers['set-cookie']?.split('\n');
- const bytes = await response.body();
- const orders = await response.json();
+ const type = response.headers.get('content-type');
+ const cookies = response.headers.getSetCookie();
+ const copy = response.clone();
+ const bytes = Buffer.from(await response.bytes());
+ const orders = await copy.json();
```

Fetch's `json()` does not accept a type argument. Replace `response.json<T>()` with `response.json()`, then validate the result with `toMatchSchema`.

Upgrade `@e2e-dev/web` with `e2e`. Browser responses still use `WebResponse`. Engines that return `WebResponse` must now supply `ok` and `statusText`.

```diff
  return {
    status,
+   ok: status >= 200 && status <= 299,
+   statusText: message ?? '',
```

See [response readers](https://e2e.com/docs/reference/request#response).
