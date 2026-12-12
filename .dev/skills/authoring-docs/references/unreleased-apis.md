# Unreleased APIs

Because the docs site deploys from `main`, mark any API or behavior change whose changeset is still pending in `.changeset/` with the exact `major.minor.patch` from `pnpm changeset status --verbose`:

```mdx
#### `targets`

Available from `e2e` 0.27.0.

Names of the config's targets the test runs on.
```

- Name `e2e` for runner or `@e2e-dev/core` changes (except `docs/core.mdx`, which names `@e2e-dev/core`), or the engine/integration package name (both if both are needed).
- Put the marker on its own line under a reference heading, at the end of a table cell for error codes/tools, or naturally inline in a guide sentence (not in summary tables).
- For changed behavior, say what older versions did: `Available from @e2e-dev/web 0.18.0; earlier releases resolved without moving.` Removals need no marker.
- Leave the marker in place after release instead of writing "coming soon". If a newer changeset shifts the pending version, update the marker (`pnpm docs:check` validates every version).
