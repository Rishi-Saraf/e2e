# Changesets

Add a `.changeset/<slug>.md` file (or run `pnpm changeset`) for any
user-visible change to a published package under `packages/`.

Follow [`.dev/skills/writing-changesets/SKILL.md`](../.dev/skills/writing-changesets/SKILL.md)
for bump rules (`0.x` patch vs `**Breaking:**` minor), format (verb-led
one-sentence first line, code examples for new APIs, migration diffs for
breaking changes), and splitting files per package impact.
