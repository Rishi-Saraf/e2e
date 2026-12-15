import { CORE_CONTEXT_MEMBERS } from '@e2e-dev/core/lib/run/context';

/** The names of the members the engine adds to `context`, read off a whole one: core names none of them. */
export function contextMembers(context: unknown): readonly string[] {
  return typeof context === 'object' && context !== null ? Object.keys(context).filter((name) => !CORE_CONTEXT_MEMBERS.has(name)) : [];
}
