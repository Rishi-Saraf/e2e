/** What a page logs before it joins the tabs waits, grouped and bounded, and never leaks from a tab outside the attempt. */
import { EventEmitter } from 'node:events';
import type { Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { PageLogTracker } from '../../src/app-log.ts';

/** A page that only closes, which is all the tracker listens for. */
function page(): { page: Page; close: () => void } {
  const events = new EventEmitter();
  return { page: events as unknown as Page, close: () => { events.emit('close'); } };
}

/** Records what the tracker hands on, as `text@screen`, or `text@app` with no screen. */
function recorder() {
  const delivered: string[] = [];
  const deliver = (text: string) => (screen: { readonly id: string } | undefined) => {
    delivered.push(`${text}@${screen?.id ?? 'app'}`);
  };
  return { delivered, deliver };
}

describe('PageLogTracker', () => {
  it('keeps a held page\'s console errors when debug chatter fills its own group', () => {
    const tracker = new PageLogTracker(() => false);
    const { page: held } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(held);

    tracker.withScreen(held, 'errorOrWarning', 10, deliver('broken'));
    for (let index = 0; index < 600; index += 1) tracker.withScreen(held, 'infoOrDebug', 10, deliver(`tick ${index}`));
    tracker.withScreen(held, 'pageError', 10, deliver('boom'));
    tracker.assign(held, { id: 'tab-2', first: false });

    expect(delivered).toContain('broken@tab-2');
    expect(delivered).toContain('boom@tab-2');
    expect(delivered).not.toContain('tick 0@tab-2');
    expect(delivered).toContain('tick 599@tab-2');
    expect(delivered).toHaveLength(502);
  });

  it('keeps a held page\'s newest console lines within a bounded size when each is very long', () => {
    const tracker = new PageLogTracker(() => false);
    const { page: held } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(held);

    tracker.withScreen(held, 'errorOrWarning', 10, deliver('broken'));
    for (let index = 0; index < 20; index += 1) tracker.withScreen(held, 'infoOrDebug', 100_000, deliver(`long ${index}`));
    tracker.withScreen(held, 'infoOrDebug', 5_000_000, deliver('huge'));
    tracker.assign(held, { id: 'tab-2', first: false });

    expect(delivered).toEqual(['broken@tab-2', 'huge@tab-2']);
  });

  it('hands on what a page logged before it closed, with no screen, when it never joined the tabs', () => {
    const tracker = new PageLogTracker(() => false);
    const { page: held, close } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(held);

    tracker.withScreen(held, 'infoOrDebug', 10, deliver('bye'));
    close();

    expect(delivered).toEqual(['bye@app']);
  });

  it('drops what a persistent browser\'s page logged when it closes before the attempt takes it', () => {
    const tracker = new PageLogTracker(() => true);
    const { page: found, close } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(found);

    tracker.withScreen(found, 'errorOrWarning', 10, deliver('secret from another tab'));
    close();

    expect(delivered).toEqual([]);
  });

  it('drops what a persistent browser\'s page hands on after it closed before the attempt took it', () => {
    const tracker = new PageLogTracker(() => true);
    const { page: found, close } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(found);

    close();
    tracker.withScreen(found, 'pageError', 10, deliver('thrown value from another tab'));

    expect(delivered).toEqual([]);
  });

  it('hands on what a page a reconnect found logged once the reconnect tells it is one of the attempt\'s tabs', () => {
    const tracker = new PageLogTracker(() => false);
    const { page: before } = page();
    tracker.ignore(before, 'foreign-target');
    const { page: tab } = page();
    tracker.assign(tab, { id: 'tab-1', first: true });
    const { page: found } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(found);

    tracker.withScreen(found, 'infoOrDebug', 10, deliver('after reconnect'));
    tracker.remap(tab, found);
    tracker.reconnected(found, 'own-target', false);

    expect(delivered).toEqual(['after reconnect@tab-1']);
  });

  it('hands on what a persistent browser\'s page logged when it closes after the attempt took it as one the app opened', () => {
    const claimed = new Set<Page>();
    const tracker = new PageLogTracker((each) => !claimed.has(each));
    const { page: popup, close } = page();
    const { delivered, deliver } = recorder();
    tracker.hold(popup);

    tracker.withScreen(popup, 'infoOrDebug', 10, deliver('closing'));
    claimed.add(popup);
    close();

    expect(delivered).toEqual(['closing@app']);
  });
});
