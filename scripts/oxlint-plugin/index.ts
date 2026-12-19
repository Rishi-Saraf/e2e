import { definePlugin } from '@oxlint/plugins';
import { noBranchInitialization } from './no-branch-initialization.ts';
import { noChainedTypeAssertions } from './no-chained-type-assertions.ts';
import { noComplexCondition } from './no-complex-condition.ts';
import { noIndirectTernary } from './no-indirect-ternary.ts';
import { noPlatformInCore } from './no-platform-in-core.ts';
import { noUncheckedJson } from './no-unchecked-json.ts';

export default definePlugin({
  meta: { name: 'e2e' },
  rules: {
    'no-branch-initialization': noBranchInitialization,
    'no-chained-type-assertions': noChainedTypeAssertions,
    'no-complex-condition': noComplexCondition,
    'no-indirect-ternary': noIndirectTernary,
    'no-platform-in-core': noPlatformInCore,
    'no-unchecked-json': noUncheckedJson,
  },
});
