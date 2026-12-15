/** Compile-time assertions for `context.metadata.browser` and `context.metadata.version`. */
import type { WebContext, BrowserName } from '../../src/index.ts';

declare const context: WebContext;
const name: BrowserName = context.metadata.browser;
const version: string = context.metadata.version;
void name;
void version;
if (context.metadata.browser === 'firefox') void context.metadata.version.split('.');

// @ts-expect-error a brand is not an engine name.
if (context.metadata.browser === 'chrome') void 0;
// @ts-expect-error the identity is read-only.
context.metadata.browser = 'webkit';
// @ts-expect-error the identity is read-only.
context.metadata.version = '1.0';
// @ts-expect-error the version is a property, not a method.
void context.metadata.version();
