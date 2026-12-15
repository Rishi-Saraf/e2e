import type { EngineScreen } from './surface.ts';

const identities = new WeakMap<EngineScreen, object>();

/** Keep the session's identity off engine objects and out of diagnostic listings. */
export function sessionWindow({ id, title, location }: EngineScreen, identity: object): EngineScreen {
  const listed = location === undefined ? { id, title } : { id, title, location };
  identities.set(listed, identity);
  return listed;
}

/** The same key for every listing of a window while the session knows it is open. */
export function windowIdentity(listed: EngineScreen): object {
  return identities.get(listed) ?? listed;
}
