---
'@e2e-dev/core': patch
'e2e': patch
---

Add an optional `labels` option to `resolveExpression` in `@e2e-dev/core/engine` and `e2e/engine` so engines can supply a node's associated labels.

When `labels` is set, `label` queries match the strings it returns instead of `node.name`. Engines that omit it keep the current behavior.

```ts
resolveExpression(expression, nodes, {
  labels: (node) => labelsByNode.get(node.ref.id),
});
```

See [resolveExpression](https://e2e.com/docs/reference/engine#resolveexpression).
