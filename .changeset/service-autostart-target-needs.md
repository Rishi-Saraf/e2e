---
'e2e': patch
---

Add `autoStart` to `defineService` and `needs` to targets so a service starts only for the targets that use it.

```ts
const payments = defineService({
  autoStart: false,
  async *start() {
    yield { url: 'http://127.0.0.1:4010' };
  },
});

export default defineConfig({
  services: { payments },
  targets: [
    { name: 'shop', engine: web(), needs: ['payments'], app: { url: 'http://localhost:3000' } },
    { name: 'blog', engine: web(), app: { url: 'http://localhost:3001' } },
  ],
});
```

With `autoStart: false`, `e2e run` and `e2e explore` start the service only when a target running tests lists it in `needs`, and `e2e mcp` starts it only for sessions on those targets. Other targets get `undefined`, and setting `targets` on a test narrows `services` to match.

See [Start a service for some targets](https://e2e.com/docs/services#start-a-service-for-some-targets).
