/** Failed requests and navigations of a tab outside the attempt never reach the app log. */
import { EventEmitter } from 'node:events';
import type { EngineEvent } from '@e2e-dev/core/engine';
import type { BrowserContext, Page } from 'playwright-core';
import { describe, expect, it } from 'vitest';
import { installAppLog, PageLogTracker } from '../../src/app-log.ts';

/** A tab with a main frame at `url`, which emits `framenavigated`, `popup`, and `close` like Playwright's. */
function fakePage(url: string) {
  const events = new EventEmitter();
  const frame = { url: () => url, name: () => '' };
  const page = Object.assign(events, { mainFrame: () => frame, url: () => url }) as unknown as Page;
  return { page, frame, events };
}

/** A request `page` made, which failed with `errorText`. */
function failedRequest(page: Page, url: string, errorText = 'net::ERR_CONNECTION_REFUSED') {
  return {
    method: () => 'GET',
    url: () => url,
    failure: () => ({ errorText }),
    serviceWorker: () => null,
    frame: () => ({ page: () => page }),
  };
}

/** A response with `status` to a request `page` made. */
function badResponse(page: Page, url: string, status: number) {
  return { status: () => status, statusText: () => 'Server Error', url: () => url, request: () => failedRequest(page, url) };
}

/** Installs the app log on a context with `pages` open, which `tracker` sorts into the attempt's tabs and the tabs left out. */
function setup(pages: readonly Page[], tracker: PageLogTracker) {
  const context = Object.assign(new EventEmitter(), { pages: () => pages });
  const events: EngineEvent[] = [];
  installAppLog(context as unknown as BrowserContext, (event) => { events.push(event); }, {
    ownNavigation: () => false,
    testPage: () => pages[0],
    leftOut: (page) => tracker.isLeftOut(page),
    withScreen: (page, kind, chars, deliver) => { tracker.withScreen(page, kind, chars, deliver); },
  }, 'firefox');
  return { context, events };
}

/** The URL of each network event and the line of each navigation among `events`. */
function lines(events: readonly EngineEvent[]): string[] {
  return events.flatMap((event) => event.type === 'network' ? [event.url] : event.type === 'navigation' ? [event.line] : []);
}

describe('installAppLog', () => {
  it('reports failed requests and error responses only from tabs that are part of the attempt', () => {
    const tracker = new PageLogTracker(() => false);
    const own = fakePage('https://app.test/');
    const other = fakePage('https://other.test/');
    tracker.assign(own.page, { id: 'tab-1', first: true });
    tracker.ignore(other.page, 'other-target');
    const { context, events } = setup([own.page, other.page], tracker);

    context.emit('requestfailed', failedRequest(other.page, 'https://other.test/api'));
    context.emit('response', badResponse(other.page, 'https://other.test/api', 500));
    context.emit('requestfailed', failedRequest(own.page, 'https://app.test/api'));
    context.emit('response', badResponse(own.page, 'https://app.test/api', 500));

    expect(lines(events)).toEqual(['https://app.test/api', 'https://app.test/api']);
  });

  it('reports navigations and opened tabs only from tabs that are part of the attempt', () => {
    const tracker = new PageLogTracker(() => false);
    const own = fakePage('https://app.test/checkout');
    const other = fakePage('https://other.test/inbox');
    tracker.assign(own.page, { id: 'tab-1', first: true });
    tracker.ignore(other.page, 'other-target');
    const { events } = setup([own.page, other.page], tracker);

    other.events.emit('framenavigated', other.frame);
    other.events.emit('popup', fakePage('https://other.test/compose').page);
    own.events.emit('framenavigated', own.frame);
    own.events.emit('popup', fakePage('https://app.test/help').page);

    expect(lines(events)).toEqual(['navigated to https://app.test/checkout', 'the app opened a new tab at https://app.test/help']);
  });

  it('holds what a new tab does until it is known to be part of the attempt or not', () => {
    const tracker = new PageLogTracker(() => false);
    const { context, events } = setup([], tracker);
    const joins = fakePage('https://app.test/help');
    const foreign = fakePage('https://other.test/inbox');
    for (const each of [joins, foreign]) {
      tracker.hold(each.page);
      context.emit('page', each.page);
      each.events.emit('framenavigated', each.frame);
      context.emit('response', badResponse(each.page, `${each.page.url()}/api`, 404));
    }
    expect(events).toEqual([]);

    tracker.ignore(foreign.page, 'other-target');
    tracker.assign(joins.page, { id: 'tab-2', first: false });

    expect(lines(events)).toEqual(['a background tab navigated to https://app.test/help', 'https://app.test/help/api']);
  });

  it('places a failed load of a tab\'s first document once the tab is reported', () => {
    const tracker = new PageLogTracker(() => false);
    const { context, events } = setup([], tracker);
    const joins = fakePage('https://app.test/help');
    const foreign = fakePage('https://other.test/inbox');
    const reported = new Set<Page>();
    for (const each of [joins, foreign]) {
      const request = failedRequest(each.page, `${each.page.url()}/missing`);
      context.emit('response', {
        ...badResponse(each.page, request.url(), 404),
        request: () => ({
          ...request,
          frame: () => {
            if (!reported.has(each.page)) throw new Error('Frame for this navigation request is not available');
            return { page: () => each.page };
          },
        }),
      });
    }
    expect(events).toEqual([]);

    for (const each of [joins, foreign]) {
      reported.add(each.page);
      tracker.hold(each.page);
      context.emit('page', each.page);
    }
    tracker.ignore(foreign.page, 'other-target');
    tracker.assign(joins.page, { id: 'tab-2', first: false });

    expect(lines(events)).toEqual(['https://app.test/help/missing']);
  });

  it('reports a failed request with no page, as a service worker makes', () => {
    const tracker = new PageLogTracker(() => false);
    const other = fakePage('https://other.test/');
    tracker.ignore(other.page, 'other-target');
    const { context, events } = setup([other.page], tracker);

    context.emit('requestfailed', {
      ...failedRequest(other.page, 'https://app.test/sw-fetch'),
      serviceWorker: () => ({}),
      frame: () => { throw new Error('Service Worker requests do not have an associated frame.'); },
    });

    expect(events).toEqual([{ type: 'network', method: 'GET', url: 'https://app.test/sw-fetch', error: 'net::ERR_CONNECTION_REFUSED' }]);
  });
});
