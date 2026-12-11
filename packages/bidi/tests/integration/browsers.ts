/**
 * The browsers the integration suites run in: the one `E2E_BIDI_BROWSER`
 * names, as each leg of CI's `bidi-testbed` job sets it, or both when it is
 * unset or `all`.
 */

const browser = process.env.E2E_BIDI_BROWSER;

if (browser !== undefined && browser !== 'all' && browser !== 'chromium' && browser !== 'firefox') {
  throw new Error(`Invalid E2E_BIDI_BROWSER: ${JSON.stringify(browser)}. Expected "chromium", "firefox", or "all".`);
}

export const BROWSERS: readonly ('chromium' | 'firefox')[] = browser === undefined || browser === 'all' ? ['chromium', 'firefox'] : [browser];
