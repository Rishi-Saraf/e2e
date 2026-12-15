import type { ContextBase, ContextOptions, WindowScreen, WindowScreens } from '@e2e-dev/core';

/** The test's own context or another client opened by the launch fixture. */
export interface TestContext<Platform extends string = string, Metadata = object> extends ContextBase<Platform, Metadata> {
  /** `default` for the test's own context. */
  readonly name: string;
  /** The name of the config target the context runs on. */
  readonly target: string;
  /** Closes a launched client. The test's own context closes with the test and throws here. */
  dispose(): Promise<void>;
  /** Closes a launched client and does nothing on the test's own context. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** A named client can restore a saved session or a storage snapshot. */
export type TestLaunchOptions<Overrides extends object = object> = Omit<ContextOptions<Overrides>, 'name' | 'storage'> & {
  readonly name: string;
  /** Defaults to the test's target. */
  readonly target?: string;
} & ({ readonly session?: string; readonly storage?: never } | { readonly storage?: Blob; readonly session?: never });

/** A launch on the test's own target keeps the engine's context type. */
export interface LaunchFixture<Own = TestContext, Overrides extends object = object> {
  (options: [Own] extends [never] ? never : TestLaunchOptions<Overrides> & { target?: never }): Promise<Own>;
  (options: [Own] extends [never] ? never : TestLaunchOptions<Overrides>): Promise<TestContext>;
  (options: TestLaunchOptions & { target: string }): Promise<TestContext>;
}

/** The context of an engine with more than one screen: the web, Electron, and the desktop. `S` is the engine's screen. */
export interface TestWindowContext<S extends WindowScreen = WindowScreen, Platform extends string = string, Metadata = object> extends TestContext<Platform, Metadata>, WindowScreens<S> {
  readonly screen: S;
}
