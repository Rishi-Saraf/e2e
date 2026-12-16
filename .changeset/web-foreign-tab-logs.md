---
'@e2e-dev/web': patch
---

Fix failed requests, error responses, and navigations from other tabs of a persistent browser context (`connect.reconnectEndpoint`, or a provider with `scope: 'attempt'`) showing up in `app.logs` and the trace. They are now left out, along with the popups those tabs open, as those tabs' console messages and page errors already were.
