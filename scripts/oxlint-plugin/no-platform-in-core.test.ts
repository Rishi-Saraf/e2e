import { describe, it } from 'node:test';
import { RuleTester } from 'oxlint/plugins-dev';
import { noPlatformInCore } from './no-platform-in-core.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } });

tester.run('e2e/no-platform-in-core', noPlatformInCore, {
  valid: [
    "if (process.platform === 'win32') { run(); }",
    "if (process.platform === 'darwin') { run(); }",
    'const isScrollable = handle.actions?.scroll === true;',
    "const kind = 'button';",
  ],
  invalid: [
    { code: "if (platform === 'ios') { run(); }", errors: [{ messageId: 'platformBranch' }] },
    { code: "if (target.platform !== 'android') { run(); }", errors: [{ messageId: 'platformBranch' }] },
    { code: "const driver = 'playwright';", errors: [{ messageId: 'engineTerm' }] },
    { code: 'const chromiumPage = getPage();', errors: [{ messageId: 'engineTerm' }] },
    { code: "const tool = 'agent-device';", errors: [{ messageId: 'engineTerm' }] },
  ],
});
