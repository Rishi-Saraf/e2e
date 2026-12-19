import { describe, it } from 'node:test';
import { RuleTester } from 'oxlint/plugins-dev';
import { noBranchInitialization } from './no-branch-initialization.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } });
const choose = { messageId: 'choose' };

tester.run('e2e/no-branch-initialization', noBranchInitialization, {
  valid: [
    'const clone = explicit ? path : currentClone();',
    'let value = 0; if (a) value = 1; else value = 2;',
    'let value = 0; if (a) value = 1; else if (b) value = value + 1;',
    'let value = 0; if (a) value = 1; else if (b) value = 2; value++;',
    'let value; if (a) { record(); value = 1; } else if (b) value = 2;',
    'let value; if (a) value = 1; else if (b) other = 2;',
  ],
  invalid: [
    { code: 'let clone = null; if (explicit) clone = path; else if (matches) clone = here;', errors: [choose] },
    { code: 'function label() { let x: string; if (a) { x = "A"; } else if (b) x = "B"; else x = "C"; return x; }', errors: [choose] },
  ],
});
