import { defineRule, type ESTree } from '@oxlint/plugins';

/** Only a single assignment counts. A branch doing other work has its own control flow. */
function assigns(statement: ESTree.Statement, name: string): boolean {
  if (statement.type === 'BlockStatement') {
    const [only] = statement.body;
    return only !== undefined && statement.body.length === 1 && assigns(only, name);
  }
  if (statement.type !== 'ExpressionStatement') return false;
  const { expression } = statement;
  if (expression.type !== 'AssignmentExpression' || expression.operator !== '=') return false;
  return expression.left.type === 'Identifier' && expression.left.name === name;
}

/** All branches select an alternative for one variable, possibly keeping its initial value. */
function selectsValue(branch: ESTree.IfStatement, name: string): boolean {
  if (!assigns(branch.consequent, name)) return false;
  if (branch.alternate === null) return true;
  if (branch.alternate.type === 'IfStatement') return selectsValue(branch.alternate, name);
  return assigns(branch.alternate, name);
}

export const noBranchInitialization = defineRule({
  meta: {
    type: 'suggestion',
    docs: { description: 'Avoid initializing one variable with a chain of conditional assignments.' },
    messages: { choose: 'Choose {{name}} once. Use a lookup or return each alternative from a named function.' },
  },
  createOnce(context) {
    return {
      IfStatement(node) {
        if (node.alternate?.type !== 'IfStatement') return;
        const { parent } = node;
        if (parent.type !== 'BlockStatement' && parent.type !== 'Program' && parent.type !== 'StaticBlock') return;
        const previous = parent.body[parent.body.indexOf(node) - 1];
        if (previous?.type !== 'VariableDeclaration' || previous.kind !== 'let' || previous.declarations.length !== 1) return;
        const id = previous.declarations[0]?.id;
        if (id?.type !== 'Identifier' || !selectsValue(node, id.name)) return;

        // A branch reading the previous value or a later write means the variable holds changing state.
        const [variable] = context.sourceCode.getDeclaredVariables(previous);
        if (!variable) return;
        for (const reference of variable.references) {
          const [start] = reference.identifier.range;
          if (start >= node.range[0] && start < node.range[1] && reference.isRead()) return;
          if (start >= node.range[1] && reference.isWrite()) return;
        }
        context.report({ node: id, messageId: 'choose', data: { name: id.name } });
      },
    };
  },
});
