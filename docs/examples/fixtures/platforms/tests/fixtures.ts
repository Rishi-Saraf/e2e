import { test as base } from 'e2e';
import type config from '../e2e.config.ts';

export const test = base.extend<{ signedOut: void }, {}, typeof config>({
  /** Signs the app out. On iOS, the keychain is cleared first, since `context.storage.clear()` doesn't clear it. */
  signedOut: async ({ platform, context }, use) => {
    if (platform === 'ios') {
      await context.clearKeychain();
    }

    await context.storage.clear();
    await use();
  },
});
