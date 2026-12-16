import { describe, expect, it } from 'vitest';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { foldListing } from '@e2e-dev/core/lib/agent/screen-fold';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';

const rows = (count: number, depth = 2): string[] =>
  Array.from({ length: count }, (_, index) => `${' '.repeat(depth)}#r${String(index)} row "Row ${String(index)}"\n${' '.repeat(depth + 1)}#c${String(index)} cell "${String(index)}"`);
const keys = (count: number): string[] => Array.from({ length: count }, (_, index) => ` #k${String(index)} button "${String(index)}"`);

function screen(revision: string, lines: readonly string[]): ExecutorObservation {
  return { revision, text: lines.join('\n'), truncated: false, viewport: { width: 1280, height: 720 } };
}

describe('foldListing', () => {
  it('counts hidden nodes instead of listing them, and folds a long run of siblings', () => {
    const listing = ['#w1 window "Files"', ' #l1 list', ...rows(20), '  #h1 row "Old" [hidden]', '   #h2 cell "old" [hidden]', ' #b1 button "Open" [focused]'];
    expect(foldListing(listing.join('\n'))).toEqual({
      text: [
        '#w1 window "Files"',
        ' #l1 list',
        ...rows(20).slice(0, 6),
        '  … 12 more rows like these (24 lines folded)',
        ...rows(20).slice(18),
        '  … 2 hidden nodes (scrolled out or collapsed)',
        ' #b1 button "Open" [focused]',
      ].join('\n'),
      shown: 19,
      total: 45,
      overLimit: false,
    });
  });

  it('keeps a focused or selected member of a folded run listed, and folds the stretches on either side of it', () => {
    const marked = rows(20).map((line) => line.replace('#r10 row "Row 10"', '#r10 row "Row 10" [selected]').replace('#c14 cell "14"', '#c14 cell "14" [focused]'));
    const listing = ['#w1 window "Files"', ' #l1 list', ...marked];
    expect(foldListing(listing.join('\n')).text).toBe(
      [
        '#w1 window "Files"',
        ' #l1 list',
        ...marked.slice(0, 6),
        '  … 4 more rows like these (8 lines folded)',
        marked[10],
        '  … 3 more rows like these (6 lines folded)',
        marked[14],
        '  … 3 more rows like these (6 lines folded)',
        ...marked.slice(18),
      ].join('\n'),
    );
  });

  it('keeps nothing listed for a state so many nodes carry that it marks none of them', () => {
    const everywhere = rows(20).map((line) => line.replace(/(#c\d+ cell "\d+")$/, '$1 [focused]'));
    const folded = foldListing(['#w1 window "Files"', ' #l1 list', ...everywhere].join('\n')).text.split('\n');
    expect(folded).toContain('  … 12 more rows like these (24 lines folded)');
  });

  it.each([
    ['hidden siblings', [1, 2, 3].map((id) => `  #h${String(id)} row [selected hidden]`)],
    ['descendants of a hidden node', ['  #h1 row [hidden]', '   #h2 cell [selected]', '   #h3 cell [selected]', '   #h4 cell [selected]']],
  ])('keeps a visible selection when %s are selected', (_case, hidden) => {
    const marked = rows(20).map((line) => line.replace('#r10 row "Row 10"', '#r10 row "Row 10" [selected]'));
    const folded = foldListing(['#w1 window "Files"', ' #l1 list', ...marked, ...hidden].join('\n'));
    expect(folded.text.split('\n')).toContain('  #r10 row "Row 10" [selected]');
    expect(folded.text).toContain(`  … ${String(hidden.length)} hidden nodes (scrolled out or collapsed)`);
    expect(folded.total).toBe(42 + hidden.length);
  });

  it.each([3, 4])('keeps selected rows only if at most three visible rows carry the mark (%i marked)', (count) => {
    const marked = rows(20).map((line, index) => index >= 9 && index < 9 + count ? line.replace('\n', ' [selected]\n') : line);
    const folded = foldListing(['#w1 window "Files"', ' #l1 list', ...marked].join('\n'));
    expect(folded.text.match(/\[selected\]/g) ?? []).toHaveLength(count === 3 ? 3 : 0);
  });

  it('keeps a run of controls, such as a keypad or a soft keyboard, whole up to 60, and folds a longer one', () => {
    const keypad = ['#w1 window "Calc"', ...keys(60)].join('\n');
    expect(foldListing(keypad)).toEqual({ text: keypad, shown: 61, total: 61, overLimit: false });
    const long = foldListing(['#w1 window "Calc"', ...keys(61)].join('\n'));
    expect(long.text.split('\n')).toContain(' … 53 more buttons like these (53 lines folded)');
    expect(long.shown).toBe(9);
    const keyboard = ['#w1 window "Sign up"', ' #k1 keyboard', ...Array.from({ length: 32 }, (_, index) => `  #y${String(index)} key "${String.fromCodePoint(97 + (index % 26))}"`)].join('\n');
    expect(foldListing(keyboard).text).toBe(keyboard);
  });

  it('keeps medium-sized distinct navigation sidebars whole while folding wide outline rows, repeated unnamed items, and huge trees', () => {
    const sidebarItems = (count: number): string[] =>
      Array.from(
        { length: count },
        (_, index) =>
          `  #t${String(index)} treeitem "Section ${String(index)}"\n   #c${String(index)} cell\n    #x${String(index)} text "Section ${String(index)}"`,
      );
    const sidebar20 = ['#w1 window "System Settings"', ' #o1 tree "Sidebar"', ...sidebarItems(20)].join('\n');
    expect(foldListing(sidebar20).text).toBe(sidebar20);

    const listNav20 = [
      '#w1 window "App"',
      ' #l1 list "Navigation"',
      ...Array.from({ length: 20 }, (_, index) => `  #i${String(index)} listitem\n   #a${String(index)} link "Page ${String(index)}"`),
    ].join('\n');
    expect(foldListing(listNav20).text).toBe(listNav20);

    // Over 30 items still folds.
    const hugeTree = foldListing(['#w1 window "Files"', ' #o1 tree', ...sidebarItems(31)].join('\n'));
    expect(hugeTree.text.split('\n')).toContain('  … 23 more treeitems like these (69 lines folded)');

    // Wide multi-cell outline rows (like Activity Monitor's 10-cell process rows) still fold at 12.
    const processRows = Array.from({ length: 20 }, (_row, index) => [
      `  #p${String(index)} treeitem`,
      ...Array.from({ length: 10 }, (_cell, col) => `   #p${String(index)}c${String(col)} textbox column="Col ${String(col)}" value="v${String(index)}"`),
    ].join('\n'));
    const activityMonitor = foldListing(['#w1 window "Activity Monitor"', ' #o1 tree', ...processRows].join('\n'));
    expect(activityMonitor.text.split('\n')).toContain('  … 12 more treeitems like these (132 lines folded)');

    // Identical unnamed treeitems still fold at 12, even with distinct testid attributes.
    const unnamedTree = foldListing(['#w1 window "Tree"', ' #o1 tree', ...Array.from({ length: 20 }, (_, index) => `  #u${String(index)} treeitem`)].join('\n'));
    expect(unnamedTree.text.split('\n')).toContain('  … 12 more treeitems like these (12 lines folded)');

    const testIdOnlyTree = foldListing(
      ['#w1 window "Tree"', ' #o1 tree', ...Array.from({ length: 20 }, (_, index) => `  #u${String(index)} treeitem testid="row-${String(index)}"`)].join('\n'),
    );
    expect(testIdOnlyTree.text.split('\n')).toContain('  … 12 more treeitems like these (12 lines folded)');

    // Web <nav> lists stay unfolded up to 30 items, while ordinary <main> content feeds still fold at 12 so trailing controls stay visible.
    const webNav20 = [
      '#d1 document "App"',
      ' #n1 navigation "Primary"',
      '  #l1 list',
      ...Array.from({ length: 20 }, (_, index) => `   #i${String(index)} listitem\n    #a${String(index)} link "Page ${String(index)}"`),
    ].join('\n');
    expect(foldListing(webNav20).text).toBe(webNav20);

    const feedList = (prefix: string): string[] => [
      `  #${prefix}l list "Releases ${prefix}"`,
      ...Array.from(
        { length: 22 },
        (_, index) =>
          `   #${prefix}i${String(index)} listitem\n    #${prefix}h${String(index)} heading "Release ${prefix}-${String(index)}"\n    #${prefix}t${String(index)} text "Notes ${String(index)}"`,
      ),
    ];
    const dashboard = foldListing(
      ['#d1 document "Dashboard"', ' #m1 main', ...feedList('a'), ...feedList('b'), ...feedList('c'), '  #apply button "Apply filters"'].join('\n'),
    );
    expect(dashboard.text.split('\n')).toContain('  #apply button "Apply filters"');
    expect(dashboard.text.split('\n')).toContain('   … 14 more listitems like these (42 lines folded)');

    // Mobile screen -> application -> window -> list -> listitem is NOT a depth-0 desktop window, so mobile content lists still fold at 12.
    const mobileSection = (prefix: string): string[] => [
      `   #${prefix}c list "Section ${prefix}"`,
      ...Array.from(
        { length: 21 },
        (_, index) =>
          `    #${prefix}i${String(index)} listitem\n     #${prefix}a${String(index)} text "Ticker ${prefix}${String(index)}"\n     #${prefix}b${String(index)} text "$${String(index)}"\n     #${prefix}d${String(index)} text "+1%"`,
      ),
    ];
    const mobileApp = foldListing(
      ['#s1 screen', ' #a1 application "Stocks"', '  #w1 window', ...mobileSection('a'), ...mobileSection('b'), ...mobileSection('c'), '   #trade button "Trade"'].join('\n'),
    );
    expect(mobileApp.text.split('\n')).toContain('   #trade button "Trade"');
    expect(mobileApp.text.split('\n')).toContain('    … 13 more listitems like these (52 lines folded)');

    // Multiple compact web <main> trees and multiple desktop trees cannot exceed the shared nav budget or hide trailing controls.
    const permTree = (prefix: string): string[] => [
      `  #${prefix}t tree "Permissions ${prefix}"`,
      ...Array.from(
        { length: 23 },
        (_, index) =>
          `   #${prefix}i${String(index)} treeitem "Role ${prefix}${String(index)}"\n    #${prefix}a${String(index)} text "Read"\n    #${prefix}b${String(index)} text "Write"\n    #${prefix}c${String(index)} text "Admin"`,
      ),
    ];
    const webTrees = foldListing(['#d1 document "Admin"', ' #m1 main', ...permTree('a'), ...permTree('b'), ...permTree('c'), '  #apply button "Apply filters"'].join('\n'));
    expect(webTrees.text.split('\n')).toContain('  #apply button "Apply filters"');
    expect(webTrees.text.split('\n')).toContain('   … 15 more treeitems like these (60 lines folded)');

    const desktopMultiTrees = foldListing(['#w1 window "Admin"', ' #g1 group', ...permTree('a'), ...permTree('b'), ...permTree('c'), '  #apply button "Apply filters"'].join('\n'));
    expect(desktopMultiTrees.text.split('\n')).toContain('  #apply button "Apply filters"');

    // Four-column desktop outline rows (5 lines each) are tabular data, not navigation sidebars, so they fold at 12 and preserve trailing controls.
    const fourColRows = Array.from({ length: 24 }, (_row, index) => [
      `  #f${String(index)} treeitem`,
      `   #f${String(index)}a textbox column="Job" value="job-${String(index)}"`,
      `   #f${String(index)}b textbox column="Worker" value="w-${String(index)}"`,
      `   #f${String(index)}c textbox column="Status" value="ok"`,
      `   #f${String(index)}d textbox column="Priority" value="high"`,
    ].join('\n'));
    const propGroups = Array.from({ length: 12 }, (_group, groupIndex) => [
      ` #pg${String(groupIndex)} group "Props ${String(groupIndex)}"`,
      ...Array.from({ length: 11 }, (_text, textIndex) => `  #pt${String(groupIndex)}_${String(textIndex)} text "Field ${String(textIndex)}"`),
    ].join('\n'));
    const jobOutline = foldListing(['#w1 window "Jobs"', ' #o1 tree "Jobs"', ...fourColRows, ...propGroups, ' #apply button "Apply filters"'].join('\n'));
    expect(jobOutline.text.split('\n')).toContain('  … 16 more treeitems like these (80 lines folded)');
    expect(jobOutline.text.split('\n')).toContain(' #apply button "Apply filters"');
  });

  it('keeps a short run and a run broken by another role whole', () => {
    const listing = ['#w1 window "Files"', ' #l1 list', ...rows(12), '  #s1 separator', ...rows(12).map((line) => line.replaceAll('#r', '#q').replaceAll('#c', '#d'))].join('\n');
    expect(foldListing(listing).text).toBe(listing);
  });

  it('folds a run of role-less text holders as nodes', () => {
    const texts = Array.from({ length: 13 }, (_, index) => `  #t${String(index)} text="line ${String(index)}"`);
    const folded = foldListing(['#d1 document "Doc"', ' #p1 paragraph', ...texts].join('\n'));
    expect(folded.text.split('\n')).toContain('  … 5 more nodes like these (5 lines folded)');
  });

  it('counts a hidden root and everything under it, though nothing under it is marked hidden', () => {
    const listing = ['#w1 window "Old" [hidden]', ...rows(20, 1), '#w2 window "New"', ' #b1 button "Open"'];
    expect(foldListing(listing.join('\n'))).toEqual({
      text: ['#w2 window "New"', ' #b1 button "Open"', '… 41 hidden nodes (scrolled out or collapsed)'].join('\n'),
      shown: 2,
      total: 43,
      overLimit: false,
    });
  });

  it('caps the listing at 250 lines, its cap line and the truncation marker included', () => {
    const marker = '[observation truncated at the resolved observation byte limit]';
    const listing = ['#w1 window "Big"', ...Array.from({ length: 300 }, (_, index) => ` #g${String(index)} ${index % 2 === 0 ? 'group' : 'region'} "${String(index)}"\n  #x${String(index)} button "x"`), marker];
    const folded = foldListing(listing.join('\n'));
    const lines = folded.text.split('\n');
    expect(lines).toHaveLength(250);
    expect(lines[248]).toBe('… 353 more lines not shown.');
    expect(lines[249]).toBe(marker);
    expect(folded.shown).toBe(248);
    expect(folded.total).toBe(601);
    expect(foldListing(listing.slice(0, -1).join('\n')).text.split('\n')).toHaveLength(250);
  });

  it('caps the listing at 24,000 characters, its cap line included', () => {
    const long = 'x'.repeat(500);
    const listing = ['#w1 window "Long"', ...Array.from({ length: 100 }, (_, index) => ` #g${String(index)} ${index % 2 === 0 ? 'group' : 'region'} "${String(index)}"\n  #t${String(index)} text="${long}"`)];
    for (const width of [0, 1, 50, 94, 200]) {
      const folded = foldListing(listing.map((line) => line.replace('"Long"', `"${'L'.repeat(width)}"`)).join('\n'));
      expect(folded.text.length).toBeLessThanOrEqual(24_000);
      expect(folded.text.split('\n').at(-1)).toMatch(/^… \d+ more lines not shown\.$/);
    }
  });
});

describe('ScreenPresenter with fold', () => {
  const more = 'Read the rest in code.';
  const big = ['#w1 window "Files"', ' #l1 list', ...rows(20), ' #b1 button "Open"'];

  it('shows a whole screen folded, says how many nodes it shows, and how to read the rest', () => {
    const text = new ScreenPresenter({ fold: { more } }).initial(screen('b1', big));
    expect(text.split('\n')[0]).toBe('Current screen (revision b1, 43 nodes, 19 shown):');
    expect(text).toContain('  … 12 more rows like these (24 lines folded)');
    expect(text.endsWith(`\n${more}`)).toBe(true);
  });

  it('shows a screen nothing folds as it is, without the note', () => {
    const small = ['#w1 window "Calc"', ...keys(20)];
    expect(new ScreenPresenter({ fold: { more } }).initial(screen('b1', small))).toBe(`Current screen (revision b1, 21 nodes):\n${small.join('\n')}`);
  });

  it('shows a screen whole when folding would not make it shorter', () => {
    const small = ['#w1 window "Calc"', ...keys(20), ' #s1 splitter [disabled hidden]'];
    expect(new ScreenPresenter({ fold: { more } }).initial(screen('b1', small))).toBe(`Current screen (revision b1, 22 nodes):\n${small.join('\n')}`);
  });

  it('reports a change to a folded node by its id', () => {
    const presenter = new ScreenPresenter({ fold: { more } });
    presenter.initial(screen('b1', big));
    const changed = big.map((line) => line.replace('#c10 cell "10"', '#c10 cell "ten"'));
    expect(presenter.update(screen('b2', changed))).toContain('changed #c10 cell "ten" (was: #c10 cell "10")');
  });

  it('folds the whole screen an action result falls back to when most of the screen changed', () => {
    const presenter = new ScreenPresenter({ fold: { more } });
    presenter.initial(screen('b1', big));
    const replaced = big.map((line) => line.replaceAll('#r', '#s').replaceAll('#c', '#d'));
    const text = presenter.update(screen('b2', replaced));
    expect(text).toContain('Current screen (revision b2, 43 nodes, 19 shown):');
    expect(text).toContain('  … 12 more rows like these (24 lines folded)');
    expect(text.endsWith(`\n${more}`)).toBe(true);
  });

  it('never shows a screen over the cap whole, though its folded listing and note are no shorter', () => {
    const short = ['#w1 window', ...Array.from({ length: 259 }, (_, index) => ` #${String(index)} ${index % 2 === 0 ? 'group' : 'region'}`)];
    // A note as long as the one MCP gives makes the folded text the longer one.
    const text = new ScreenPresenter({ fold: { more: 'n'.repeat(200) } }).initial(screen('b1', short));
    expect(text.length).toBeGreaterThan(`Current screen (revision b1, 260 nodes):\n${short.join('\n')}`.length);
    expect(text.split('\n')[0]).toBe('Current screen (revision b1, 260 nodes, 249 shown):');
    expect(text).toContain('\n… 11 more lines not shown.\n');
  });

  it('never shows a screen over the cap whole, though folding brings it under the cap and its fold line and note are no shorter', () => {
    const short = ['#w1 window', ...Array.from({ length: 240 }, (_, index) => ` #${String(index)} ${index % 2 === 0 ? 'group' : 'region'}`), ...Array.from({ length: 14 }, (_, index) => ` #t${String(index)} row`)];
    const text = new ScreenPresenter({ fold: { more: 'n'.repeat(200) } }).initial(screen('b1', short));
    expect(text.length).toBeGreaterThan(`Current screen (revision b1, 255 nodes):\n${short.join('\n')}`.length);
    expect(text.split('\n')[0]).toBe('Current screen (revision b1, 255 nodes, 249 shown):');
    expect(text).toContain('\n … 6 more rows like these (6 lines folded)\n');
    expect(text).not.toContain('not shown');
  });

  it('leaves a presenter made without fold listing every node', () => {
    expect(new ScreenPresenter().initial(screen('b1', big))).toBe(`Current screen (revision b1, 43 nodes):\n${big.join('\n')}`);
  });
});
