/**
 * Config file helpers. `defineConfig` keeps the config's inferred type and
 * types options that depend on other options in the config. `defineService`
 * defines a single service.
 */

import type { AgentTool } from '@e2e-dev/core/lib/types';
import type { CommandConfig, Target, TargetApp } from '../types/project.ts';
import type { CopyableServiceValue, GuaranteedNeeds, Service, ServiceMap, ServiceStartContext, ServiceValues } from '../types/services.ts';
import type { AgentsConfig } from '@e2e-dev/core';
import type { E2EConfig } from '../run-types.ts';

/**
 * Returns `config` unchanged with its inferred type, so `typeof config` can
 * be a type argument of `test.extend`. Use it in place of
 * `satisfies E2EConfig` so options that depend on other options in the
 * config are typed.
 *
 * `Needs` holds what each target lists in `needs`, inferred one target at a
 * time, so each target's `app.command.env` sees the services that target
 * needs. `Config` is inferred without its targets, which are typed through
 * `Needs` alone: when the targets' type also depends on `Config`, TypeScript
 * types `env` before it infers `Needs`. A target is never intersected with
 * its own inferred type either, so a wrong value is reported on its line,
 * not as `never` on every other line of the target. A `Config` given as a
 * type argument leaves `Needs` at its default, and then its targets are
 * checked too.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig, 'agents' | 'services' | 'targets'> & object,
  Services extends ServiceMap = {},
  const Needs extends readonly unknown[] = readonly unknown[],
>(
  config: { readonly [Key in keyof Config]: Key extends 'targets' ? (readonly unknown[] extends Needs ? Config[Key] : unknown) : Config[Key] } &
    { readonly services?: Services } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: { readonly [Index in keyof Needs]: CheckedTarget<Needs[Index], Services> } } &
    { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services, GuaranteedNeeds<Needs[number]>>>> } &
    UnknownTargetKeys<Config>,
): Config;
/**
 * A config whose `targets` TypeScript can't type one target at a time, such
 * as `ci ? [shop, blog] : [shop]`: it makes one tuple of the two lists, and
 * one of them doesn't fit it. Each target's `env` and the tool factories see
 * a service with `autoStart: false` as possibly `undefined`, and `needs` is
 * checked as above. `Needs` has no default, and a services map isn't a
 * list of names, so a `Config` given as a type argument, with `Services` or
 * without, skips this signature, which doesn't check targets against it.
 */
export function defineConfig<
  const Config extends Omit<E2EConfig, 'agents' | 'services' | 'targets'> & object,
  const Needs extends readonly string[],
  Services extends ServiceMap = {},
>(
  config: { readonly [Key in keyof Config]: Key extends 'targets' ? unknown : Config[Key] } &
    { readonly services?: Services } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: readonly CheckedTarget<Needs, Services, never>[] } &
    { readonly agents?: CheckedAgents<NoInfer<ServiceValues<Services>>> } &
    UnknownTargetKeys<Config>,
): Config;
export function defineConfig(config: object): object {
  return config;
}

/**
 * A key named after each key a target has that `Target` doesn't, such as
 * `platform`, so `defineConfig` refuses the config, as `satisfies E2EConfig`
 * does, for a target in a variable too. It sits outside `targets`, and its
 * keys use `as`, because TypeScript skips such a mapped type when it looks
 * up the contextual type of a target's `env`. A mapped type over the targets
 * would make `env` untyped while `Config` is still being inferred.
 */
type UnknownTargetKeys<Config> = { readonly [Key in UnknownTargetKey<Config> as `a target has no ${Key & string}`]: never };

/** The keys any target in `Config` has that `Target` doesn't. */
type UnknownTargetKey<Config> = Config extends { readonly targets: readonly (infer Each)[] } ? (Each extends unknown ? Exclude<keyof Each, keyof Target> : never) : never;

/**
 * A target that lists `Needs` in `needs`, its `app.command.env` typed with
 * the services it sees when it needs `Seen`. A list written in the config
 * may name only the services the config always defines. A list typed `string[]`, such as
 * the one of a target typed by an annotation, is checked when the runner
 * loads the config.
 */
type CheckedTarget<Needs, Services, Seen = GuaranteedNeeds<Needs>> = Omit<Target, 'app' | 'needs'> & {
  app?: CheckedApp<NoInfer<ServiceValues<Services, Seen>>>;
  readonly needs?: Needs & (Needs extends readonly [] | readonly [unknown, ...unknown[]] ? readonly DefinedServiceName<Services>[] : readonly string[]);
};

/**
 * A target's `app`, with an `env` function declared as a function rather
 * than as `CommandConfig`'s method, for the reason `CheckedAgents` gives: an
 * `app` whose `env` reads a service the target may not see is refused, such
 * as one shared with a target that doesn't need that service.
 */
type CheckedApp<Values> = Omit<TargetApp<Values>, 'command'> & {
  command?: (Omit<CommandConfig<Values>, 'env'> & {
    env?: Readonly<Record<string, string>> | ((context: { readonly services: Values }) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>);
  }) | undefined;
};

/** The names of the services every member of `Services` defines with an entry that is never `undefined`. */
type DefinedServiceName<Services, Name = keyof Services> = Name extends keyof Services & string ? (undefined extends Services[Name] ? never : Name) : never;

/**
 * The config's agents, with a tool factory declared as a function rather
 * than as `AgentToolFactory`'s method. TypeScript compares a method's
 * parameter both ways, so a factory that reads a service the config doesn't
 * start would still be an `E2EConfig`. A function's parameter is compared
 * one way, so `Values` must be assignable to what the factory reads.
 */
type CheckedAgents<Values> = AgentsConfig<AgentTool | ((context: { readonly services: Values }) => AgentTool)>;

/**
 * Returns `service` unchanged, preserving the inferred type that `start`
 * yields for both the config and tests, and whether it starts on its own.
 * A yielded value that can't be copied to tests is a type error.
 */
export function defineService<Value extends object, AutoStart extends boolean | undefined = true>(
  service: Service<Value, NoInfer<AutoStartOf<AutoStart>>> &
    // Inferred from here, where `undefined` is allowed: without
    // `exactOptionalPropertyTypes`, `autoStart: undefined` would otherwise
    // infer `boolean`, the constraint, since `undefined` isn't a boolean.
    { readonly autoStart?: AutoStart } &
    { start(context: ServiceStartContext): AsyncGenerator<NoInfer<CopyableServiceValue<Value>>, void, undefined> },
): Service<Value, AutoStartOf<AutoStart>>;
export function defineService(service: object): object {
  return service;
}

/** The `autoStart` a service has: `undefined` starts it on its own, like `true`. */
type AutoStartOf<AutoStart> = Exclude<AutoStart, undefined> | (undefined extends AutoStart ? true : never);
