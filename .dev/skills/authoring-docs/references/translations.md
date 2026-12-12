# Translations

`docs/<lang>/<path>.mdx` mirrors `docs/<path>.mdx`. Each language folder has its own `README.md` (glossary and style) and `navigation.json`.

- English is the source of truth; normal English edits need no translation edits (the site falls back to English for missing pages and labels).
- When you move or delete an English page, or rename a linked anchor, update the matching translated files and links so `pnpm docs:check` stays green.
- If you do update a translation, follow its `docs/<lang>/README.md` and match the English outline (headings, tabs, accordions by position) and code blocks.
