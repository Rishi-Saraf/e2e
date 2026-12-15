# Swahili docs

The Swahili translation of the e2e docs. The site serves each page here at
`/docs/sw/<path>`; a page without a translation shows the English page with a
notice. English stays the source of truth.

This translation is best effort. English changes don't wait for it, so a page
here can lag behind its English page until someone who reads Swahili updates
it. `pnpm docs:check` warns when a page's outline or code blocks differ from
the English page, or when `navigation.json` is missing a tab or group key or
carries one `docs/docs.json` no longer has. It does not catch changed English
prose or label text.

## Layout

- `docs/sw/<path>.mdx` translates `docs/<path>.mdx`: same path, same file name.
- `navigation.json` holds the Swahili labels for every tab and group in
  `docs/docs.json` (`tabs`, `groups`), keyed by the English label. The
  navigation order and pages come from `docs/docs.json`; there is no second
  navigation to keep in sync.
- Images, snippets, and `docs/examples/` are shared with the English pages.

## Updating a translation

1. Translate the text: prose, frontmatter `title`, `description`, and
   `sidebarTitle`, and the human-readable attributes of components (`title`
   on `<Card>`, `<Accordion>`, `<Tab>`, `<Step>`, and the text inside `<Note>`,
   `<Warning>`, `<Tip>`).
2. Keep the outline: the same headings (h1 to h4) at the same levels in the
   same order, the same `<Tab>` and `<Accordion>` elements in the same order,
   and every `id="..."`. The site gives a translated heading the English
   heading's id by position, so links and the language switcher land on the
   same section. `pnpm docs:check` (`scripts/check-docs-translations.ts`) warns
   when the outline drifts.
3. Leave code alone: fenced code blocks (including comments and fence titles),
   inline code, URLs, link targets, and `#anchors` stay exactly as on the
   English page. `pnpm docs:check` warns when a code block differs. Links stay
   docs-root relative (`/quickstart#install`); the site points them at the
   Swahili pages.
4. Keep snippet imports relative to the translated file by adding one `..`
   level for `docs/sw/`: `./snippets/x.jsx` becomes `../snippets/x.jsx` at the
   docs root, and `../snippets/x.jsx` becomes `../../snippets/x.jsx` under a
   nested folder such as `docs/sw/ci/`.

When you update a page, bring its outline, code, and labels in line with the
English page, including changes English made since. An English placeholder
heading is fine until someone translates it; deleting the translated page
falls back to English. When an English page moves or is deleted, its
translation moves or goes with it in the same change.

After applying a GitHub review suggestion on wrapped prose, reread the whole
paragraph against the English page. `pnpm docs:check` fails if a line repeats
the end of the line above it, but it cannot detect a silently dropped sentence.

## Style

- Do not translate word for word. Prioritize natural, fluent Swahili phrasing
  over literal accuracy, while keeping every fact, caveat, and detail from the
  original page in the same section. Split a long English sentence into two
  rather than chaining relative clauses (*-ambo-*, *-po-*, *-ko-*).
- Plain, concise technical Swahili (Kiswahili sanifu), readable in Kenya and
  Tanzania alike. Prefer active verbs over passive or noun-heavy phrasing.
- Address the reader in the second-person singular: singular imperatives
  ("Sakinisha kifurushi", "Endesha test") and *wewe*, *yako*, *-ku-*
  ("unaweza", "inakusaidia"), not plural *-ni* imperatives ("Sakinisheni")
  and not impersonal passives ("Kinapaswa kusakinishwa").
- Keep a technical term in English when developers read it more easily in
  English than in a Swahili coinage: *test*, *cache*, *locator*, *fixture*,
  *workflow*, *pull request*, *commit*, *deep link*, *snapshot*, *viewport*,
  *headless*, *timeout*, *build*, *deploy*. Use Swahili where the word is
  standard and clear (*kivinjari*, *kifaa*, *programu*, *picha ya skrini*,
  *usanidi*, *seva*, *toleo*, *hatua*, *lengo*, *ripoti*). Use *ajenti*
  (plural *maajenti*) for an AI agent.
- English loanwords take class 9/10 agreement: "test hii", "test zote",
  "test inapita", "cache inahifadhi". *Ajenti* takes animate class 1/2
  agreement: "ajenti anatekeleza", "maajenti wanaandika".
- Never attach a Swahili prefix or suffix to a product name, an acronym, or
  inline code. Put a Swahili noun before it and link with the associative
  (*-a*): "usanidi wa e2e", "faili ya `e2e.config.ts`", "hatua ya `agent.act`",
  "seva ya MCP". Use *kwenye* or *katika* for location ("kwenye CI", not
  "CI-ni"). A bare product name as a subject takes class 9: "e2e inaendesha",
  "Playwright inadhibiti kivinjari".
- Avoid calques and machine-translation phrasing: "inadhibiti kivinjari" for
  "drives a browser", not a word-for-word rendering of "drive".
- Headings and titles use sentence case, like the English pages: only the
  first word and proper names start with a capital letter.
- Use straight double quotes ("...") in prose, as the English pages do. Inline
  code and code blocks keep their own quotes.
- Do not use en dashes or em dashes anywhere in the locale. Use a colon,
  comma, parentheses, or a plain hyphen (`-`) instead, and write numeric
  ranges with words ("sekunde 10 hadi 16").
- Keep product, package, and API names in English: e2e, Playwright,
  `@e2e-dev/web`, MCP, CI, GitHub Actions, Pixel Fold. Keep literal CLI option
  labels such as **Web**, **Mobile**, and **Skip for now** unchanged so readers
  can match them in the terminal.
- Translate prose in exported prompt strings (such as `setupPrompt` on
  `quickstart.mdx`), keeping commands, code, and URLs unchanged. Code inside
  fenced blocks stays unchanged, including comments and prompt strings.
- Link to a reference page as "marejeleo ya X" or "marejeleo ya API ya X" in
  prose.

| English | Swahili |
| --- | --- |
| app, application | programu |
| open source | chanzo huria |
| test, test suite | test, kundi la test |
| end-to-end test | test ya end-to-end |
| agent, agentic | ajenti (maajenti), -a ajenti |
| AI, artificial intelligence | AI (akili bandia) |
| agent step | hatua ya ajenti |
| agent turn | zamu ya ajenti |
| deterministic | deterministic (matokeo yale yale kila mara) |
| engine | engine |
| runner | runner |
| fixture | fixture |
| harness | harness |
| locator | locator |
| matcher | matcher |
| step | hatua |
| goal | lengo (malengo) |
| assertion, check | assertion, ukaguzi |
| target | target (not *lengo*, which is a goal) |
| cache, replay cache | cache, replay cache |
| strict cache mode | hali ya strict cache |
| recording | rekodi |
| replay (verb) | kucheza tena (replay) |
| hand-off (to the agent) | kumkabidhi ajenti |
| executor | executor |
| provider | mtoa huduma (provider) |
| hosted browser, hosted device | hosted browser, hosted device |
| device | kifaa (vifaa) |
| simulator, emulator | simulator, emulator |
| real device, physical device | kifaa halisi |
| lease (a device) | kukodi |
| launch arguments | launch arguments |
| permissions | ruhusa |
| warm-up | warm-up |
| daemon | daemon |
| bundle ID | bundle ID |
| test ID | test ID |
| tap, swipe | kugusa, kutelezesha (`tap`, `swipe` stay as code names) |
| keychain | keychain |
| deep link | deep link |
| worker | worker |
| retry | kujaribu tena (retry) |
| flaky test | flaky test |
| attempt | jaribio |
| run (noun), run (verb) | uendeshaji, kuendesha |
| trace, trace page | trace, ukurasa wa trace |
| artifact | artifact |
| report, reporter | ripoti, reporter |
| credentials | vitambulisho vya kuingia |
| secret | siri (secret) |
| redact | kuficha |
| session | session |
| judge | judge model (`judge`) |
| verdict | uamuzi |
| decision model | decision model |
| coding agent | ajenti wa kuandika code |
| skill, e2e skill | skill, skill ya e2e |
| plugin | plugin |
| prompt | prompt |
| wizard | wizard ya usanidi |
| bug bash | bug bash |
| visual testing | test za mwonekano (visual testing) |
| self-healing tests | test zinazojirekebisha |
| user flow | mtiririko wa mtumiaji |
| flow | mtiririko |
| pull request | pull request |
| commit (verb) | kufanya commit |
| mock | mock |
| config, configuration | usanidi, faili ya config |
| flag (CLI) | flag |
| MCP server | seva ya MCP |
| debugging | utatuzi wa hitilafu (debugging) |
| screenshot | picha ya skrini |
| snapshot | snapshot |
| semantic tree | semantic tree |
| accessibility tree | accessibility tree |
| viewport | viewport |
| headed, headless | headed, headless |
| browser | kivinjari (vivinjari) |
| build, debug build, release build | build, debug build, release build |
| deploy, deployment | deploy |
| staging, production | staging, production |
| preview (deployment) | preview |
| timeout | timeout |
| CI job, workflow | job ya CI, workflow |
| shard, sharding | shard, sharding |
| required check | ukaguzi wa lazima (required check) |
| merge queue | merge queue |
| affected tests | test zilizoathiriwa |
| exit code | exit code |
| subscription | usajili (subscription) |
| sign in | kuingia |
| dev server | dev server |
| reference (docs) | Marejeleo (tab, cards); marejeleo ya X (prose) |
| Next (closing heading) | Hatua zinazofuata |
