import { defineRule, type ESTree } from '@oxlint/plugins';

// Engine and driver nouns that must never leak into `packages/core/src/`.
const ENGINE_TERM = /\b(?:playwright|chromium|webkit|firefox|xcuitest|simctl|agent[-_]?device|swiftui|appkit|uikit)\b/iu;
const ENGINE_IDENT = /(?:playwright|chromium|webkit|firefox|xcuitest|simctl|agentdevice|swiftui|appkit|uikit)/iu;
const PLATFORM_BRANCH_VALUES = new Set(['ios', 'android', 'web', 'electron', 'desktop', 'macos']);

/** Only string literals can name a platform in an equality check. */
function stringLiteral(node: ESTree.Expression | ESTree.PrivateIdentifier): string | undefined {
  return node.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

function isProcessPlatform(node: ESTree.Expression | ESTree.PrivateIdentifier): boolean {
  return (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'Identifier' &&
    node.object.name === 'process' &&
    node.property.type === 'Identifier' &&
    node.property.name === 'platform'
  );
}

/**
 * Keeps `packages/core/src/` platform- and engine-agnostic: rejects engine or
 * driver nouns in code and platform-value equality checks (while leaving Node's
 * `process.platform` OS checks alone).
 */
export const noPlatformInCore = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow engine or platform-specific branching and driver terms inside core.' },
    messages: {
      engineTerm:
        'Core must stay engine-agnostic (found `{{term}}`). Move engine-specific logic behind the `@e2e-dev/core/engine` contract.',
      platformBranch:
        'Core must not branch on engine platform `{{platform}}`. Express behavior as a capability on the `@e2e-dev/core/engine` handle instead.',
    },
  },
  createOnce(context) {
    return {
      Identifier(node) {
        const match = ENGINE_IDENT.exec(node.name);
        if (match !== null) {
          context.report({ node, messageId: 'engineTerm', data: { term: node.name } });
        }
      },
      Literal(node) {
        if (typeof node.value !== 'string') return;
        const match = ENGINE_TERM.exec(node.value);
        if (match !== null) {
          context.report({ node, messageId: 'engineTerm', data: { term: match[0] } });
        }
      },
      BinaryExpression(node) {
        if (node.operator !== '===' && node.operator !== '!==' && node.operator !== '==' && node.operator !== '!=') return;
        if (isProcessPlatform(node.left) || isProcessPlatform(node.right)) return;
        const value = stringLiteral(node.left) ?? stringLiteral(node.right);
        if (value !== undefined && PLATFORM_BRANCH_VALUES.has(value.toLowerCase())) {
          context.report({ node, messageId: 'platformBranch', data: { platform: value } });
        }
      },
    };
  },
});
