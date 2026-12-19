/** Anchors: the step's delta as relocatable descriptors, both what appeared and what vanished. */

import { describe, expect, it } from 'vitest';
import { deltaEvidenced, deltaMismatch, describeDelta } from '@e2e-dev/core/lib/cache/anchors';
import { MAX_TRACE_ANCHORS } from '@e2e-dev/core/lib/cache/trace';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { createRedactor } from '@e2e-dev/core/lib/internal/redact';
import { redactedNodes } from '../helpers/redacted.ts';

function nodes(list: SemanticNode[]): ReadonlyMap<string, RedactedNode> {
  return redactedNodes(list);
}

function node(id: string, fields: Omit<SemanticNode, 'ref'>): SemanticNode {
  return { ref: { id, revision: 'r' }, ...fields };
}

const appeared = (start: ReadonlyMap<string, RedactedNode>, end: ReadonlyMap<string, RedactedNode>) => describeDelta(start, end, false).appeared;
const none = nodes([]);

const heading = node('h', { role: 'heading', name: 'Playbooks' });
const emptyMarker = node('m0', { role: 'status', name: 'Marker', text: 'empty' });
const savedMarker = node('m1', { role: 'status', name: 'Marker', text: 'saved' });
const row = node('r', { role: 'link', name: 'PB-Twin-Alpha', selector: 'a[href="/pb/1"]' });
const toast = node('t', { text: 'Playbook saved' });
// A flow editor's node: a box only a test id minted per node identifies.
const mintedA = 'rf__node-3f9c2a1b-7d4e-4c1a-9b2e-0a1b2c3d4e5f';
const mintedB = 'rf__node-8e21d0c4-5b6a-4f3e-8d2c-1a0b9c8d7e6f';
const canvasNode = (id: string, testId: string) => node(id, { role: 'box', testId });

describe('describeDelta', () => {
  it('keeps what appeared and what vanished, compared by descriptor rather than by id', () => {
    const start = nodes([heading, emptyMarker]);
    const end = nodes([
      // Same heading, freshly minted id: not a delta.
      node('h2', { role: 'heading', name: 'Playbooks' }),
      savedMarker,
      row,
      toast,
    ]);
    expect(describeDelta(start, end, false)).toEqual({
      appeared: [
        { role: 'status', name: 'Marker', text: 'saved' },
        { role: 'link', name: 'PB-Twin-Alpha' },
        { text: 'Playbook saved' },
      ],
      gone: [{ role: 'status', name: 'Marker', text: 'empty' }],
    });
  });

  it('still checks all candidates sharing a field and accepts extra fields on the end node', () => {
    const start = nodes([
      node('a', { role: 'button', name: 'Open', testId: 'old' }),
      node('b', { role: 'textbox', name: 'City', value: 'Paris' }),
    ]);
    const end = nodes([
      node('c', { role: 'link', name: 'Open' }),
      node('d', { role: 'button', name: 'Open', text: 'Open details', testId: 'new' }),
      node('e', { role: 'textbox', name: 'Country', value: 'Paris' }),
    ]);
    expect(describeDelta(start, end, false).gone).toEqual([{ role: 'textbox', name: 'City', value: 'Paris' }]);
  });

  it('still finds a field after its test id changes when several controls share its name and value', () => {
    const start = nodes([node('a', { role: 'textbox', name: 'Quantity', value: '0', testId: 'old' })]);
    const end = nodes([
      node('b', { role: 'textbox', name: 'Price', value: '0' }),
      node('c', { role: 'button', name: 'Quantity', value: '0' }),
      node('d', { role: 'textbox', name: 'Quantity', value: '0', testId: 'new', text: 'Units' }),
    ]);
    expect(describeDelta(start, end, false).gone).toEqual([]);
  });

  it('records a removal as what vanished, so a delete has something to check', () => {
    const itemA = node('a', { role: 'listitem', name: 'Item A' });
    const itemB = node('b', { role: 'listitem', name: 'Item B' });
    expect(describeDelta(nodes([heading, itemA, itemB]), nodes([heading, itemB]), false)).toEqual({
      appeared: [],
      gone: [{ role: 'listitem', name: 'Item A' }],
    });
  });

  it('records the states a step set on a control it left on screen', () => {
    const off = node('s1', { role: 'switch', name: 'Email notifications', states: { checked: false, focused: false } });
    const on = node('s2', { role: 'switch', name: 'Email notifications', states: { checked: true, focused: true } });
    // Focus is where the pointer went, not what the step did.
    expect(describeDelta(nodes([heading, off]), nodes([heading, on]), false)).toEqual({
      appeared: [{ role: 'switch', name: 'Email notifications', states: ['checked'] }],
      gone: [{ role: 'switch', name: 'Email notifications' }],
    });
  });

  it('strips the structural selector and drops nodes nothing could relocate', () => {
    const end = nodes([
      row,
      node('icon', { role: 'button', selector: 'tr:nth-child(3) button' }),
      node('blank', { role: 'generic' }),
    ]);
    const anchors = appeared(none, end);
    expect(anchors).toEqual([{ role: 'link', name: 'PB-Twin-Alpha' }]);
    expect(JSON.stringify(anchors)).not.toContain('selector');
  });

  it('deduplicates repeated descriptors and caps each side at the anchor limit in document order', () => {
    const list = Array.from({ length: MAX_TRACE_ANCHORS + 4 }, (_, index) => node(`n${index}`, { role: 'listitem', text: `Row ${index}` }));
    const end = nodes([...list, node('dup', { role: 'listitem', text: 'Row 0' })]);
    const delta = describeDelta(none, end, false);
    expect(delta.appeared).toHaveLength(MAX_TRACE_ANCHORS);
    expect(delta.appeared[0]).toEqual({ role: 'listitem', text: 'Row 0' });
    expect(delta.appeared.at(-1)).toEqual({ role: 'listitem', text: `Row ${MAX_TRACE_ANCHORS - 1}` });
    expect(describeDelta(end, none, false).gone).toEqual(delta.appeared);
  });

  it('records the value a step typed into a field, redacted, and never a secure field\'s', () => {
    const redact = createRedactor(new Map([['token', 'tok_9f8e7d6c5b4a3210']]));
    const empty = node('e0', { role: 'textbox', name: 'Email' });
    const typed = node('e1', { role: 'textbox', name: 'Email', value: 'ada@example.test' });
    const leaked = node('k1', { role: 'textbox', name: 'Key', value: 'tok_9f8e7d6c5b4a3210' });
    const end = redactedNodes([typed, leaked], { redact, redactCut: redact });
    expect(describeDelta(nodes([empty]), end, false)).toEqual({
      appeared: [
        { role: 'textbox', name: 'Email', value: 'ada@example.test' },
        { role: 'textbox', name: 'Key', value: '<secret:token>' },
      ],
      gone: [{ role: 'textbox', name: 'Email' }],
    });
  });

  it('never carries a secure value or secret plaintext', () => {
    const redact = createRedactor(new Map([['password', 'hunter2']]));
    const end = redactedNodes(
      [
        node('pw', { role: 'textbox', name: 'Password', value: 'hunter2', states: { secure: true } }),
        node('echo', { text: 'you typed hunter2' }),
      ],
      { redact, redactCut: redact },
    );
    const anchors = describeDelta(none, end, false).appeared;
    expect(JSON.stringify(anchors)).not.toContain('hunter2');
    expect(anchors).toEqual([
      { role: 'textbox', name: 'Password' },
      { text: 'you typed <secret:password>' },
    ]);
  });

  it('puts announcements first, then leaves, then containers, which only repeat their children', () => {
    // Ten list items, each a container over one text leaf, plus a status line
    // after the list: 21 new descriptors for a cap of 8. The observation index
    // holds parents and children alike, in document order.
    const flattened: SemanticNode[] = [];
    for (let index = 0; index < 10; index += 1) {
      const label = node(`t${index}`, { text: `Todo ${index}` });
      flattened.push(node(`li${index}`, { role: 'listitem', name: `Todo ${index}Delete Todo ${index}`, children: [label] }), label);
    }
    flattened.push(node('status', { role: 'status', text: 'Report ready' }));
    const anchors = appeared(none, nodes(flattened));
    expect(anchors).toHaveLength(MAX_TRACE_ANCHORS);
    // The app's own announcement of the outcome is never what the cap cuts.
    expect(anchors[0]).toEqual({ role: 'status', text: 'Report ready' });
    expect(anchors.slice(1)).toEqual(Array.from({ length: MAX_TRACE_ANCHORS - 1 }, (_, index) => ({ text: `Todo ${index}` })));
  });

  it('does not mistake a re-minted test id for a new node', () => {
    const before = node('t1', { role: 'button', name: 'Start sync', testId: 'toggle-r1-2' });
    const after = node('t2', { role: 'button', name: 'Start sync', testId: 'toggle-r2-2' });
    const effect = node('e', { text: 'Activate plan is on' });
    expect(appeared(nodes([before]), nodes([after, effect]))).toEqual([{ text: 'Activate plan is on' }]);
    // A node only its test id identifies still counts by that id.
    const idOnly = node('x', { role: 'generic', testId: 'spinner' });
    expect(appeared(none, nodes([idOnly]))).toEqual([{ role: 'generic', testId: 'spinner' }]);
  });

  describe('a node only a minted test id identifies', () => {
    const added = node('s', { role: 'status', name: 'Node added' });

    it('is skipped while a stable anchor remains, whatever minted the id', () => {
      for (const testId of [mintedA, 'rf__node-cjld2cjxh0000qzrmn831i7rn', 'rf__node-652f1c3e9b1e8a0012345678', 'rf__node-1697040000000']) {
        expect(appeared(nodes([heading]), nodes([heading, canvasNode('n', testId), added]))).toEqual([{ role: 'status', name: 'Node added' }]);
      }
    });

    it('is kept when nothing stable appeared, for the replay to check by its shape', () => {
      expect(appeared(nodes([heading]), nodes([heading, canvasNode('n', mintedA)]))).toEqual([{ role: 'box', testId: mintedA }]);
    });

    it('is no change when it re-rendered under a new id, or joined others of its shape', () => {
      expect(describeDelta(nodes([heading, canvasNode('a', mintedA)]), nodes([heading, canvasNode('b', mintedB), added]), false)).toEqual({
        appeared: [{ role: 'status', name: 'Node added' }],
        gone: [],
      });
      expect(describeDelta(nodes([heading, canvasNode('a', mintedA)]), nodes([heading, canvasNode('a', mintedA), canvasNode('b', mintedB)]), false)).toEqual({
        appeared: [],
        gone: [],
      });
    });

    it('leaves a test id that only numbers its node, and a named node, as they were', () => {
      const numbered = ['todo-item-12', 'rf__node-dndnode_0', 'product-trail-mix-1000', 'otp-input-5'].map((testId, index) => canvasNode(`i${String(index)}`, testId));
      const named = node('d', { role: 'button', name: 'Delete', testId: mintedA });
      expect(appeared(nodes([heading]), nodes([heading, ...numbered, named, added]))).toHaveLength(6);
    });
  });

  it('skips text that cannot read the same twice while a stable anchor remains', () => {
    const end = nodes([
      heading,
      node('k', { text: 'sk_b1bccf4e03c5_...' }),
      node('c', { text: '6 days 23 hours remaining' }),
      node('d', { text: 'Added Sep 8, 2026' }),
      node('i', { text: '2026-09-08' }),
      node('w', { text: '17:42' }),
      node('q', { text: 'Done in 321ms' }),
      node('s', { text: '11' }),
      node('n', { text: 'Release pipeline' }),
    ]);
    expect(appeared(nodes([heading]), end)).toEqual([{ text: 'Release pipeline' }]);
  });

  it('keeps volatile anchors when nothing stable appeared, so the replay hands off rather than passing blind', () => {
    const end = nodes([heading, node('k', { text: 'sk_b1bccf4e03c5_...' })]);
    expect(appeared(nodes([heading]), end)).toEqual([{ text: 'sk_b1bccf4e03c5_...' }]);
    const symbolEnd = nodes([heading, node('s', { text: 'aB3!kQ9#xZ2$mN7%' })]);
    expect(appeared(nodes([heading]), symbolEnd)).toEqual([{ text: 'aB3!kQ9#xZ2$mN7%' }]);
  });

  it('skips server-generated secrets containing punctuation symbols while stable anchors remain', () => {
    const start = nodes([node('new-user', { role: 'button', name: 'New user' })]);
    for (const secret of [
      'aB3!kQ9#xZ2$mN7%',
      'Xk7q-R2p_Lm9Tz4w',
      '!9kL@m2$pQ7#xZ',
      'Xk7qR2p!Lm9Tz4',
      'k9!m2@p7#q4$r8%t',
      'dG9rZW4xMjM0NTY3ODkw+aB/c=',
      '/aB3+kQ9/xZ2+mN7',
      '/aB3kQ9/xZ2mN7pQ',
      'rT5(kL9)mP2[wQ7]',
      '"aB3!kQ9#xZ2."',
      'Temporary password: "aB3!kQ9#xZ2$mN7%".',
    ]) {
      const end = nodes([
        node('title', { role: 'heading', name: 'Temporary password' }),
        node('secret', { text: secret }),
        node('done', { role: 'button', name: 'Done' }),
      ]);
      expect(describeDelta(start, end, false).appeared).toEqual([
        { role: 'heading', name: 'Temporary password' },
        { role: 'button', name: 'Done' },
      ]);
    }
  });

  it('does not mistake emails, URLs, paths, packages, redaction markers, prices, shortcuts, or query strings for symbol secrets', () => {
    const stable = [
      'alice2026@example.com',
      '(alice2026@example.com)',
      '(alice2026@example.com',
      'alice2026@example.com)',
      '"alice2026@example.com."',
      'Remove alice2026@example.com?',
      'Alice <alice2026@example.com>',
      'https://api2.example.com/v1?a=1',
      '/api/v2/settings',
      '/Users/Alice/v2/app.ts',
      'C:\\Users\\Alice\\v2\\config.json',
      '<secret:db1>',
      '@e2e-dev/core',
      'react-native@0.76.5',
      'v12.34.56-beta.1',
      'price=$19.99/mo',
      'Total: $1,299.00/month!',
      'page=1&sort=asc',
      'Ctrl+Shift+F12',
      '1920x1080@60Hz',
      '100%Guaranteed!',
      'Order#1234567',
      'Step(1/10):Save',
    ];
    const start = nodes([heading]);
    for (const text of stable) {
      const end = nodes([heading, node('item', { text }), node('ok', { role: 'status', text: 'Saved' })]);
      expect(appeared(start, end)).toEqual([{ role: 'status', text: 'Saved' }, { text }]);
    }
  });

  it('reads an alert whose countdown ticked during the step as the alert that stayed', () => {
    const banner = (id: string, minutes: number) => node(id, { role: 'alert', text: `Session expires in ${String(minutes)} minutes` });
    expect(describeDelta(nodes([heading, banner('a', 5)]), nodes([heading, banner('b', 4), toast]), false)).toEqual({
      appeared: [{ text: 'Playbook saved' }],
      gone: [],
    });
  });

  it('keeps every alert, whatever its text, since a replay is checked for alerts it raised', () => {
    const end = nodes([heading, node('a', { role: 'alert', text: 'Session expires at 17:42' }), node('n', { text: 'Release pipeline' })]);
    expect(appeared(nodes([heading]), end)).toEqual([{ role: 'alert', text: 'Session expires at 17:42' }, { text: 'Release pipeline' }]);
  });

  it('does not mistake progress, versions, short ids, or a named counter for volatile text', () => {
    const end = nodes([
      heading,
      node('a', { text: '3 / 30 steps' }),
      node('b', { text: 'v2.2.1' }),
      node('c', { text: 'E2E workspace 00d8365e' }),
      node('d', { role: 'status', name: 'Counter', text: '1' }),
      node('e', { text: 'Marketing 12' }),
      node('f', { text: 'Mayor 3' }),
      node('g', { text: 'Augusta 3' }),
      node('h', { text: '12 Marketing' }),
    ]);
    expect(appeared(nodes([heading]), end)).toHaveLength(8);
  });

  it('keeps a count the step made appear, which is its result, and skips one that only moved or that came with another route, which is the data', () => {
    const imported = nodes([heading, node('i', { role: 'status', text: '3 records imported' }), node('p', { text: 'Showing 1 to 9 of 9 results' })]);
    expect(appeared(nodes([heading]), imported)).toEqual([{ role: 'status', text: '3 records imported' }, { text: 'Showing 1 to 9 of 9 results' }]);
    // The same screen opened by a link: its counts are what the list holds today.
    expect(describeDelta(nodes([heading]), nodes([...imported.values(), node('n', { text: 'Imported records' })]), true).appeared).toEqual([
      { text: 'Imported records' },
    ]);
    // A tally that was there before the step and reads another number after it grows with every run's leftovers.
    const before = nodes([heading, node('c0', { text: '41 items' })]);
    const after = nodes([heading, node('c1', { text: '42 items' }), node('n', { text: 'Item added' })]);
    expect(describeDelta(before, after, false)).toEqual({ appeared: [{ text: 'Item added' }], gone: [{ text: '41 items' }] });
  });

  it.each([
    ['41件', '42件'],
    ['41 件', '42 件'],
    ['41個', '42個'],
    ['41項目', '42項目'],
    ['41筆', '42筆'],
    ['共 41 条', '共 42 条'],
    ['41个', '42个'],
    ['41项', '42项'],
    ['41笔', '42笔'],
    ['총 41건', '총 42건'],
    ['41 개', '42 개'],
    ['41개', '42개'],
    ['共 41 条记录', '共 42 条记录'],
    ['41개의 결과', '42개의 결과'],
    ['41行', '42行'],
    ['41행', '42행'],
    ['41 개의 상품', '42 개의 상품'],
    ['41件 表示中', '42件 表示中'],
    ['全41件中', '全42件中'],
    ['41件の結果', '42件の結果'],
    ['共 41 条结果', '共 42 条结果'],
    ['41件記録しました', '42件記録しました'],
    ['共 41 筆結果', '共 42 筆結果'],
    ['41筆記錄', '42筆記錄'],
    ['41件を表示', '42件を表示'],
    ['41件が見つかりました', '42件が見つかりました'],
    ['41件は削除済み', '42件は削除済み'],
    ['41件も', '42件も'],
    ['41건이 검색되었습니다', '42건이 검색되었습니다'],
    ['41개가 있습니다', '42개가 있습니다'],
    ['41건을 처리했습니다', '42건을 처리했습니다'],
    ['41개를 선택', '42개를 선택'],
    ['41건은 처리되었습니다', '42건은 처리되었습니다'],
    ['41개는 품절', '42개는 품절'],
    ['41건도 확인', '42건도 확인'],
    ['41件です', '42件です'],
    ['41件でした', '42件でした'],
    ['全41件です。', '全42件です。'],
    ['총 41건입니다', '총 42건입니다'],
    ['41건이에요', '42건이에요'],
    ['41건이었습니다', '42건이었습니다'],
    ['41개예요', '42개예요'],
    ['41개였습니다', '42개였습니다'],
  ])('reads %s becoming %s, a count with a CJK counter, the way it reads an English one', (from, to) => {
    const before = nodes([heading, node('c0', { text: from })]);
    const after = nodes([heading, node('c1', { text: to }), node('n', { text: 'Item added' })]);
    expect(describeDelta(before, after, false)).toEqual({ appeared: [{ text: 'Item added' }], gone: [{ text: from }] });
  });

  it('skips a CJK count on a screen the step navigated to', () => {
    const listed = nodes([heading, node('p', { text: '全9件中 1〜9件を表示' }), node('n', { text: 'インポートしたレコード' })]);
    expect(describeDelta(nodes([heading]), listed, true).appeared).toEqual([{ text: 'インポートしたレコード' }]);
  });

  it.each([
    'ThinkPad X1笔记本电脑',
    'ThinkPad X1 筆記型電腦',
    'iPhone 15个人版',
    '3個人版',
    '3개월 무료 체험이 시작되었습니다',
    '3个月会员已开通',
    '3個月會員已開通',
    '第3条 個人情報の取扱い',
    '2024 개발자 컨퍼런스',
    '2025 건강검진 결과',
    '2024 행사 일정',
    'iPhone 15 개봉기',
    '2 行动计划',
    '2024 行程安排',
    '3行目を編集',
    '2024 行业报告',
    '2024 行業報告',
    '3 行動計画',
    '1 个性化设置',
    '3個性派',
    '2 条件满足',
    '3件目の注文',
    '3個目のボタン',
    '3 笔记本',
    'X13个',
    '2024 项目计划',
    '2024 筆電',
    '1 行星',
    '3条款',
    '15 個体',
    '2025건강검진',
    '2024개발자',
    '3개국어',
    '3行で書く',
    '2024 개도국 지원',
    '3行でも読める',
    '3行ですべて書く',
    '3個ですぐ届く',
    '2行でしたためる',
    '2024 개입 사례',
    '2024 건이동 안내',
  ])('keeps %s on a screen the step navigated to, since the digits are not a count', (text) => {
    const opened = nodes([heading, node('p', { text }), node('n', { text: 'インポートしたレコード' })]);
    expect(describeDelta(nodes([heading]), opened, true).appeared).toEqual([{ text }, { text: 'インポートしたレコード' }]);
  });

  describe('volatile anchors across both sides of the delta', () => {
    const record = node('row', { role: 'row', name: 'Example record' });

    it('drops a clock that appeared when the other side holds a stable result', () => {
      const before = nodes([heading, record, node('clock', { text: '10:00' })]);
      const after = nodes([heading, node('clock', { text: '09:59' })]);
      expect(describeDelta(before, after, false)).toEqual({ appeared: [], gone: [{ role: 'row', name: 'Example record' }] });
    });

    it('drops a clock that disappeared when the other side holds a stable result', () => {
      const before = nodes([heading, node('clock', { text: '10:00' })]);
      const after = nodes([heading, node('done', { role: 'status', text: 'Record created' }), node('clock', { text: '10:01' })]);
      expect(describeDelta(before, after, false)).toEqual({ appeared: [{ role: 'status', text: 'Record created' }], gone: [] });
    });

    it('drops a minted-id-only anchor when the opposite side has a stable result', () => {
      const before = nodes([heading, record]);
      const after = nodes([heading, canvasNode('n', mintedA)]);
      expect(describeDelta(before, after, false)).toEqual({ appeared: [], gone: [{ role: 'row', name: 'Example record' }] });
      expect(describeDelta(after, before, false)).toEqual({ appeared: [{ role: 'row', name: 'Example record' }], gone: [] });
    });

    it('keeps the volatile anchors when no side of the delta has a stable one', () => {
      const before = nodes([heading, node('clock', { text: '10:00' })]);
      const after = nodes([heading, node('clock', { text: '09:59' })]);
      expect(describeDelta(before, after, false)).toEqual({ appeared: [{ text: '09:59' }], gone: [{ text: '10:00' }] });
    });

    it('keeps the count an import reports when the other side holds a stable result', () => {
      const before = nodes([heading, node('dialog', { role: 'dialog', name: 'Import CSV' }), node('result', { role: 'status', text: '0 records imported' })]);
      const after = nodes([heading, node('result', { role: 'status', text: '3 records imported' })]);
      expect(describeDelta(before, after, false)).toEqual({
        appeared: [{ role: 'status', text: '3 records imported' }],
        gone: [{ role: 'dialog', name: 'Import CSV' }],
      });
      const delta = describeDelta(before, after, false);
      const brokenReplay = nodes([heading, node('result', { role: 'status', text: '0 records imported' })]);
      expect(deltaMismatch({ endAnchors: delta.appeared, goneAnchors: delta.gone }, brokenReplay, before)).toEqual({
        missing: [{ role: 'status', text: '3 records imported' }],
        present: [],
        unrecordedAlerts: [],
      });
    });

    it('still records an alert beside a clock', () => {
      const before = nodes([heading, record, node('clock', { text: '10:00' })]);
      const after = nodes([heading, node('alert', { role: 'alert', text: 'Delete failed' }), node('clock', { text: '09:59' })]);
      expect(describeDelta(before, after, false)).toEqual({
        appeared: [{ role: 'alert', text: 'Delete failed' }],
        gone: [{ role: 'row', name: 'Example record' }],
      });
    });
  });

  describe('a radio the pick replaces with its summary', () => {
    const radio = (id: string, name: string) => node(id, { role: 'radio', name });
    const label = (id: string, text: string) => node(id, { text });
    const deliveryState = (text: string) => node(`state-${text}`, { role: 'status', name: 'Delivery state', text });
    const picker = [radio('r1', 'Standard'), label('l1', 'Standard'), radio('r2', 'Express'), label('l2', 'Express')];
    const start = nodes([heading, ...picker, deliveryState('unset')]);
    const summary = [node('summary', { text: 'Express delivery selected' }), node('change', { role: 'button', name: 'Change delivery' })];
    const end = nodes([heading, ...summary, deliveryState('Express')]);
    const delta = describeDelta(start, end, false);
    const recorded = { endAnchors: delta.appeared, goneAnchors: delta.gone };

    it('holds on the screen it was recorded on, so a faithful replay passes', () => {
      expect(deltaMismatch(recorded, end, start)).toBeUndefined();
    });

    it('records no vanished label that a node left on screen still reads as', () => {
      // The status reads "Express" too: the label is gone, but an anchor of its text alone is not.
      expect(delta.gone).not.toContainEqual({ text: 'Express' });
      expect(delta.gone).toContainEqual({ role: 'radio', name: 'Express' });
      expect(delta.gone).toContainEqual({ text: 'Standard' });
    });

    it('still fails a replay whose pick left the radios on screen', () => {
      expect(deltaMismatch(recorded, start, start)).toBeDefined();
      expect(deltaMismatch(recorded, nodes([heading, ...picker, ...summary, deliveryState('Express')]), start)).toBeDefined();
    });
  });

  it('is empty when nothing changed', () => {
    expect(describeDelta(nodes([heading, emptyMarker]), nodes([heading, emptyMarker]), false)).toEqual({ appeared: [], gone: [] });
  });
});

describe('deltaMismatch', () => {
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const holds = (endAnchors: object[], live: SemanticNode[], start: SemanticNode[] = [], goneAnchors: object[] = []) =>
    deltaMismatch({ endAnchors, goneAnchors }, nodes(live), nodes(start)) === undefined;

  it('requires every recorded field, text included, unlike target relocation', () => {
    // Same named node, different text: the effect is missing, so the anchor is.
    expect(holds([savedAnchor], [heading, emptyMarker])).toBe(false);
    expect(holds([savedAnchor], [heading, savedMarker])).toBe(true);
  });

  it('is presence, not uniqueness', () => {
    const twin = node('m2', { role: 'status', name: 'Marker', text: 'saved' });
    expect(holds([savedAnchor], [savedMarker, twin])).toBe(true);
  });

  it('requires every anchor', () => {
    const rowAnchor = { role: 'link', name: 'PB-Twin-Alpha' };
    expect(holds([savedAnchor, rowAnchor], [savedMarker, row])).toBe(true);
    expect(holds([savedAnchor, rowAnchor], [savedMarker])).toBe(false);
  });

  it('requires every vanished node to be gone again', () => {
    const itemA = node('a', { role: 'listitem', name: 'Item A' });
    expect(holds([], [heading], [heading, itemA], [{ role: 'listitem', name: 'Item A' }])).toBe(true);
    expect(holds([], [heading, itemA], [heading, itemA], [{ role: 'listitem', name: 'Item A' }])).toBe(false);
  });

  it('requires the recorded states, so a switch that stayed off is not the switch turned on', () => {
    const on = { role: 'switch', name: 'Email notifications', states: ['checked'] };
    expect(holds([on], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: true } })])).toBe(true);
    expect(holds([on], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: false } })])).toBe(false);
    // An anchor recorded without a state does not match the control with one either.
    expect(holds([{ role: 'switch', name: 'Email notifications' }], [node('s', { role: 'switch', name: 'Email notifications', states: { checked: true } })])).toBe(false);
  });

  it('fails on an alert the replay raised that the recording never saw, and not on one already there', () => {
    const declined = node('d', { role: 'alert', text: 'Card declined' });
    expect(holds([savedAnchor], [savedMarker, declined])).toBe(false);
    expect(holds([savedAnchor], [savedMarker, declined], [declined])).toBe(true);
    expect(holds([savedAnchor, { role: 'alert', text: 'Card declined' }], [savedMarker, declined])).toBe(true);
  });

  it('reads the volatile parts of an alert as placeholders, both for the recorded one and for one already there', () => {
    const expiring = (id: string, at: string) => node(id, { role: 'alert', text: `Session expires at ${at}` });
    expect(holds([{ role: 'alert', text: 'Session expires at 17:42' }], [expiring('a', '17:45')])).toBe(true);
    expect(holds([savedAnchor], [savedMarker, expiring('a', '17:45')], [expiring('b', '17:44')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Session expires at 17:42' }], [node('x', { role: 'alert', text: 'Session expired' })])).toBe(false);
    // Generated secrets with symbols inside an alert match as the same placeholder across runs.
    const issued = (id: string, secret: string) => node(id, { role: 'alert', text: `Temporary password: ${secret}` });
    expect(holds([{ role: 'alert', text: 'Temporary password: aB3!kQ9#xZ2$mN7%' }], [issued('a', 'zY9@pL4$wR8!cT2&')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Temporary password: aB3!kQ9#xZ2$mN7!' }], [issued('a', 'zY9@pL4$wR8!cT2%')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Temporary password: /aB3+kQ9/xZ2+mN7' }], [issued('a', '/zY9+pL4/wR8+cT2')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Temporary password: "aB3!kQ9#xZ2$mN7%".' }], [issued('a', '"zY9@pL4$wR8!cT2&".')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Temporary password: "aB3!kQ9#xZ2."' }], [issued('a', '"zY9@pL4$wR8;"')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Temporary password: aB3!kQ9#xZ2$mN7%' }], [node('x', { role: 'alert', text: 'Password reset failed' })])).toBe(false);
    // Prefixed alerts keep their label intact so distinct outcomes never collapse to the same shape.
    expect(holds([{ role: 'alert', text: 'approved:aB3!kQ9#xZ2$mN7%' }], [node('a', { role: 'alert', text: 'approved:zY9@pL4$wR8!cT2&' })])).toBe(true);
    expect(holds([{ role: 'alert', text: 'approved:aB3!kQ9#xZ2$mN7%' }], [node('a', { role: 'alert', text: 'declined:zY9@pL4$wR8!cT2&' })])).toBe(false);
    // Punctuated structured tokens in alerts stay exact so different users or totals never match.
    expect(holds([{ role: 'alert', text: 'Remove alice2026@example.com?' }], [node('a', { role: 'alert', text: 'Remove bob2026@example.com?' })])).toBe(false);
    expect(holds([{ role: 'alert', text: 'Total: $1,299.00/month!' }], [node('a', { role: 'alert', text: 'Total: $99.00/month!' })])).toBe(false);
    expect(holds([{ role: 'alert', text: 'Alice <alice2026@example.com>' }], [node('a', { role: 'alert', text: 'Alice <bob2026@example.com>' })])).toBe(false);
    expect(holds([{ role: 'alert', text: 'Account (alice2026@example.com' }], [node('a', { role: 'alert', text: 'Account (bob2026@example.com' })])).toBe(false);
  });

  it('reads an ISO 8601 instant in an alert as one placeholder, whatever precision or offset it has', () => {
    const saved = (id: string, at: string) => node(id, { role: 'alert', text: `Saved at ${at}` });
    const recorded = [{ role: 'alert', text: 'Saved at 2026-10-24T15:41:27.955Z' }];
    expect(holds(recorded, [saved('a', '2026-10-24T15:45:03.120Z')])).toBe(true);
    expect(holds(recorded, [saved('a', '2026-10-24T15:30:00Z')])).toBe(true);
    expect(holds(recorded, [saved('a', '2026-10-24T15:30+02:00')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Saved at 2026-10-24T15:30:00Z' }], [saved('a', '2026-10-24T15:30:00.250Z')])).toBe(true);
    expect(holds(recorded, [node('x', { role: 'alert', text: 'Save failed' })])).toBe(false);
  });

  it('reads a date with an ordinal suffix in an alert as a placeholder, in either order', () => {
    const due = (id: string, text: string) => node(id, { role: 'alert', text });
    expect(holds([{ role: 'alert', text: 'Due October 26th' }], [due('a', 'Due October 3rd')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Due October 3rd, 2026' }], [due('a', 'Due October 4th, 2027')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Due 3rd October' }], [due('a', 'Due 22nd October')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Due October 26th' }], [due('a', 'Overdue')])).toBe(false);
  });

  it('reads a clock time with am or pm written against it as volatile, as it does one with a space', () => {
    const before = nodes([heading]);
    for (const time of ['5:42pm', '5:42PM', '5:42:07am', '5:42p.m.', '5:42 PM']) {
      const after = nodes([heading, node('s', { role: 'status', text: 'Profile saved' }), node('t', { text: `Last saved ${time}` })]);
      expect(describeDelta(before, after, false)).toEqual({ appeared: [{ role: 'status', text: 'Profile saved' }], gone: [] });
    }
    const expiring = (id: string, at: string) => node(id, { role: 'alert', text: `Session expires at ${at}` });
    expect(holds([{ role: 'alert', text: 'Session expires at 5:42pm' }], [expiring('a', '5:45pm')])).toBe(true);
    expect(holds([{ role: 'alert', text: 'Session expires at 5:42pm' }], [node('x', { role: 'alert', text: 'Session expired' })])).toBe(false);
    for (const text of ['Ratio 16:10amp', 'Build 5:42pmx']) {
      const after = nodes([heading, node('s', { role: 'status', text: 'Profile saved' }), node('r', { text })]);
      expect(describeDelta(before, after, false).appeared).toHaveLength(2);
    }
  });

  it('skips a date with an ordinal suffix as volatile when the step has a stable result', () => {
    const before = nodes([heading]);
    const after = nodes([heading, node('s', { role: 'status', text: 'Task created' }), node('d', { text: 'Due October 26th' })]);
    expect(describeDelta(before, after, false)).toEqual({ appeared: [{ role: 'status', text: 'Task created' }], gone: [] });
  });

  it('forgives a churned test id when the other fields still identify the node', () => {
    const anchor = { role: 'link', name: 'PB-Twin-Alpha', testId: 'row-1a2b' };
    const rerendered = node('r2', { role: 'link', name: 'PB-Twin-Alpha', testId: 'row-9f8e' });
    expect(holds([anchor], [rerendered])).toBe(true);
    expect(holds([{ role: 'listitem', testId: 'row-1a2b' }], [rerendered])).toBe(false);
  });

  it('reads a minted test id by its shape when nothing else identifies the node', () => {
    const anchor = { role: 'box', testId: mintedA };
    expect(holds([anchor], [canvasNode('b', mintedB)])).toBe(true);
    expect(holds([anchor], [canvasNode('b', 'rf__edge-8e21d0c4-5b6a-4f3e-8d2c-1a0b9c8d7e6f')])).toBe(false);
    expect(holds([anchor], [node('b', { role: 'button', name: 'Delete', testId: mintedB })])).toBe(false);
    // A vanished one stays exact: an older entry recorded it beside siblings of its shape.
    expect(holds([], [heading, canvasNode('b', mintedB)], [heading, canvasNode('a', mintedA)], [anchor])).toBe(true);
    expect(holds([], [heading, canvasNode('a', mintedA)], [heading, canvasNode('a', mintedA)], [anchor])).toBe(false);
  });
});

describe('deltaMismatch failures', () => {
  const savedAnchor = { role: 'status', name: 'Marker', text: 'saved' };
  const itemA = node('a', { role: 'listitem', name: 'Item A' });

  it('names each anchor that failed, by the way it failed', () => {
    const rowAnchor = { role: 'link', name: 'PB-Twin-Alpha' };
    const declined = node('d', { role: 'alert', text: 'Card declined' });
    expect(
      deltaMismatch(
        { endAnchors: [savedAnchor, rowAnchor], goneAnchors: [{ role: 'listitem', name: 'Item A' }] },
        nodes([heading, row, itemA, declined]),
        nodes([heading, itemA]),
      ),
    ).toEqual({
      missing: [savedAnchor],
      present: [{ role: 'listitem', name: 'Item A' }],
      unrecordedAlerts: [{ role: 'alert', text: 'Card declined' }],
    });
  });
});

describe('deltaEvidenced', () => {
  const submitted = node('s', { role: 'status', text: 'Submitted' });
  const draft = node('d', { role: 'status', text: 'Draft' });
  const delta = { endAnchors: [{ role: 'status', text: 'Submitted' }], goneAnchors: [{ role: 'status', text: 'Draft' }] };

  it('holds when some recorded change was not already on the screen the replay began on', () => {
    expect(deltaEvidenced(delta, nodes([heading, draft]), [])).toBe(true);
    expect(deltaEvidenced({ endAnchors: [{ role: 'status', text: 'Submitted' }] }, nodes([heading]), [])).toBe(true);
  });

  it('fails when the outcome already showed before the first action, a submit that did nothing', () => {
    expect(deltaEvidenced(delta, nodes([heading, submitted]), [])).toBe(false);
  });

  it('counts a node read by the shape of its minted test id only when no node of that shape was there before', () => {
    const added = { endAnchors: [{ role: 'box', testId: mintedA }] };
    expect(deltaEvidenced(added, nodes([heading]), [])).toBe(true);
    expect(deltaEvidenced(added, nodes([heading, canvasNode('b', mintedB)]), [])).toBe(false);
  });

  it('fails for a recording with no delta unless the last action moved the route, leaving no baseline on the end route', () => {
    expect(deltaEvidenced({}, nodes([heading]), [])).toBe(false);
    expect(deltaEvidenced({}, undefined, [])).toBe(true);
  });

  it('counts a value the step typed only when the step changed nothing else', () => {
    const email = { role: 'textbox', name: 'Email' };
    const typed = { ...email, value: 'ada@example.test' };
    const subscribed = node('ok', { role: 'status', text: "You're subscribed" });
    const form = { endAnchors: [typed, { role: 'status', text: "You're subscribed" }], goneAnchors: [email] };
    // The page already read the outcome when the replay typed: the typed value alone proves nothing.
    expect(deltaEvidenced(form, nodes([heading, node('e', { ...email }), subscribed]), [email])).toBe(false);
    expect(deltaEvidenced(form, nodes([heading, node('e', { ...email })]), [email])).toBe(true);
    // A step that only fills a field has nothing but the value to show.
    expect(deltaEvidenced({ endAnchors: [typed], goneAnchors: [email] }, nodes([heading, node('e', { ...email })]), [email])).toBe(true);
  });
});
