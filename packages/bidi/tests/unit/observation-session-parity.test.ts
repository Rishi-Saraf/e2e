import { describe, expect, it } from 'vitest';
import type { BidiConnection } from '../../src/protocol/connection.ts';
import { readState } from '../../src/state.ts';
import { Tab } from '../../src/tab.ts';
import { TabSet } from '../../src/tab-set.ts';

function fakeTab(context: string): Tab {
  return new Tab({} as BidiConnection, context);
}

describe('tab-close parity (opener -> MRU)', () => {
  it('activates the opener tab when a popup closes, else the most recently shown tab', () => {
    const tabs = new TabSet();
    const first = fakeTab('t1');
    const second = fakeTab('t2');
    const popup = fakeTab('t3');
    tabs.add(first, 'attempt');
    tabs.show(first);
    tabs.add(second, 'blank');
    tabs.show(second);
    // Popup opened by `first`, then shown.
    tabs.add(popup, 'app', first);
    tabs.show(popup);

    // Closing `popup` returns to its opener (`first`), not the previous index (`second`).
    tabs.drop(popup);
    expect(tabs.shown).toBe(first);

    // Now open a fourth tab without an opener, show it, then close it -> returns to MRU (`first`).
    const fourth = fakeTab('t4');
    tabs.add(fourth, 'blank');
    tabs.show(fourth);
    tabs.drop(fourth);
    expect(tabs.shown).toBe(first);
  });
});

describe('saved session IndexedDB schema', () => {
  it('accepts snapshots with optional indexedDB entries', () => {
    const payload = JSON.stringify({
      format: 'e2e-bidi-storage',
      version: 1,
      data: {
        cookies: [],
        origins: [
          {
            origin: 'http://localhost:3000',
            localStorage: [['k', 'v']],
            indexedDB: [{ name: '', version: 1, stores: [] }],
          },
        ],
      },
    });
    const parsed = readState(new TextEncoder().encode(payload));
    expect(parsed.origins[0]?.indexedDB).toEqual([{ name: '', version: 1, stores: [] }]);
  });
});
