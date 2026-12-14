/** Named clients of one test. The attempt owns their lifetime, report and replay settlement. */

import type { AgentCacheContext } from '../cache/context.ts';
import type { ResolvedConfig, ResolvedTarget } from '../config/resolve.ts';
import { ConfigurationError, E2EError, InfrastructureError, TestError, withHint } from '../internal/errors.ts';
import { rejectUnknownOptions } from '../internal/options.ts';
import type { TestContext } from '../types.ts';
import { checkContextName, checkStorage } from './context-options.ts';
import { restoredStorage } from './storage-blob.ts';
import { isLaunchedContext } from './context.ts';
import type { WorkerEngine, RestoredState } from './worker-engine.ts';
import type { AttemptEnvironment } from './fixtures.ts';
import type { AttemptGuests, GuestSession, GuestSteps } from './guest-steps.ts';
import { closeGuestSession, closeHost, openWithOutput, throwClosingErrors, type ClosingHandoff, type HostOutput } from './host-lifecycle.ts';
import type { SessionDownload, SessionRecording, SessionRecordingLink, SessionScreenshot } from './records.ts';
import type { StepProgress, StepRecord } from './steps.ts';
import { targetIdentity, type SessionIdentity } from './sessions.ts';
import { isEngineHandle } from '../engine/manifest.ts';
import { canonicalDigest } from '../internal/ids.ts';
import { isRecord } from '../internal/objects.ts';
import { openContextAttempt, type ContextAttempt, type StandaloneHostOptions } from './standalone.ts';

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
  cache(target: SessionIdentity, key: string, placed: (stepIndex: number) => number | undefined): AgentCacheContext | undefined;
  readonly headed: boolean;
  /** The runner owns this worker for the duration of the test. */
  readonly worker: WorkerEngine;
  /** Progress of a context's engine outside operations, such as a provider's session notice. */
  notice?(message: string): void;
}

const OFF = { mode: 'off', source: 'default' } as const;

interface LaunchDestination {
  readonly target: ResolvedTarget;
  readonly replayKey?: string;
}

interface LaunchRequest extends LaunchDestination {
  readonly name: string;
  readonly storage: Blob | undefined;
  readonly session: string | undefined;
}

/** Resolve once, so storage, replay, fixtures and worker acquisition all use the same destination. */
function launchTarget(environment: Pick<AttemptEnvironment, 'config' | 'target'>, worker: WorkerEngine, name: unknown, options: unknown): LaunchDestination {
  const target = name === undefined || name === environment.target.name ? environment.target : environment.config.targets.find((item) => item.name === name);
  if (target === undefined) throw new ConfigurationError('UNKNOWN_TARGET', `launch() needs a configured target name, got ${JSON.stringify(name)}`);
  if (target.name !== environment.target.name && target.app.command !== undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot start app.command on another target "${target.name}": start the app separately`);
  }
  if (options === undefined) return { target };
  if (!isRecord(options)) throw new TestError('INVALID_ARGUMENT', 'launch() options must be an object');
  if (target.engine.forLaunch === undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `target "${target.name}" does not accept launch() options`);
  }
  const result = target.engine.forLaunch(options, target === environment.target ? worker.workerData : undefined);
  if (typeof result?.replayKey !== 'string') throw new ConfigurationError('INVALID_CONFIG', 'forLaunch() must return a replayKey string');
  const { engine, replayKey } = result;
  if (!isEngineHandle(engine) || engine.name !== target.engine.name || engine.platform !== target.platform || engine.version !== target.engine.version) {
    throw new ConfigurationError('INVALID_CONFIG', 'forLaunch() must return a configured engine with the same name, version and platform');
  }
  return { target: { ...target, engine }, replayKey };
}

/** Keep the destination visible in traces while separating parent targets and engine overrides. */
function replayIdentity(parent: ResolvedTarget, launch: LaunchDestination): SessionIdentity {
  const target = targetIdentity(launch.target);
  if (target.targetId === parent.name && launch.replayKey === undefined) return target;
  const { targetId, platform, engineName, appIdentity } = targetIdentity(parent);
  return {
    ...target,
    appIdentity: canonicalDigest({
      parent: { targetId, platform, engineName, appIdentity },
      destination: target.appIdentity,
      options: launch.replayKey ?? null,
    }),
  };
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
function ownedGuest(guests: AttemptGuests, name: string): OwnedGuest {
  const seat = guests.session(name);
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
export class MadeContexts {
  private readonly names = new Set<string>();

  /** `environment` is the one the test's own fixtures are built from, without its owner, which holds this. */
  constructor(private readonly environment: Omit<AttemptEnvironment, 'contextOwner'>, private readonly hosting: ContextHosting) {}

  /** Reserve both the name and the attempt's cleanup slot before yielding to another launch. */
  readonly launch = (options: unknown): Promise<TestContext> => {
    let made: LaunchRequest;
    try {
      made = this.checkOptions(options);
    } catch (cause) {
      return Promise.reject(cause);
    }
    const key = made.name.toLowerCase();
    if (this.names.has(key)) {
      return Promise.reject(new TestError('INVALID_ARGUMENT', `launch() already used the name "${made.name}" in this test: use a unique name even after close()`));
    }
    this.names.add(key);
    const guest = ownedGuest(this.hosting.guests, made.name);
    return guest.opening(this.open(made, guest).catch((cause: unknown) => {
      // An opening that never produced a client can be retried with the same name.
      if (!guest.attached) this.names.delete(key);
      guest.failed(cause);
      throw cause;
    }));
  };

  private checkOptions(input: unknown): LaunchRequest {
    if (!isRecord(input)) throw new TestError('INVALID_ARGUMENT', 'launch() takes an options object with a name');
    rejectUnknownOptions('launch', input, ['name', 'session', 'storage', 'target', 'options']);
    const { name, session } = input;
    checkContextName(name, 'launch()');
    const storage = checkStorage('launch()', input['storage']);
    const destination = launchTarget(this.environment, this.hosting.worker, input['target'], input['options']);
    const { target } = destination;
    if (session !== undefined) {
      if (storage !== undefined) throw new TestError('INVALID_ARGUMENT', 'launch() takes either storage or session, never both');
      if (typeof session !== 'string' || session === '') throw new TestError('INVALID_ARGUMENT', 'launch() session must be the name of a session a setup test saves');
      if (target.name !== this.environment.target.name) {
        throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `launch() cannot restore session "${session}" on "${target.name}": setup sessions run on the test's own target`);
      }
      if (!this.hosting.sessions.includes(session)) {
        throw new ConfigurationError('INVALID_CONFIG', withHint(
          `launch({ name: "${name}", session: "${session}" }) starts from a session the test does not list, so the setup test that saves it may not have run`,
          `add sessions: ["${session}"] to the test's options`,
        ));
      }
    }
    return { name, session, storage, ...destination };
  }

  private async open(made: LaunchRequest, guest: OwnedGuest): Promise<TestContext> {
    const { environment, hosting } = this;
    const { name, session, storage } = made;
    const target: ResolvedTarget = {
      ...made.target, trace: OFF, video: OFF,
      app: { ...made.target.app, command: undefined, readyUrl: undefined },
    };
    const state = storage !== undefined ? restoredStorage('launch()', storage, target) : session === undefined ? undefined : await hosting.restore(session);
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
        signal: guest.signal,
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

  /** Hands the session to the attempt. A failed opening closes its own resources. */
  private async openSession(made: LaunchRequest, hostOptions: StandaloneHostOptions, output: HostOutput, state: RestoredState | undefined, guest: OwnedGuest, release: () => void): Promise<TestContext> {
    const { environment, hosting } = this;
    const { name } = made;
    let single: ContextAttempt | undefined;
    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        const opened = single;
        throwClosingErrors(
          await closeHost({
            session: async () => (opened === undefined ? [] : closeGuestSession(opened.attempt, guest)),
            host: { close: async () => (opened === undefined ? [] : opened.close()) },
            output,
          }),
          `closing context "${name}"`,
          `context "${name}": `,
        );
      })();
      return closing;
    };
    try {
      const { test } = environment;
      single = await openContextAttempt(hosting.worker, hostOptions, {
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
          const cache = hosting.cache(replayIdentity(environment.target, made), name, guest.placed);
          return {
            // `toHaveScreenshot` keeps the context's screenshots beside the test file too; the owner's name names the unnamed ones apart from the test's own.
            ...(test === undefined ? {} : { test }),
            attempt: { ...own.attempt, titlePath: environment.attempt.titlePath, index: environment.attempt.index },
            agentContext: environment.agentContext,
            models: environment.models,
            ...(cache === undefined ? {} : { cache }),
            contextOwner: { kind: 'made', name, close },
          };
        },
      }, {
        identity: () => ({ testId: environment.attempt.testId, segments: ['context', name] }),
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
