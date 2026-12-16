/** Compile-time assertions for `context.addInitScript`: the scripts it takes, and an argument only beside a function. */
import type { WebContext } from '../../src/index.ts';

declare const context: WebContext;
void context.addInitScript('window.x = 1');
void context.addInitScript({ path: 'shim.js' });
void context.addInitScript(() => undefined);
void context.addInitScript((wallet) => wallet.address.length, { address: '0xabc' });

// @ts-expect-error an argument goes to a function only.
void context.addInitScript('window.x = 1', { a: 1 });
// @ts-expect-error the argument must be JSON-safe.
void context.addInitScript((arg: Date) => arg, new Date());
// @ts-expect-error a function that takes an argument needs one.
void context.addInitScript((arg: { a: number }) => arg.a);
