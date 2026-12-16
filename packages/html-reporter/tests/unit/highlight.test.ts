import { describe, expect, it } from 'vitest';
import { tokenize } from '../../app/highlight.ts';

/** The coloured parts of a line as `kind:text`, in order. */
const coloured = (line: string) =>
  tokenize(line)
    .filter((token) => token.kind !== undefined)
    .map((token) => `${token.kind}:${token.text}`);

describe('tokenize', () => {
  it('keeps every character of the line, in order', () => {
    const line = "    await expect(screen.getByLabel('Hold state')).toHaveText(`pressed ${count} times`, { timeout: 1_500 }); // slow";

    expect(
      tokenize(line)
        .map((token) => token.text)
        .join(''),
    ).toBe(line);
  });

  it('colours keywords, strings, numbers, and comments', () => {
    expect(coloured("const size = pick('it\\'s // medium', 2.5); // 3 left")).toEqual(['keyword:const', "string:'it\\'s // medium'", 'number:2.5', 'comment:// 3 left']);
  });

  it('leaves a property or an identifier that only looks like a keyword or a number plain', () => {
    expect(coloured('expect.soft(item2.type).not.toBe(typeOf(newest))')).toEqual([]);
  });

  it('does not colour a quote that never closes on the line as a string', () => {
    expect(coloured('  await agent.act(`open the menu')).toEqual(['keyword:await']);
  });
});
