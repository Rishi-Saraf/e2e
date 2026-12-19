import { defineRule, type ESTree } from '@oxlint/plugins';

/** Oxlint's no-nested-ternary checks the two result arms, but skips tests and nested operators. */
export const noIndirectTernary = defineRule({
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow ternaries in the test of another ternary or behind other operators.' },
    messages: { nested: 'Name this decision or use an early return instead of nesting ternaries.' },
  },
  createOnce(context) {
    return {
      ConditionalExpression(node) {
        let child: ESTree.Node = node;
        let indirect = false;
        for (let parent = child.parent; parent !== null; parent = parent.parent) {
          switch (parent.type) {
            case 'ParenthesizedExpression':
            case 'TSAsExpression':
            case 'TSTypeAssertion':
            case 'TSNonNullExpression':
            case 'TSSatisfiesExpression':
              break;
            case 'BinaryExpression':
            case 'LogicalExpression':
            case 'UnaryExpression':
            case 'AwaitExpression':
              indirect = true;
              break;
            case 'ConditionalExpression':
              if (indirect || parent.test === child) context.report({ node, messageId: 'nested' });
              return;
            default:
              return;
          }
          child = parent;
        }
      },
    };
  },
});
