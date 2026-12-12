---
name: authoring-docs
description: Use when writing, editing, rewriting, or shortening any page on the docs site (docs/**/*.mdx), including reference pages, vendor integrations, unreleased APIs, and docs updates in fix or feature PRs.
metadata:
  internal: true
---

# Authoring docs

Write like a teammate explaining the tool over coffee: clear, direct, and easy to skim. Readers look at headings, first sentences, code blocks, and tables, then get back to their code.

Good model pages in this repo: `docs/quickstart.mdx` and `docs/explore.mdx`. (This skill is for `docs/**/*.mdx`, not `skills/e2e/`.)

## Voice: sound human, skip the internals

Two things ruin docs fast: robotic phrasing and implementation details nobody asked for.

- **Write from the user's side only.** Talk about what the user writes, runs, and sees. Leave out internal protocols, accessibility trees, helper names, internal error codes, and how a feature was built unless the user configures it.
- **Sound natural, not telegraphic.** Use contractions (`don't`, `it's`, `you'll`), vary sentence length, and flow ideas together instead of stacking clipped 8-word stubs. Run the [unslop](../../../.claude/skills/unslop/SKILL.md) pass, and avoid em dashes, en dashes, curly quotes, and AI filler (`simply`, `just`, `seamlessly`, `robust`, `leverage`, `ensure`).

```text
Robot + internals:
  When the tab has no page to go back to, `back` throws `NOT_ACTIONABLE`
  (surfaced as `ACTION_FAILED`). In Chromium, CDP history is checked first.
  Available from `@e2e-dev/web` 0.18.0. Earlier releases resolve without moving.

Human + user-focused:
  `context.back()` fails with `ACTION_FAILED` when there's no previous page
  in the tab's history, leaving the URL unchanged. (Available from
  `@e2e-dev/web` 0.18.0; earlier releases resolved without navigating.)
```

## Where a fact goes

Guides stay short because edge cases live in `docs/reference/`:

- **Guide (`docs/*.mdx`)**: what most readers actually do on the happy path - setup, common options, and default behavior.
- **Reference (`docs/reference/`)**: every option, edge case, limit, browser/platform quirk, and error code. See [references/reference-pages.md](references/reference-pages.md).
- **Never in docs**: internals, architecture history, or why a bug happened. Those belong in the PR body.

When fixing a bug, edit a guide only if it now says something false, and replace the sentence in place. For a new feature, add a couple of sentences and one example to the guide, then link to `docs/reference/` for the rest. If a reviewer asks to document an edge case, add it to the reference entry (or an `Accordion`), not guide prose.

## Keeping guides tight

Whenever a guide section grows by a paragraph or more, do a quick tightening pass on that section: cut internals and edge cases (move edge cases to `docs/reference/` first), merge anything said twice, and fold optional paths into an `Accordion`. Double-check every shortened sentence against `src/` so you don't drop a real caveat.

## Structure and MDX components

Keep a simple flow: frontmatter (`title` and `description`, never `icon:`) -> short 1-3 sentence intro -> task headings (`##`, at most one `###` level, fast path first, no "Overview"/"Details") -> `## Next` with 2-4 `CardGroup` links. Aim for roughly one screen per heading.

Use the right MDX component when it reduces clutter:
- `CodeGroup` with `npm`, `pnpm`, and `bun` tabs for every shell block running `npx` or `npm install`/`ci` (`docs:check` enforces this).
- `Tabs` for mutually exclusive paths (OS, platform, auth) - never nest tabs.
- `Steps` for ordered setup, `Accordion` for optional examples or quirks, `ShowMore` (with a unique `id`) for long secondary procedures.
- `Note` (at most one per section) for requirements, `Warning` only for data loss or leaked secrets.

Don't hide a required step inside an `Accordion` or `ShowMore`. Indent bullet lists inside JSX tags at least as far as the tag itself so MDX compiles cleanly.

## Site checks and special pages

- **Navigation**: keep `docs/docs.json` flat (no nested groups; icons on groups only; redirects for moved pages; preserve linked anchors).
- **Vendor pages** (`docs/integrations/`, `docs/ci/`, `docs/migrate/`, except `index.mdx`): require the vendor's real SVG logo on every linking card plus an overview card.
- **Unreleased APIs**: mark any pending API or behavior change with `Available from <pkg> <x.y.z>.` from `pnpm changeset status --verbose` ([references/unreleased-apis.md](references/unreleased-apis.md)).
- **Copy agent prompt**: add when an agent can complete the task end to end ([references/copy-agent-prompt.md](references/copy-agent-prompt.md)).
- **Translations**: English is source of truth; normal English edits don't require updating `docs/<lang>/` unless you move/delete a page or rename a linked anchor ([references/translations.md](references/translations.md)).
- **Code examples**: full examples live in `docs/examples/`, registered in `scripts/check-docs-examples.ts`, and must pass `pnpm --filter @e2e-dev/docs typecheck` and `pnpm docs:check`.
