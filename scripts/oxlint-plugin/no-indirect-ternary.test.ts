import { describe, it } from 'node:test';
import { RuleTester } from 'oxlint/plugins-dev';
import { noIndirectTernary } from './no-indirect-ternary.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } });
const nested = { messageId: 'nested' };

tester.run('e2e/no-indirect-ternary', noIndirectTernary, {
  valid: [
    'const label = active ? items.map(item => item.ready ? "yes" : "no") : [];',
    'const name = active ? (value ?? fallback) : undefined;',
    // The built-in rule already reports this direct nesting.
    'const label = active ? (ready ? "yes" : "no") : "off";',
  ],
  invalid: [
    { code: 'const x = (a ? b : c) ? d : e;', errors: [nested] },
    { code: 'const name = error ? ownName ?? (bare ? message : undefined) : undefined;', errors: [nested] },
    { code: 'const enabled = ready ? !(a ? b : c) : false;', errors: [nested] },
    { code: 'const size = valid ? length - (hasBreak ? 0 : 1) : 0;', errors: [nested] },
  ],
});
