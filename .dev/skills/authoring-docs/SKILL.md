---
name: authoring-docs
description: Use when writing, editing, rewriting, or shortening any page on the docs site (docs/**/*.mdx), including reference pages, vendor integrations, and docs updates in fix or feature PRs, or when editing or deciding whether a change belongs in skills/.
metadata:
  internal: true
---

# Authoring docs

Write like a teammate explaining the tool over coffee: clear, direct, and easy to skim. Readers look at headings, first sentences, code blocks, and tables, then get back to their code.

Good model pages in this repo: `docs/quickstart.mdx` and `docs/explore.mdx`. For consumer skills under `skills/`, see [Consumer skills](#consumer-skills-skills) below.

## Voice: sound human, skip the internals

Two things ruin docs fast: robotic phrasing and implementation details nobody asked for.

- **Write from the user's side only.** Talk about what the user writes, runs, and sees. Leave out internal protocols, accessibility trees, helper names, internal error codes, and how a feature was built unless the user configures it.
- **Sound natural, not telegraphic.** Use contractions (`don't`, `it's`, `you'll`), vary sentence length, and flow ideas together instead of stacking clipped 8-word stubs. Run the [unslop](../../../.claude/skills/unslop/SKILL.md) pass, and avoid em dashes, en dashes, curly quotes, and AI filler (`simply`, `just`, `seamlessly`, `robust`, `leverage`, `ensure`).

```text
Robot + internals:
  When the tab has no page to go back to, `back` throws `NOT_ACTIONABLE`
  (surfaced as `ACTION_FAILED`). In Chromium, CDP history is checked first.

Human + user-focused:
  `context.back()` fails with `ACTION_FAILED` when there's no previous page
  in the tab's history, leaving the URL unchanged.
```

## Where a fact goes

Most bug fixes need no docs or skill edits at all. Put a fact only where a user or agent actually needs it:

- **Nowhere (skip docs and skills)**: implementation details, bugfix caveats, internal mechanics, race/recovery details, and unimportant edge cases that don't change how a user writes or debugs code (e.g. "Blocking the event loop does not extend the test timeout", worker shutdown ordering, or confirming that expected behavior works after a fix). Keep those in tests and the PR body.
- **Guide (`docs/*.mdx`)**: what most readers actually do on the happy path - setup, common options, and default behavior.
- **Reference (`docs/reference/`)**: public API details a user needs when using a feature - options, defaults, real limits, meaningful platform constraints, and public error codes. See [references/reference-pages.md](references/reference-pages.md).
- **Consumer skill (`skills/*/SKILL.md`)**: only high-leverage, always-needed routing and behavioral rules (see [Consumer skills](#consumer-skills-skills)). Almost no bug fix or new option belongs here.

When fixing a bug, edit docs or a skill only if an existing line now says something false, and fix that line in place. For a new feature, add a couple of sentences and one example to the guide, then link to `docs/reference/` for the rest. Only add an edge case to `docs/reference/` (or an `Accordion`) if a user would actually hit it and change their code or debugging because of it.

## Keeping guides tight

Whenever a guide section grows by a paragraph or more, do a quick tightening pass on that section: cut internals and edge cases (move edge cases to `docs/reference/` first), merge anything said twice, and fold optional paths into an `Accordion`. Double-check every shortened sentence against `src/` so you don't drop a real caveat.

## Structure and MDX components

Keep a simple flow: frontmatter (`title` and `description`, never `icon:`) -> short 1-3 sentence intro -> task headings (`##`, at most one `###` level, fast path first, no "Overview"/"Details") -> `## Next` with 2-4 `CardGroup` links. Aim for roughly one screen per heading.

Use the right MDX component when it reduces clutter:
- `CodeGroup` with `npm`, `pnpm`, and `bun` tabs for every shell block running `npx` or `npm install`/`ci` (`docs:check` enforces this).
- `Tabs` for mutually exclusive paths (OS, platform, auth) - never nest tabs.
- `Steps` for ordered setup, `Accordion` for optional examples or quirks, `ShowMore` (with a unique `id`) for long secondary procedures.
- `Fold` wraps a run of sibling headings on any page into collapsible rows, each holding everything under its heading.
- `Note` (at most one per section) for requirements, `Warning` only for data loss or leaked secrets.

Don't hide a required step inside an `Accordion` or `ShowMore`. Indent bullet lists inside JSX tags at least as far as the tag itself so MDX compiles cleanly.

## Site checks and special pages

- **Navigation**: keep `docs/docs.json` flat (no nested groups; icons on groups only; redirects for moved pages; preserve linked anchors).
- **Vendor pages** (`docs/integrations/`, `docs/ci/`, `docs/migrate/`, except `index.mdx`): require the vendor's real SVG logo on every linking card plus an overview card.
- **Live docs (`docs-live`)**: always target `main`, never `docs-live`. `e2e.com` deploys from `docs-live` (force-synced on npm release; release-independent docs fixes cherry-pick automatically from `main`). Keep docs-only fixes out of unreleased feature PRs, and don't add `Available from <pkg> <x.y.z>` markers for pending APIs.
- **Copy agent prompt**: add when an agent can complete the task end to end ([references/copy-agent-prompt.md](references/copy-agent-prompt.md)).
- **Translations**: English is source of truth; normal English edits don't require updating `docs/<lang>/` unless you move/delete a page or rename a linked anchor ([references/translations.md](references/translations.md)).
- **Code examples**: full examples live in `docs/examples/`, registered in `scripts/check-docs-examples.ts`, and must pass `pnpm --filter @e2e-dev/docs typecheck` and `pnpm docs:check`.

## Consumer skills (`skills/`)

`skills/e2e/SKILL.md` loads into a coding agent's context on every task. Every extra line dilutes the rules that actually prevent recurring mistakes, while the full version-matched docs already ship in `node_modules/e2e/docs/`.

**Put in a skill:**
- **Docs routing**: short `Task -> doc file` rows in the table when a whole topic or page needs to be discoverable.
- **High-frequency behavioral rules**: habits agents reliably get wrong across normal tasks without being told up front (e.g. open the app first, prefer `agent.act`, arrange -> act -> assert, isolate tests, never put secrets in test code, fast debug loop commands).
- **Corrections**: edit an existing rule, command, or example only when a change would otherwise make the skill say something false.

**Never put in a skill:**
- **Implementation details, bugfix caveats, and unimportant edge cases** (e.g. "Blocking the event loop does not extend the test timeout", concurrent call ordering, internal recovery behavior) - leave these out of `docs/` too; they belong only in tests and the PR body.
- **API specs, option lists, reserved names, or platform quirks** (e.g. dumping `launch()` options and constraints, or desktop window filter rules) - if user-important, put them in `docs/` or `docs/reference/` and let the routing table point there.
- **One-off feature details** an agent only needs when using that feature - document them in `docs/` if useful and rely on the routing table.

Litmus test: if leaving a line out would not cause an agent to make a recurring mistake on normal tasks (assuming it reads the relevant doc page), leave it out of `skills/` - and don't add it to `docs/` either unless a user actually needs to know it. Run `pnpm plugins:sync` after any edit under `skills/` so `plugins/e2e/skills/` stays in sync.
