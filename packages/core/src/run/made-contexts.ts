/**
 * The contexts a test makes beside its own with `context.create()`: each a
 * second host of the test's target, with one session on a handle the test's
 * own engine worker opens beside the test's (`EngineWorker.open`). It joins
 * the attempt (`guest-steps.ts`): its steps are in the test's record under
 * its name, its video and screenshots among the test's artifacts, and it
 * closes with the test. It is built from the attempt's own environment, so
 * its `agent` is the test's, with a replay cache keyed by the context's key
 * (`ContextNames.take`).
 */

import type { AgentCacheContext } from '../cache/context.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { ConfigurationError, E2EError, InfrastructureError, TestError, withHint } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { TestContext, TestContextOptions } from '../types.ts';
import { checkContextName, contextState } from './context-options.ts';
import { restoredStorage } from './storage-blob.ts';
import { isLaunchedContext, type ContextMaker } from './context.ts';
import { WorkerEngine, type RestoredState } from './worker-engine.ts';
import type { AttemptEnvironment } from './fixtures.ts';
import type { AttemptGuests, GuestSession, GuestSteps, MadeGuest } from './guest-steps.ts';
import { closeGuestSession, closeHost, openWithOutput, throwClosingErrors, type ClosingHandoff, type HostOutput } from './host-lifecycle.ts';
import type { SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot } from './records.ts';
import type { StepProgress, StepRecord } from './steps.ts';
import { openSingleAttempt, type SingleAttempt, type StandaloneHostOptions } from './standalone.ts';

/** What the attempt a test runs in gives the contexts the test makes. */
export interface ContextHosting {
  /** What the attempt offers the sessions opened in it: the seat a made context takes. */
  readonly guests: AttemptGuests;
  /** The saved sessions the test listed, in its `session` and `sessions` options: the ones a context may start from. */
  readonly sessions: readonly string[];
  /** Loads a saved session of the test's target. */
  restore(session: string): Promise<RestoredState>;
  /**
   * The replay cache of the agent steps of the context whose key is `key`;
   * undefined when the attempt's steps neither replay nor record. `placed`
   * says where a step of the context's own record stands in the test's.
   */
  cache(key: string, placed: (stepIndex: number) => number | undefined): AgentCacheContext | undefined;
  readonly headed: boolean;
  /** The test's engine worker: each context opens its handle there, beside the test's. */
  readonly worker: WorkerEngine;
  /** Progress of a context's engine outside operations, such as a provider's session notice. */
  notice?(message: string): void;
}

const OFF = { mode: 'off', source: 'default' } as const;

/** A name a test's context took for as long as it is open, with the key its files are named after. */
export interface NamedContext extends MadeGuest {
  /** Frees the name once the context closed: the next context of that name opens under a key of its own. */
  release(): void;
  /** Frees the name and its key, for a context that never opened: the next of its name takes that key, so a retry keeps its recordings' keys from run to run. */
  giveBack(): void;
}

/** The names of the contexts one test made: their files sit beside each other, on a disk that may not tell case apart. */
export class ContextNames {
  /** The names of the contexts open or opening, in lower case. */
  private readonly open = new Set<string>();
  /** How many contexts the test made under each name, in lower case. */
  private readonly made = new Map<string, number>();

  /** Skips explicit names and contexts previously opened in this test. */
  private nextName(): string {
    let count = 1;
    while ((this.made.get(`context-${count}`) ?? 0) > 0) count += 1;
    return `context-${count}`;
  }

  /**
   * Takes `name` for a context opening now, with its key: the name, and from
   * the second context of that name on, its count too. The agent's
   * recordings, the unnamed screenshots, and the video are all named after
   * the key, so a name taken again after its context closed starts apart
   * from the first in each. `~` is in no name, so no key is another's.
   */
  take(name = this.nextName()): NamedContext {
    const lower = name.toLowerCase();
    if (this.open.has(lower)) {
      throw new TestError('INVALID_ARGUMENT', `context.create() already made a context named "${name}" in this test, and it is still open (case does not tell two names apart): give this one another name, or close that one first`);
    }
    this.open.add(lower);
    const count = (this.made.get(lower) ?? 0) + 1;
    this.made.set(lower, count);
    let held = true;
    let counted = true;
    const release = (): void => {
      if (!held) return;
      held = false;
      this.open.delete(lower);
    };
    return {
      name,
      key: count === 1 ? name : `${name}~${count}`,
      release,
      giveBack: () => {
        release();
        if (!counted) return;
        counted = false;
        // A failed opening frees the name before it gives the count back, so a retry may have counted past it meanwhile; its key stays its own.
        if (this.made.get(lower) === count) this.made.set(lower, count - 1);
      },
    };
  }
}

/** A context's part in the test that made it: the seat it holds in the attempt, and where its steps and files go once the test takes it. */
interface OwnedGuest extends ClosingHandoff {
  /** Whether the context records a video for the test. */
  readonly recordsVideo: boolean;
  /** Aborts when the test gives the context up while it opens. */
  readonly signal: AbortSignal;
  /** Whether the test took the open session (`attach`). */
  readonly attached: boolean;
  /** Takes the error the opening failed with: told already when the test gave the context up, else the caller's to meet, and the test's seat is given back. */
  failed(error: unknown): void;
  /**
   * Hands the opening to the attempt to wait out (`GuestSeat.wait`), and
   * returns the caller's promise of it. A fork: the attempt's handler on the
   * opening marks that promise handled, and an opening the caller never
   * awaits must still reject as one nobody handled, which fails its test.
   */
  opening<T>(work: Promise<T>): Promise<T>;
  /** Hands over the open session. False when the test gave the context up meanwhile: it is the caller's to close. */
  attach(session: GuestSession): boolean;
  readonly mirror: (progress: StepProgress, record: StepRecord) => void;
  readonly screenshot: (capture: SessionScreenshot) => void;
  readonly recording: (capture: SessionRecording) => void;
  readonly recordingLink: (link: SessionRecordingLink) => void;
  readonly download: (capture: SessionDownload) => void;
  /** See `GuestSteps.verified`. Nothing before the session is attached. */
  verified(index: number): void;
  /** See `GuestSteps.placed`. Undefined before the session is attached. */
  placed(index: number): number | undefined;
}

/** Seats the context `made` in the attempt `guests` offers, before anything of it is awaited. */
function ownedGuest(guests: AttemptGuests, made: MadeGuest): OwnedGuest {
  const seat = guests.session(made);
  let steps: GuestSteps | undefined;
  /** The screenshots, recordings, and downloads the context's steps are still handing on, which its close waits out. */
  const pending = new Set<Promise<void>>();
  const track = (work: Promise<void> | undefined): void => {
    if (work === undefined) return;
    pending.add(work);
    void work.finally(() => pending.delete(work));
  };
  return {
    recordsVideo: guests.video,
    signal: seat.signal,
    failed: (error) => {
      if (seat.signal.aborted) guests.gaveUp(error);
      // The caller meets this rejection, so nothing of the opening is left running in the test.
      else seat.release();
    },
    opening: (work) => {
      seat.wait(work);
      return work.then((opened) => opened);
    },
    mirror: (progress, record) => steps?.progress(progress, record),
    attach: (session) => {
      steps = seat.take(session);
      return steps !== undefined;
    },
    get attached() {
      return steps !== undefined;
    },
    screenshot: (capture) => track(steps?.screenshot(capture)),
    recording: (capture) => track(steps?.recording(capture)),
    recordingLink: (link) => track(steps?.recordingLink(link)),
    download: (capture) => track(steps?.download(capture)),
    settleScreenshots: async () => {
      while (pending.size > 0) await Promise.all(pending);
    },
    videos: async (recordings) => {
      for (const recording of recordings) await steps?.video(recording);
    },
    verified: (index) => steps?.verified(index),
    placed: (index) => steps?.placed(index),
  };
}

/** The contexts of one attempt: none for most tests. */
export class MadeContexts implements ContextMaker {
  private readonly names = new ContextNames();

  /** `environment` is the one the test's own fixtures are built from, without its owner, which holds this. */
  constructor(private readonly environment: Omit<AttemptEnvironment, 'contextOwner'>, private readonly hosting: ContextHosting) {}

  create(options: unknown = {}): Promise<TestContext> {
    let checked: TestContextOptions;
    let made: NamedContext;
    try {
      checked = this.checkOptions(options);
      // Taken before anything is awaited, so a second create() of the same name is refused however long this one takes.
      made = this.names.take(checked.name);
    } catch (cause) {
      return Promise.reject(cause);
    }
    // The seat is reserved before anything is awaited too, so what opens is this test's however long it takes.
    // One seat for the host and its session: the context is both, and its close ends both.
    const guest = ownedGuest(this.hosting.guests, made);
    return guest.opening(this.open(made, guest, checked).catch((cause: unknown) => {
      // Nothing was recorded under the key of a context never seated.
      if (guest.attached) made.release();
      else made.giveBack();
      guest.failed(cause);
      throw cause;
    }));
  }

  private checkOptions(options: unknown): TestContextOptions {
    if (typeof options !== 'object' || options === null) {
      throw new TestError('INVALID_ARGUMENT', 'context.create() takes an options object');
    }
    rejectUnknownOptions('context.create', options, ['name', 'session', 'storage', 'signal']);
    const name: unknown = Reflect.get(options, 'name');
    const session: unknown = Reflect.get(options, 'session');
    if (name !== undefined) checkContextName(name);
    const { storage, signal } = contextState(options);
    if (session === undefined) return { name, storage, signal };
    if (storage !== undefined) throw new TestError('INVALID_ARGUMENT', 'context.create() takes either storage or session, never both');
    if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'context.create() session must be the name of a session a setup test saves');
    if (!this.hosting.sessions.includes(session)) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        withHint(
          `context.create({ ${name === undefined ? '' : `name: "${name}", `}session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
          `add sessions: ["${session}"] to the test's options`,
        ),
      );
    }
    return { name, session, signal };
  }

  private async open(made: NamedContext, guest: OwnedGuest, options: TestContextOptions): Promise<TestContext> {
    const { environment, hosting } = this;
    const { name } = made;
    // The app's processes run for the test's own target already; this host only drives the app.
    const target: ResolvedTarget = {
      ...environment.target, trace: OFF, video: OFF,
      app: { ...environment.target.app, command: undefined, readyUrl: undefined },
    };
    const { session, storage, signal } = options;
    const state = storage !== undefined ? restoredStorage('context.create()', storage, target) : session === undefined ? undefined : await hosting.restore(session);
    const { opened } = await openWithOutput(undefined, 'e2e-context-', async (output) => {
      // Only what the test's record lists goes to the artifact store: the copies the attempt takes of the context's video and screenshots.
      const config: ResolvedConfig = { ...environment.config, output: output.dir, artifactStore: undefined };
      const notice = hosting.notice?.bind(hosting);
      let released = false;
      const held: (() => void)[] = [];
      const release = (): void => {
        released = true;
        for (const each of held.splice(0)) each();
      };
      const hostOptions: StandaloneHostOptions = {
        // It starts no app command, so no environment of one.
        config, target, env: {}, headed: hosting.headed,
        signal: signal === undefined ? guest.signal : AbortSignal.any([guest.signal, signal]),
        services: environment.services,
        // A secret the context comes to know after the attempt released its others is withdrawn at once, not leaked into later tests.
        holdSecrets: (each) => (released ? each() : void held.push(each)),
        ...(environment.debug === undefined ? {} : { debug: environment.debug }),
        ...(notice === undefined ? {} : { notice: (_target: string, message: string) => notice(`context "${name}": ${message}`) }),
      };
      return this.openSession(made, hostOptions, output, state, guest, release);
    });
    return opened;
  }

  /** Opens the context's one session on a worker of its own, and hands both to the attempt. Closes them itself when it fails. */
  private async openSession(made: NamedContext, hostOptions: StandaloneHostOptions, output: HostOutput, state: RestoredState | undefined, guest: OwnedGuest, release: () => void): Promise<TestContext> {
    const { environment, hosting } = this;
    const { name, key } = made;
    let single: SingleAttempt | undefined;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        const opened = single;
        try {
          throwClosingErrors(
            await closeHost({
              session: async () => (opened === undefined ? [] : closeGuestSession(opened.attempt, guest)),
              host: { close: async () => (opened === undefined ? [] : opened.close()) },
              output,
            }),
            `closing context "${name}"`,
            `context "${name}": `,
          );
        } finally {
          made.release();
        }
      })();
      return closing;
    };
    try {
      const { test } = environment;
      single = await openSingleAttempt(hostOptions, {
        signal: hostOptions.signal,
        agent: environment.agent,
        mirror: (progress, record) => {
          guest.mirror(progress, record);
          // A check that passed here confirms what the test's other contexts did before it, as one of the test's own does.
          if (progress.phase === 'end' && single !== undefined) guest.verified(single.attempt.steps.lastVerifiedStepIndex);
        },
        onScreenshot: guest.screenshot,
        onRecording: guest.recording,
        onRecordingLink: guest.recordingLink,
        onDownload: guest.download,
        ...(guest.recordsVideo ? { video: { keep: 'always', policy: 'best-effort' } as const } : {}),
        cancelsOnClose: {
          closed: () => new E2EError('infrastructure', 'CANCELLED', `context "${name}" is closed`),
          cut: (call) => new E2EError('infrastructure', 'CANCELLED', `context "${name}" closed while ${call} was running`),
        },
        ...(state === undefined ? {} : { state }),
        environment: (own) => {
          const cache = hosting.cache(key, guest.placed);
          return {
            // `toHaveScreenshot` keeps the context's screenshots beside the test file too; the owner's key names the unnamed ones apart from the test's own.
            ...(test === undefined ? {} : { test }),
            attempt: { ...own.attempt, titlePath: environment.attempt.titlePath, index: environment.attempt.index },
            agentContext: environment.agentContext,
            models: environment.models,
            ...(cache === undefined ? {} : { cache }),
            contextOwner: { kind: 'made', contexts: this, name, key, close },
          };
        },
      }, {
        borrows: hosting.worker,
        engine: (options) => new WorkerEngine(options),
        identity: () => ({ testId: environment.attempt.testId, segments: ['context', key] }),
      });
      const opened = single.attempt;
      if (!guest.attach({ root: environment.config.projectRoot, busy: () => opened.steps.busy, abandonRunning: () => opened.steps.abandonRunning(), close, release })) {
        throw new E2EError('infrastructure', 'CANCELLED', `the test that made context "${name}" ended before it was open`);
      }
      const context = opened.fixtures.context;
      if (isLaunchedContext(context)) throw new InfrastructureError('WORKER_PROTOCOL', 'a test context opened as a launched context');
      return context;
    } catch (cause) {
      await close().catch(() => undefined);
      // No test took the context, so nothing reads a screen beside it any more.
      release();
      throw cause;
    }
  }
}
