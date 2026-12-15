# Reference pages

Pages under `docs/reference/` use the Next.js API reference layout (see `docs/reference/app.mdx` and `docs/reference/screen.mdx` for examples):

Frontmatter -> short intro -> minimal example -> `## Reference` (optional `### <Group>` -> summary table -> `#### <entry>`, or `### <entry>` for a single group) -> explanatory `##` sections -> `## Types` -> `## Examples` -> `## Related`.

- Always open with `## Reference`. Use `###` (one group) or `####` (multi-group) for entries so they show up in "On this page". Any linked `#####` heading needs `<a id="<slug>" />` above it. Keep exact wording on headings other pages link to.
- **Summary tables**: `Name | Returns` (methods/functions/fixtures), `Option | Type | Default` (options/fields), `Name | Description` (commands/tools/hooks/matchers/reporters). Link the first column, skip an Example column, and keep cells short (no full sentences). Standalone data tables (env vars, error codes) keep their own columns.
- **Entries**: lead with what the member does in plain English (plus the `Available from ...` line if unreleased), show a short example with `// default: ...` comments, list accepted values, and add a `| Throws | When |` table using public error codes only. Keep TypeScript blocks to clean signatures without JSDoc, and skip Version History and internal implementation details.
- **Keep every fact**: trimming a reference page merges duplicates and tightens prose, never drops options, defaults, limits, or error codes. Verify every claim against `packages/*/src`.
