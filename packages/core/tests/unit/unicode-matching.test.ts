import { describe, expect, it } from 'vitest';
import { launch } from '../../src/core/index.ts';
import { defineEngine, resolveExpression, type EngineScreen, type SemanticNode } from '../../src/engine/index.ts';
import { compareText, compileTextMatcher, matchesText, normalizeText, toTextPattern } from '../../src/internal/text.ts';

const UNTITLED_NFC = '무제 7';
const UNTITLED_NFD = UNTITLED_NFC.normalize('NFD');
const SETTINGS_NFC = '누르기 속도, 손쉬운 사용';
const SETTINGS_NFD = SETTINGS_NFC.normalize('NFD');
const APPLE_ACCOUNT_NFC = 'Apple 계정';
const APPLE_ACCOUNT_NBSP = 'Apple\u00A0계정';
const APPLE_ACCOUNT_NFD_NBSP = `Apple\u00A0${'계정'.normalize('NFD')}`;
const MACBOOK_NFC = 'MacBook Pro 16';
const MACBOOK_NBSP = 'MacBook\u00A0Pro 16';

/** Builds a minimal semantic node for locator resolution tests. */
function node(id: string, fields: Omit<SemanticNode, 'ref'>): SemanticNode {
  return { ref: { id, revision: '' }, ...fields };
}

/** Builds an in-memory windowed engine serving the given screens and semantic tree. */
function windowedEngine(screens: EngineScreen[], tree: readonly SemanticNode[]) {
  const byId = new Map(screens.map((screen) => [screen.id, screen]));
  return defineEngine({
    name: 'unicode-fake',
    version: '1.0.0',
    platform: 'macos',
    start: async () => ({
      launch: async () => ({
        observe: async () => ({
          root: node('root', { role: 'window', children: tree }),
          viewport: { width: 800, height: 600 },
        }),
        locate: async (expression) => resolveExpression(expression, tree),
        screens: {
          list: async () => ({ screens, primaryId: screens[0]?.id, activeId: screens[0]?.id }),
          focus: async () => undefined,
          close: async () => undefined,
          title: async ({ screenId }) => {
            const target = screenId === undefined || screenId === 'first' ? screens[0] : byId.get(screenId);
            return target?.title ?? '';
          },
        },
        dispose: async () => undefined,
      }),
      dispose: async () => undefined,
    }),
  });
}

describe('Unicode NFC/NFD and NBSP text matching', () => {
  it('distinguishes raw NFD from NFC and preserves NFD in normalizeText', () => {
    expect(UNTITLED_NFD).not.toBe(UNTITLED_NFC);
    expect(SETTINGS_NFD).not.toBe(SETTINGS_NFC);
    // normalizeText collapses whitespace without rewriting Unicode normalization form.
    expect(normalizeText(` ${UNTITLED_NFD} `)).toBe(UNTITLED_NFD);
    expect(normalizeText(APPLE_ACCOUNT_NFD_NBSP)).toBe(`Apple ${'계정'.normalize('NFD')}`);
  });

  it('matches NFD and NFC strings in both directions, including with NBSP', () => {
    expect(matchesText(UNTITLED_NFD, toTextPattern(UNTITLED_NFC))).toBe(true);
    expect(matchesText(UNTITLED_NFC, toTextPattern(UNTITLED_NFD))).toBe(true);
    expect(matchesText(SETTINGS_NFD, toTextPattern(SETTINGS_NFC))).toBe(true);
    expect(matchesText(SETTINGS_NFC, toTextPattern(SETTINGS_NFD))).toBe(true);
    expect(matchesText(APPLE_ACCOUNT_NBSP, toTextPattern(APPLE_ACCOUNT_NFC))).toBe(true);
    expect(matchesText(APPLE_ACCOUNT_NFD_NBSP, toTextPattern(APPLE_ACCOUNT_NFC))).toBe(true);
    expect(matchesText(MACBOOK_NBSP, toTextPattern(MACBOOK_NFC))).toBe(true);
    expect(matchesText(MACBOOK_NFC, toTextPattern(MACBOOK_NBSP))).toBe(true);
  });

  it('matches non-exact substrings and contains/ignoreCase comparisons across NFD/NFC and NBSP', () => {
    expect(matchesText(SETTINGS_NFD, toTextPattern('손쉬운 사용', { exact: false }))).toBe(true);
    expect(matchesText(SETTINGS_NFC, toTextPattern('손쉬운 사용'.normalize('NFD'), { exact: false }))).toBe(true);
    expect(matchesText(APPLE_ACCOUNT_NFD_NBSP, toTextPattern('apple 계정', { exact: false }))).toBe(true);

    const contains = { mode: 'contains', normalize: true } as const;
    expect(compareText(SETTINGS_NFD, toTextPattern('누르기 속도'), contains)).toBe(true);
    expect(compareText(APPLE_ACCOUNT_NFD_NBSP, toTextPattern('Apple 계정'), contains)).toBe(true);
    // Latin NFD combining mark vs NFC uppercase with ignoreCase.
    expect(compareText('cafe\u0301', toTextPattern('CAFÉ'), { mode: 'equals', normalize: true, ignoreCase: true })).toBe(true);
    // Greek uppercase whose lowercase decomposes (`ΜΑΪ́ΟΥ` -> `μαΐου`) still matches canonically equivalent lowercase.
    const greekUpper = 'Μαΐου'.normalize('NFD').toUpperCase();
    const greekLowerNfd = 'Μαΐου'.normalize('NFD').toLowerCase();
    expect(matchesText(greekUpper, toTextPattern(greekLowerNfd, { exact: false }))).toBe(true);
    expect(compareText(greekUpper, toTextPattern(greekLowerNfd), { mode: 'equals', normalize: true, ignoreCase: true })).toBe(true);
  });

  it('leaves raw comparisons untouched when normalize is false', () => {
    const raw = { mode: 'equals', normalize: false } as const;
    expect(compareText(UNTITLED_NFD, toTextPattern(UNTITLED_NFC), raw)).toBe(false);
    expect(compareText(UNTITLED_NFD, toTextPattern(UNTITLED_NFD), raw)).toBe(true);
    expect(compareText(APPLE_ACCOUNT_NBSP, toTextPattern(APPLE_ACCOUNT_NFC), raw)).toBe(false);
  });

  it('matches RegExp patterns across NFD/NFC and NBSP without corrupting escape sequences', () => {
    expect(compileTextMatcher(toTextPattern(/^무제 7$/))(UNTITLED_NFD)).toBe(true);
    expect(compileTextMatcher(toTextPattern(/손쉬운 사용/))(SETTINGS_NFD)).toBe(true);
    expect(compileTextMatcher(toTextPattern(/^Apple 계정$/))(APPLE_ACCOUNT_NFD_NBSP)).toBe(true);
    expect(compileTextMatcher(toTextPattern(/^MacBook Pro 16$/))(MACBOOK_NBSP)).toBe(true);
    // NFD RegExp against NFC and NFD candidates.
    const nfdRegex = new RegExp(`^${UNTITLED_NFD}$`);
    expect(compileTextMatcher(toTextPattern(nfdRegex))(UNTITLED_NFC)).toBe(true);
    expect(compileTextMatcher(toTextPattern(nfdRegex))(UNTITLED_NFD)).toBe(true);
    // A combining mark immediately after `\s` must not compose into `\ś`.
    const escaped = compileTextMatcher(toTextPattern(new RegExp('^a\\s\u0301b$')));
    expect(escaped('a \u0301b')).toBe(true);
    expect(escaped('aśb')).toBe(false);

    // Quantifiers, character classes, lookaheads, and named capture backreferences stay intact.
    const combiningAcute = '\u0301';
    const optionalCombining = compileTextMatcher(toTextPattern(new RegExp(`^Cafe${combiningAcute}?$`, 'u')));
    expect(optionalCombining('Cafe')).toBe(true);
    expect(optionalCombining(`Cafe${combiningAcute}`)).toBe(true);
    expect(optionalCombining('Caf')).toBe(false);

    const rangeClass = compileTextMatcher(toTextPattern(new RegExp(`^[a-z${combiningAcute}]+$`, 'u')));
    expect(rangeClass('£')).toBe(false);
    expect(rangeClass(`cafe${combiningAcute}`)).toBe(true);

    const negatedClass = compileTextMatcher(toTextPattern(new RegExp(`^[^e${combiningAcute}]+$`, 'u')));
    expect(negatedClass('e')).toBe(false);
    expect(negatedClass('abc')).toBe(true);

    const lookaheadCombining = compileTextMatcher(toTextPattern(new RegExp('^(?=\u0338).$', 'u')));
    expect(lookaheadCombining('\u0338')).toBe(true);
    expect(lookaheadCombining('a')).toBe(false);

    const namedBackref = compileTextMatcher(toTextPattern(new RegExp(`^(?<cafe${combiningAcute}>.)\\k<cafe${combiningAcute}>$`, 'u')));
    expect(namedBackref('aa')).toBe(true);
    expect(namedBackref('ab')).toBe(false);

    // Negative lookahead with a decomposed literal does not match its excluded NFD input.
    const negativeLookahead = compileTextMatcher(toTextPattern(new RegExp(`^(?!Cafe${combiningAcute}$).+$`, 'u')));
    expect(negativeLookahead(`Cafe${combiningAcute}`)).toBe(false);
    expect(negativeLookahead('Other')).toBe(true);

    // Non-quantifier literal `{...}` does not block NFC normalization, while numeric quantifiers still protect their atom.
    const literalBraceKorean = compileTextMatcher(toTextPattern(new RegExp('^무제{version}$'.normalize('NFD'))));
    expect(literalBraceKorean('무제{version}')).toBe(true);
    const literalBraceLatin = compileTextMatcher(toTextPattern(new RegExp(`^Cafe${combiningAcute}{draft}$`)));
    expect(literalBraceLatin('Café{draft}')).toBe(true);
    const numericQuantifier = compileTextMatcher(toTextPattern(new RegExp(`^Cafe${combiningAcute}{2}$`, 'u')));
    expect(numericQuantifier(`Cafe${combiningAcute}${combiningAcute}`)).toBe(true);
    expect(numericQuantifier('CaféCafé')).toBe(false);

    // Escaped decomposed forms still match NFD candidates without falsely matching NFC text.
    expect(compileTextMatcher(toTextPattern(new RegExp('^cafe\\u0301$', 'u')))('cafe\u0301')).toBe(true);
    expect(compileTextMatcher(toTextPattern(new RegExp('^cafe\\p{M}$', 'u')))('cafe\u0301')).toBe(true);
    expect(compileTextMatcher(toTextPattern(new RegExp('^cafe\\p{M}$', 'u')))('café')).toBe(false);
    expect(compileTextMatcher(toTextPattern(new RegExp('^[\\u1100-\\u11ff]+$', 'u')))('무제'.normalize('NFD'))).toBe(true);
    expect(compileTextMatcher(toTextPattern(new RegExp('^[\\u1100-\\u11ff]+$', 'u')))('무제')).toBe(false);
    expect(compileTextMatcher(toTextPattern(new RegExp('^100\\u2126$', 'u')))('100\u2126')).toBe(true);
    expect(compileTextMatcher(toTextPattern(/^[^가-힣]+$/))('한글')).toBe(false);
  });

  it('supports whitespace-only normalization without Unicode NFC folding when normalizeUnicode is false', () => {
    const wsOnly = { mode: 'equals', normalize: true, normalizeUnicode: false } as const;
    expect(compareText('  /a  b  ', toTextPattern('/a b'), wsOnly)).toBe(true);
    expect(compareText('/cafe\u0301', toTextPattern('/café'), wsOnly)).toBe(false);
    expect(compareText('/cafe\u0301', toTextPattern(/^\/café$/), wsOnly)).toBe(false);
    expect(compareText('/cafe\u0301', toTextPattern('/cafe\u0301'), wsOnly)).toBe(true);
  });

  it('resolves all locator query kinds and filters against macOS NFD and NBSP trees', async () => {
    const searchPlaceholderNfd = '검색어\u00A0입력'.normalize('NFD');
    const testIdNfd = `항목\u00A0${'선택'.normalize('NFD')}`;
    const valueNfd = '저장된\u00A0값'.normalize('NFD');
    const saveNfc = '저장하기';
    const saveNfd = saveNfc.normalize('NFD');
    const tree: readonly SemanticNode[] = [
      node('apple-btn', { role: 'button', name: APPLE_ACCOUNT_NFD_NBSP, text: APPLE_ACCOUNT_NFD_NBSP }),
      node('macbook-item', { role: 'listitem', name: MACBOOK_NBSP, text: MACBOOK_NBSP }),
      node('settings-text', { role: 'text', name: SETTINGS_NFD, text: SETTINGS_NFD }),
      node('doc-field', {
        role: 'textbox',
        name: UNTITLED_NFD,
        value: valueNfd,
        testId: testIdNfd,
        attributes: { placeholder: searchPlaceholderNfd },
      }),
      node('nfc-btn', { role: 'button', name: saveNfc, text: saveNfc }),
    ];

    const engine = windowedEngine([{ id: 'w1', title: UNTITLED_NFD }], tree);
    await using context = await launch(engine);
    const { screen } = context;

    // getByRole (NFC query against NFD+NBSP, NFD query against NFC, RegExp)
    expect(await screen.getByRole('button', { name: APPLE_ACCOUNT_NFC }).count()).toBe(1);
    expect(await screen.getByRole('button', { name: /^Apple 계정$/ }).count()).toBe(1);
    expect(await screen.getByRole('button', { name: saveNfd }).count()).toBe(1);
    expect(await screen.getByRole('listitem', { name: MACBOOK_NFC }).count()).toBe(1);

    // getByText (NFC query against NFD, exact and non-exact, RegExp)
    expect(await screen.getByText(SETTINGS_NFC).count()).toBe(1);
    expect(await screen.getByText('손쉬운 사용', { exact: false }).count()).toBe(1);
    expect(await screen.getByText(/^누르기 속도/).count()).toBe(1);

    // getByLabel
    expect(await screen.getByLabel(UNTITLED_NFC).count()).toBe(1);
    expect(await screen.getByLabel(APPLE_ACCOUNT_NFC).count()).toBe(1);

    // getByPlaceholder
    expect(await screen.getByPlaceholder('검색어 입력').count()).toBe(1);
    expect(await screen.getByPlaceholder(/^검색어 입력$/).count()).toBe(1);

    // getByTestId
    expect(await screen.getByTestId('항목 선택').count()).toBe(1);
    expect(await screen.getByTestId(/^항목 선택$/).count()).toBe(1);

    // getByDisplayValue
    expect(await screen.getByDisplayValue('저장된 값').count()).toBe(1);

    // filter({ hasText, hasNotText })
    expect(await screen.getByRole('button').filter({ hasText: APPLE_ACCOUNT_NFC }).count()).toBe(1);
    expect(await screen.getByRole('button').filter({ hasNotText: APPLE_ACCOUNT_NFC }).count()).toBe(1);

    // Raw values remain preserved on textContent(), allTextContents(), inputValue(), and screen.title().
    expect(await screen.getByText(SETTINGS_NFC).textContent()).toBe(SETTINGS_NFD);
    expect(await screen.getByText(SETTINGS_NFC).allTextContents()).toEqual([SETTINGS_NFD]);
    expect(await screen.getByLabel(UNTITLED_NFC).inputValue()).toBe(valueNfd);
    expect(await context.screen.title()).toBe(UNTITLED_NFD);
  });

  it('matches NFD and NBSP window titles in context.waitForScreen and context.screens', async () => {
    const screens: EngineScreen[] = [
      { id: 'w1', title: UNTITLED_NFD },
      { id: 'w2', title: APPLE_ACCOUNT_NFD_NBSP },
      { id: 'w3', title: MACBOOK_NBSP },
      { id: 'w4', title: SETTINGS_NFC },
    ];
    const engine = windowedEngine(screens, []);
    await using context = await launch(engine);

    const untitled = await context.waitForScreen({ title: UNTITLED_NFC });
    expect(await untitled.title()).toBe(UNTITLED_NFD);

    const apple = await context.waitForScreen({ title: APPLE_ACCOUNT_NFC });
    expect(await apple.title()).toBe(APPLE_ACCOUNT_NFD_NBSP);

    const macbook = await context.waitForScreen({ title: MACBOOK_NFC });
    expect(await macbook.title()).toBe(MACBOOK_NBSP);

    // Vice versa: NFD query matching an NFC window title, plus RegExp matching NFD/NBSP titles.
    const settings = await context.waitForScreen({ title: SETTINGS_NFD });
    expect(await settings.title()).toBe(SETTINGS_NFC);

    expect(await context.waitForScreen({ title: /^무제 \d+$/ })).toBe(untitled);
    expect(await context.waitForScreen({ title: /^Apple 계정$/ })).toBe(apple);
    expect(await context.waitForScreen({ title: new RegExp(`^${SETTINGS_NFD}$`) })).toBe(settings);

    expect(await context.screens({ title: UNTITLED_NFC })).toEqual([untitled]);
    expect(await context.screens({ title: APPLE_ACCOUNT_NFC })).toEqual([apple]);
    expect(await context.screens({ title: /^MacBook Pro/ })).toEqual([macbook]);
    // Raw-title RegExps (such as patterns built from screen.title() with literal NBSP or raw whitespace) keep matching.
    expect(await context.screens({ title: new RegExp(`^${MACBOOK_NBSP}$`) })).toEqual([macbook]);
    expect(await context.waitForScreen({ title: new RegExp(`^${APPLE_ACCOUNT_NFD_NBSP}$`, 'u') })).toBe(apple);
  });

  it('prefers an exact verbatim title match in waitForScreen for strings and RegExps when normalized-equivalent windows are open', async () => {
    const screens: EngineScreen[] = [
      { id: 'w1', title: 'Quarterly  Report', location: 'https://example.test/double' },
      { id: 'w2', title: 'Quarterly\u00A0Report', location: 'https://example.test/nbsp' },
      { id: 'w3', title: 'Quarterly Report', location: 'https://example.test/exact' },
      { id: 'w4', title: 'Report  Q1 ', location: 'https://example.test/q1' },
    ];
    const engine = windowedEngine(screens, []);
    await using context = await launch(engine);

    const exactString = await context.waitForScreen({ title: 'Quarterly Report' });
    expect(await exactString.title()).toBe('Quarterly Report');

    const exactRegexp = await context.waitForScreen({ title: /^Quarterly Report$/u });
    expect(await exactRegexp.title()).toBe('Quarterly Report');

    // URL filter still constrains the verbatim pass so a non-matching URL falls back to the matching normalized window.
    const urlFiltered = await context.waitForScreen({ title: /^Quarterly Report$/u, url: /\/nbsp$/ });
    expect(await urlFiltered.title()).toBe('Quarterly\u00A0Report');

    expect(await context.screens({ title: /  Q1 $/ })).toHaveLength(1);
  });

  it('keeps distinct NFC and NFD DOM testIds separate under textQuery: "text" while normalizing native testIds', () => {
    const nfcBtn = node('btn-nfc', { role: 'button', text: 'First', testId: 'café' });
    const nfdBtn = node('btn-nfd', { role: 'button', text: 'Second', testId: 'cafe\u0301' });
    const byString = { kind: 'query', query: { kind: 'testId', value: toTextPattern('café') } } as const;
    const byRegexp = { kind: 'query', query: { kind: 'testId', value: toTextPattern(/^café$/u) } } as const;

    // DOM-backed engines (such as Electron) keep distinct data-testid spellings separate.
    expect(resolveExpression(byString, [nfcBtn, nfdBtn], { textQuery: 'text' }).map((m) => m.ref.id)).toEqual(['btn-nfc']);
    expect(resolveExpression(byRegexp, [nfcBtn, nfdBtn], { textQuery: 'text' }).map((m) => m.ref.id)).toEqual(['btn-nfc']);

    // Native accessibility trees (desktop, mobile) normalize Unicode NFC on testId.
    expect(resolveExpression(byString, [nfcBtn, nfdBtn]).map((m) => m.ref.id)).toEqual(['btn-nfc', 'btn-nfd']);
  });
});
