/** Compile-time assertions for `context.setNetwork`: the states it takes. */
import type { WebContext } from '../../src/index.ts';

declare const context: WebContext;
void context.setNetwork('offline');
void context.setNetwork('online');

// @ts-expect-error throttling profiles are not states.
void context.setNetwork('slow-3g');
// @ts-expect-error the state is a name, not a boolean.
void context.setNetwork(false);
// @ts-expect-error the state is required.
void context.setNetwork();
