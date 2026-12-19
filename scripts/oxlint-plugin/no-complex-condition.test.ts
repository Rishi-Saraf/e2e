import { describe, it } from 'node:test';
import { RuleTester } from 'oxlint/plugins-dev';
import { noComplexCondition } from './no-complex-condition.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: 'ts' } } });
const complex = { messageId: 'complex' };

tester.run('e2e/no-complex-condition', noComplexCondition, {
  valid: [
    'if (a && b && c) { run(); }',
    'if ((ready && enabled) || (retry && !expired)) run();',
    'if (rows.some(row => row.visible && row.enabled) && a && b && c) run();',
    'for (;;) break;',
    'const label = (name ?? fallback) && a && b && c ? name : "";',
    'if ((a && b) || c) { run(); }',
    'const isControl = role !== undefined && CONTROL_ROLES.has(role); const isLeaf = children === undefined && !oversized; if (isControl || isLeaf) { run(); }',
    'if (items.some((x) => x.a && x.b && (x.c || x.d))) { run(); }',
  ],
  invalid: [
    { code: 'if ((a && b) || !(c && d && e)) run();', errors: [complex] },
    { code: 'const x = (a && b && c && d && e) as boolean ? 1 : 2;', errors: [complex] },
    { code: 'if (<boolean>(a && b && c && d && e)) run();', errors: [complex] },
    { code: 'async function run() { if (await (a && b && c && d && e)) work(); }', errors: [complex] },
    { code: 'while (a || b || c || d || e) read();', errors: [complex] },
    { code: 'do read(); while (a || b || c || d || e);', errors: [complex] },
    { code: 'for (; a && b && c && d && e;) read();', errors: [complex] },
    {
      code: "if ((role !== undefined && CONTROL_ROLES.has(role)) || (children === undefined && !STATIC_ROLES.has(role ?? '') && !oversized)) { run(); }",
      errors: [complex],
    },
    {
      code: 'while (a && b && c && d && e && f && g) { run(); }',
      errors: [complex],
    },
    {
      code: 'const out = (a && b && c) || (d && e) ? 1 : 0;',
      errors: [complex],
    },
  ],
});
