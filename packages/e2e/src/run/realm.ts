/** Suite realm lifecycle: module re-import, beforeAll/afterAll scope tracking. */

import type { ActiveConfigContext } from '../config/config-identity.ts';
import { collectFile, inLoadOf } from '../collect/collect-file.ts';
import { PollScope, runInPollScope } from '../expect/poll-scope.ts';
import {
  classifyError,
  E2EError,
  serializeError,
  TestTimeoutError,
  type SerializedError,
} from '@e2e-dev/core/lib/internal/errors';
import { DebugTrace } from '@e2e-dev/core/lib/internal/debug';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { AttemptTimeout } from './attempt-timeout.ts';
import { deriveTestIds, type CollectedFile, type CollectedTest } from '../collect/collect.ts';
import {
  groupTitles,
  hooksFor,
  scopeChain,
  type ModuleRegistration,
  type RegisteredHook,
  type RegisteredTest,
  type Scope,
  type SuiteHook,
  type TestHook,
} from '../collect/registry.ts';
import type { TestTargetPair } from '../collect/select.ts';
import type { RunError } from './records.ts';

/** The test module a realm imports: the project-relative path its results carry, and where it is on disk. */
export type FileRef = Pick<CollectedFile, 'file' | 'absolutePath'>;

export interface Realm {
  /** The project-relative test file, which a hook failure names so a rerun can find its scope's tests. */
  file: string;
  registration: ModuleRegistration;
  /** Registered tests by derived test ID, for per-attempt lookup. */
  testsById: ReadonlyMap<string, RegisteredTest>;
  /**
   * Scopes whose beforeAll ran in this realm, in entry order (outermost
   * first), each with the failure that ended its beforeAll if one did. A scope
   * leaves the map when its afterAll has run.
   */
  entered: Map<Scope, { failed: SerializedError | undefined }>;
}

/** Finds a registered test in a re-imported realm by its derived test ID. */
export function findRegistered(realm: Realm, test: Pick<CollectedTest, 'id'>): RegisteredTest | undefined {
  return realm.testsById.get(test.id);
}

/**
 * Runs one hook, or a fixture teardown, within its budget: a fixed one, or
 * one `test.setTimeout` can move. One that overruns
 * fails with the runner's timeout error naming `label`; `onTimeout` lets the
 * caller cancel what it started. The hook owns the `expect.poll` calls it
 * starts: one still running when it returns fails it with
 * `STEP_NOT_AWAITED` and is cancelled, and one left by a hook that failed is
 * cancelled beside that failure.
 */
export async function runHook(
  label: string,
  run: () => void | Promise<void>,
  timeout: number | AttemptTimeout,
  onTimeout?: () => void,
): Promise<void> {
  const polls = new PollScope(`the ${label}`);
  const work = runInPollScope(polls, () => Promise.resolve().then(run));
  const timedOut = (): Error => {
    onTimeout?.();
    return new TestTimeoutError(`${label} timed out`);
  };
  try {
    await (typeof timeout === 'number' ? withTimeout(work, timeout, timedOut) : timeout.race(work, timedOut));
  } catch (cause) {
    polls.close();
    throw cause;
  }
  const notAwaited = polls.close();
  if (notAwaited !== undefined) throw notAwaited;
}

/** What suite hooks run on; see `SuiteHooks`. */
export interface SuiteHookRunner {
  /** Runs one suite hook with its worker fixtures, within `timeoutMs`. */
  run(hook: SuiteHook, timeoutMs: number): Promise<void>;
}

export interface RealmManagerOptions {
  readonly targetName: string;
  readonly suiteHooks: SuiteHookRunner;
  readonly timeout: number;
  readonly cleanupTimeout: number;
  /** Run-level error sink for hook failures. */
  readonly runErrors: RunError[];
  /** What collection rewrites titles with (`collectModule`), so a realm's tests match the collected ids. */
  readonly redactTitle: (title: string) => string;
  readonly activeConfig?: ActiveConfigContext | undefined;
  readonly debug?: DebugTrace;
}

/** Creates realms and runs suite-scope hooks with per-realm entry tracking. */
export class RealmManager {
  private realmCounter = 0;
  private readonly debug: DebugTrace;
  /**
   * By file, the module instance `keep` was handed. The file's next unit on
   * this worker runs in it, so tests of one file that run apart import the
   * file once per worker, and whatever the file's imports registered on that
   * import stays registered.
   */
  private readonly reusable = new Map<string, ModuleRegistration>();

  constructor(private readonly options: RealmManagerOptions) {
    this.debug = options.debug ?? new DebugTrace(false);
  }

  /** Re-imports one test module in a fresh realm. */
  async create(file: FileRef): Promise<Realm> {
    this.realmCounter += 1;
    const registration = await this.debug.time('realm.import', () =>
      collectFile(file.absolutePath, `${this.options.targetName}-${this.realmCounter}`, this.options.redactTitle, undefined, this.options.activeConfig),
    );
    return this.adopt(registration, file);
  }

  /**
   * Wraps a registration no realm holds as a realm: one that was just
   * imported and has run nothing yet, or one `takeReusable` handed over. The
   * worker resolves every unit's pairs against a registration; adopting that
   * one saves the unit an import of the same file.
   */
  adopt(registration: ModuleRegistration, file: FileRef): Realm {
    const ids = deriveTestIds(file.file, registration.tests);
    const testsById = new Map<string, RegisteredTest>();
    for (let index = 0; index < registration.tests.length; index += 1) {
      testsById.set(ids[index]!, registration.tests[index]!);
    }
    return { file: file.file, registration, testsById, entered: new Map() };
  }

  /** Hands over the instance `keep` was handed for a file, which the caller's unit then runs in. */
  takeReusable(file: string): ModuleRegistration | undefined {
    const registration = this.reusable.get(file);
    this.reusable.delete(file);
    return registration;
  }

  /** Keeps the instance of a realm that was left, in a unit where nothing failed, for the file's next unit. */
  keep(realm: Realm): void {
    this.reusable.set(realm.file, realm.registration);
  }

  /**
   * A test's hooks of one kind in execution order.
   * `beforeEach` runs outer scope to inner, each scope's hooks in declaration
   * order, wherever in the file a scope's hooks were declared relative to the
   * test or to nested groups. `afterEach` mirrors it: inner scope to outer,
   * each scope's hooks in reverse declaration order.
   */
  hooksFor(realm: Realm, test: RegisteredTest, kind: TestHook['kind']): TestHook[] {
    const ordered = hooksFor(realm.registration, test).filter((hook): hook is TestHook => hook.kind === kind);
    return kind === 'beforeEach' ? ordered : ordered.toReversed();
  }

  /** Enters suite scopes for a test, running pending beforeAll hooks. */
  async enterScopes(realm: Realm, test: RegisteredTest): Promise<SerializedError | undefined> {
    return this.inRealm(realm, async (hooks) => {
      for (const scope of scopeChain(test)) {
        const entered = realm.entered.get(scope);
        if (entered !== undefined) {
          if (entered.failed !== undefined) return entered.failed;
          continue;
        }
        let failed: SerializedError | undefined;
        for (const hook of this.scopeHooks<SuiteHook>(realm, scope, 'beforeAll')) {
          try {
            await hooks.run(hook, this.options.timeout);
          } catch (cause) {
            failed = this.hookFailed(realm, scope, 'beforeAll', cause);
            break;
          }
        }
        realm.entered.set(scope, { failed });
        if (failed !== undefined) return failed;
      }
      return undefined;
    });
  }

  /**
   * Closes every entered scope that none of `remaining` (the pairs still to
   * run in this realm) belongs to, innermost first, running its afterAll
   * hooks in reverse declaration order. A scope's afterAll therefore runs
   * when its last runnable member leaves it, not when
   * the file ends: one describe's teardown never runs after a sibling's tests.
   *
   * Returns the first afterAll failure. Every failure is a run error, and the
   * remaining hooks and scopes still run; the caller decides what the realm
   * is still good for (spec: an afterAll failure discards the suite instance).
   */
  async leaveFinished(
    realm: Realm,
    remaining: readonly TestTargetPair[],
  ): Promise<SerializedError | undefined> {
    const needed = new Set<Scope>();
    for (const pair of remaining) {
      // A pair the realm cannot find never runs here, so it holds nothing open.
      const registered = findRegistered(realm, pair.test);
      if (registered !== undefined) for (const scope of scopeChain(registered)) needed.add(scope);
    }
    return this.inRealm(realm, async (hooks) => {
      let failure: SerializedError | undefined;
      for (const scope of [...realm.entered.keys()].toReversed()) {
        if (needed.has(scope)) continue;
        realm.entered.delete(scope);
        for (const hook of this.scopeHooks<SuiteHook>(realm, scope, 'afterAll').toReversed()) {
          try {
            await hooks.run(hook, this.options.cleanupTimeout);
          } catch (cause) {
            const failed = this.hookFailed(realm, scope, 'afterAll', cause);
            failure ??= failed;
          }
        }
      }
      return failure;
    });
  }

  /** Closes every entered scope: the realm ends here. */
  async leave(realm: Realm): Promise<void> {
    await this.leaveFinished(realm, []);
  }

  /** Runs `work` with the suite hook runner, inside the realm's module load. */
  private async inRealm<T>(realm: Realm, work: (hooks: SuiteHookRunner) => Promise<T>): Promise<T> {
    return inLoadOf(realm.registration, () => work(this.options.suiteHooks));
  }

  /**
   * Records a suite hook failure as a run error. No test result carries it,
   * so it names its scope the way results do, for `--last-failed` to run
   * the tests in it again.
   */
  private hookFailed(realm: Realm, scope: Scope, phase: 'beforeAll' | 'afterAll', cause: unknown): SerializedError {
    const failed = serializeError(
      new E2EError('test', 'HOOK_FAILED', `${phase} failed: ${classifyError(cause).message}`, { cause }),
      {
        phase,
        scopeId: scopeId(scope),
        scope: { file: realm.file, targetId: this.options.targetName, titlePath: scope === undefined ? [] : groupTitles(scope) },
      },
    );
    this.options.runErrors.push({ error: failed });
    return failed;
  }

  /** One scope's hooks of one kind, in declaration order. */
  private scopeHooks<Hook extends RegisteredHook>(
    realm: Realm,
    scope: Scope,
    kind: Hook['kind'],
  ): Hook[] {
    return realm.registration.hooks.filter(
      (hook): hook is Hook => hook.kind === kind && hook.group === scope,
    );
  }

}

/** The scope's report identity: its title path, or `file` for the file scope. */
function scopeId(scope: Scope): string {
  return scope === undefined ? 'file' : groupTitles(scope).join(' \u203a ');
}
