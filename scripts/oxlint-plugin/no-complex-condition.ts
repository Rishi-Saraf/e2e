import { defineRule, type ESTree } from '@oxlint/plugins';

const MAX_TERMS = 4;

/** Count the decisions in one condition, leaving calls and their callbacks independent. */
function terms(node: ESTree.Expression): number {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return terms(node.expression);
    case 'AwaitExpression':
      return terms(node.argument);
    case 'UnaryExpression':
      return node.operator === '!' ? terms(node.argument) : 1;
    case 'LogicalExpression':
      return node.operator === '??' ? 1 : terms(node.left) + terms(node.right);
    default:
      return 1;
  }
}

export const noComplexCondition = defineRule({
  meta: {
    type: 'suggestion',
    docs: { description: 'Limit the number of terms joined by && or || in a branch or loop condition.' },
    messages: {
      complex: 'This condition has {{count}} terms (maximum {{max}}). Name a decision or use an early return.',
    },
  },
  createOnce(context) {
    const check = ({ test }: ESTree.IfStatement | ESTree.ConditionalExpression | ESTree.ForStatement | ESTree.WhileStatement | ESTree.DoWhileStatement) => {
      if (test === null) return;
      const count = terms(test);
      if (count > MAX_TERMS) context.report({ node: test, messageId: 'complex', data: { count, max: MAX_TERMS } });
    };
    return { IfStatement: check, ConditionalExpression: check, ForStatement: check, WhileStatement: check, DoWhileStatement: check };
  },
});
