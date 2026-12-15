import { existsSync } from 'node:fs';
import { prefersBase64Transfer } from '@e2e-dev/dom';
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserName } from '../../src/browser-connection.ts';
import { captureDocument } from '../../src/observation.ts';
import { interceptDocumentReads } from '../helpers/document-reads.ts';
import { Published } from '../helpers/published.ts';

let browser: Browser;

beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser.close(); });

const NAME = 'Zażółć "gęślą" jaźń \\ 🙂 日本語';

/** Records what each document's metadata read answers across the protocol on `page`. */
function recordMetadataAnswers(page: Page, answers: unknown[]): () => void {
  return interceptDocumentReads(page, async (read) => {
    const handle = await read();
    const evaluate = handle.evaluate.bind(handle);
    handle.evaluate = (async (...call: Parameters<typeof evaluate>) => {
      const answer = await evaluate(...call);
      answers.push(answer);
      return answer;
    }) as typeof evaluate;
    return handle;
  });
}

it.each([
  ['none', 'base64'],
  ['stringify', 'structured'],
  ['bound-stringify', 'structured'],
  ['object-toJSON', 'structured'],
  ['array-toJSON', 'structured'],
  ['function-toString', 'structured'],
  ['delete-toBase64', 'json'],
  ['replace-toBase64', 'json'],
  ['replace-TextEncoder', 'json'],
  ['replace-encode', 'json'],
  ['throwing-toBase64', 'json'],
] as const)('captures live refs when the page overrides %s, sent as %s', async (override, sent) => {
  const page = await browser.newPage();
  const published = new Published();
  const answers: unknown[] = [];
  try {
    await page.setContent(`<button onclick="this.textContent = 'Clicked'">${NAME}</button>
      <input type="password" aria-label="Password" value="withheld-secret">`);
    await page.evaluate((kind) => {
      const bytes = Uint8Array.prototype as { toBase64?: unknown };
      if (kind === 'stringify') JSON.stringify = () => '{"nodes":[],"ids":[],"truncated":false}';
      else if (kind === 'bound-stringify') {
        // oxlint-disable-next-line no-extra-bind -- Bound replacements stringify like anonymous native functions.
        JSON.stringify = (() => 'not JSON').bind(null);
      } else if (kind === 'function-toString') {
        // oxlint-disable-next-line no-extend-native -- Serializer detection must survive application overrides too.
        Function.prototype.toString = () => { throw new Error('disabled'); };
      } else if (kind === 'object-toJSON' || kind === 'array-toJSON') {
        // oxlint-disable-next-line no-extend-native -- The fixture reproduces application prototype overrides.
        Object.defineProperty(kind === 'object-toJSON' ? Object.prototype : Array.prototype, 'toJSON', {
          value: () => 'not metadata', configurable: true,
        });
      } else if (kind === 'delete-toBase64') delete bytes.toBase64;
      else if (kind === 'replace-toBase64') bytes.toBase64 = function toBase64() { return 'forged'; };
      else if (kind === 'replace-TextEncoder') {
        globalThis.TextEncoder = class { encode() { return new Uint8Array([1]); } } as unknown as typeof TextEncoder;
      } else if (kind === 'replace-encode') {
        // oxlint-disable-next-line no-extend-native -- The fixture reproduces application prototype overrides.
        TextEncoder.prototype.encode = function encode() { return new Uint8Array([1]); };
      } else if (kind === 'throwing-toBase64') {
        // oxlint-disable-next-line no-extend-native -- The fixture reproduces application prototype overrides.
        Object.defineProperty(Uint8Array.prototype, 'toBase64', { get() { throw new Error('disabled'); }, configurable: true });
      }
    }, override);
    const restore = recordMetadataAnswers(page, answers);
    let captured;
    try {
      captured = await captureDocument({
        testIdAttribute: 'data-testid', base64Transfer: true, site: undefined, reserveIds: () => 1,
        commit: published.commit,
      }, page, { framePath: [], budget: 100, deadline: Date.now() + 10_000, signal: new AbortController().signal });
    } finally {
      restore();
    }

    expect(answers).toHaveLength(1);
    const answer = answers[0];
    if (sent === 'structured') expect(typeof answer).toBe('object');
    else expect(typeof answer === 'string' && answer.slice(0, 2)).toBe(sent === 'base64' ? 'b:' : '{"');
    expect(captured.nodeCount).toBe(3);
    expect(captured.truncated).toBe(false);
    const button = captured.tree.children?.[0];
    expect(button).toMatchObject({ role: 'button', name: NAME });
    expect(captured.tree.children?.[1]).toMatchObject({ states: { secure: true }, name: 'Password' });
    expect(JSON.stringify(captured.tree)).not.toContain('withheld-secret');
    await (await published.element(button!.ref.id)).click();
    expect(await page.getByRole('button').textContent()).toBe('Clicked');
  } finally {
    published.dispose();
    await page.close();
  }
});

/** What one document's metadata read answered across the protocol for `html`. */
async function sentFor(page: Page, html: string, base64Transfer: boolean): Promise<unknown> {
  const published = new Published();
  const answers: unknown[] = [];
  const restore = recordMetadataAnswers(page, answers);
  try {
    await page.setContent(html);
    await captureDocument({
      testIdAttribute: 'data-testid', base64Transfer, site: undefined, reserveIds: () => 1,
      commit: published.commit,
    }, page, { framePath: [], budget: 100, deadline: Date.now() + 10_000, signal: new AbortController().signal });
    expect(answers).toHaveLength(1);
    return answers[0];
  } finally {
    restore();
    published.dispose();
  }
}

it('sends pure-ASCII metadata as JSON text', async () => {
  const page = await browser.newPage();
  try {
    const sent = await sentFor(page, '<button>Sign in "now" \\ ok</button>', true);
    expect(typeof sent === 'string' && sent.slice(0, 2)).toBe('{"');
  } finally {
    await page.close();
  }
});

const browsers: readonly { name: BrowserName; type: BrowserType; sent: string }[] = [
  { name: 'chromium', type: chromium, sent: 'b:' },
  { name: 'firefox', type: firefox, sent: '{"' },
  { name: 'webkit', type: webkit, sent: 'b:' },
];

describe.each(browsers)('non-ASCII metadata on $name', ({ name, type, sent }) => {
  it.skipIf(!existsSync(type.executablePath()))(`goes as ${sent}`, async () => {
    const launched = await type.launch();
    try {
      const page = await launched.newPage();
      const answer = await sentFor(page, `<button>${NAME}</button>`, prefersBase64Transfer(name));
      expect(typeof answer === 'string' && answer.slice(0, 2)).toBe(sent);
    } finally {
      await launched.close();
    }
  });
});
