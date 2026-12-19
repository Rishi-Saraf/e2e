/**
 * Which handle each page of a browser belongs to. The browser session
 * auto-attaches to every page target and holds each new one before it runs
 * (`waitForDebuggerOnStart`), so the handle whose browser context it is sets
 * the page up (its init scripts, emulation, routes, app log) before the
 * page's first document runs: a tab the engine opens, and one the app opens.
 * A page no handle owns runs at once and is let go. A target of a context
 * another connection to the browser created is only let go: that
 * connection sets it up and lets it run, and a worker runs on the first
 * resume any connection sends.
 */

import type { Protocol } from 'devtools-protocol';
import type { Connection } from './cdp/connection.ts';

/** What a handle does with each page of its browser context as it attaches. */
type AttachHandler = (event: Protocol.Target.AttachedToTargetEvent) => void;

const routers = new WeakMap<Connection, TargetRouter>();

/** Lets a held target run, unless `resume` is false, and detaches from it; never throws. */
export function releaseTarget(connection: Connection, sessionId: string, resume = true): void {
  // A detach sent with the resume can drop it, and a worker held on start then never runs.
  const resumed = resume ? connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined) : Promise.resolve();
  void resumed.then(() => connection.root.send('Target.detachFromTarget', { sessionId })).catch(() => undefined);
}

export class TargetRouter {
  private readonly owners = new Map<string, AttachHandler>();
  private readonly background = new Map<Promise<Protocol.Target.CreateTargetResponse>, { contextId: string | undefined; accept: AttachHandler }>();
  private enabled: Promise<void> | undefined;
  private defaultContext: Promise<string | undefined> | undefined;

  private constructor(private readonly connection: Connection) {
    connection.root.on('Target.attachedToTarget', (event) => void this.route(event));
  }

  /** The one router of a connection. */
  static of(connection: Connection): TargetRouter {
    let router = routers.get(connection);
    if (router === undefined) {
      router = new TargetRouter(connection);
      routers.set(connection, router);
    }
    return router;
  }

  /** Hands every page of `browserContextId` that attaches from now on to `handler`; returns the release. */
  own(browserContextId: string, handler: AttachHandler): () => void {
    const owner = this.owners.get(browserContextId);
    if (owner !== undefined && owner !== handler) throw new Error('browser context already has an owner');
    this.owners.set(browserContextId, handler);
    return () => {
      if (this.owners.get(browserContextId) === handler) this.owners.delete(browserContextId);
    };
  }

  /** Turns auto-attach on, once per connection: every page already open attaches now, each new one as it opens. */
  enable(): Promise<void> {
    this.defaultContext ??= this.connection.root.send('Target.getBrowserContexts').then(({ defaultBrowserContextId }) => defaultBrowserContextId, () => undefined);
    this.enabled ??= this.connection.root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch((cause: unknown) => {
      this.enabled = undefined;
      throw cause;
    });
    return this.enabled;
  }

  /** Match even when the attachment arrives before the createTarget reply. */
  claimBackground(contextId: string | undefined, created: Promise<Protocol.Target.CreateTargetResponse>, accept: AttachHandler): () => void {
    this.background.set(created, { contextId, accept });
    return () => void this.background.delete(created);
  }

  private async route(event: Protocol.Target.AttachedToTargetEvent): Promise<void> {
    const { targetInfo, sessionId } = event;
    // The session exists before anything else of it arrives, so none of its events is dropped.
    this.connection.session(sessionId);
    if (targetInfo.type === 'page') {
      for (const [created, { contextId, accept }] of this.background) {
        if (contextId !== undefined && contextId !== targetInfo.browserContextId) continue;
        if ((await created.catch(() => undefined))?.targetId !== targetInfo.targetId) continue;
        if (this.background.has(created)) accept(event);
        else releaseTarget(this.connection, sessionId);
        return;
      }
    }
    const owner = (targetInfo.type === 'page' || targetInfo.type === 'service_worker') && targetInfo.browserContextId !== undefined ? this.owners.get(targetInfo.browserContextId) : undefined;
    if (owner === undefined) {
      releaseTarget(this.connection, sessionId, await this.mayResume(targetInfo.browserContextId));
      return;
    }
    try {
      owner(event);
    } catch {
      releaseTarget(this.connection, sessionId);
    }
  }

  /** Whether a target of `contextId` that no handle takes may run: not in a context another connection created, which sets it up first. */
  private async mayResume(contextId: string | undefined): Promise<boolean> {
    if (contextId === undefined || this.owners.has(contextId)) return true;
    // Unknown default context: resume, as a held target nobody resumes never runs.
    const defaultContext = await this.defaultContext;
    return defaultContext === undefined || defaultContext === contextId;
  }
}
