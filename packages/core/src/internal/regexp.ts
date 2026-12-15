/** Shared regular-expression plumbing for the glob, text, and URL matchers. */

/** Escapes one character for literal use inside a regexp source. */
export function escapeRegexpChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Compiled wire patterns, bounded; assertion polls test the same pattern many times a second. */
const MAX_CACHED_PATTERNS = 256;
const compiled = new Map<string, (input: string) => boolean>();

/** Reuses a test that starts from the beginning even with sticky or global flags. */
export function compilePattern(source: string, flags: string): (input: string) => boolean {
  const key = `${flags}\n${source}`;
  const cached = compiled.get(key);
  if (cached !== undefined) return cached;
  const pattern = new RegExp(source, flags);
  const test = (input: string): boolean => {
    pattern.lastIndex = 0;
    return pattern.test(input);
  };
  if (compiled.size >= MAX_CACHED_PATTERNS) {
    compiled.delete(compiled.keys().next().value as string);
  }
  compiled.set(key, test);
  return test;
}

/** Tests one input against a wire regexp. */
export function testPattern(source: string, flags: string, input: string): boolean {
  return compilePattern(source, flags)(input);
}
