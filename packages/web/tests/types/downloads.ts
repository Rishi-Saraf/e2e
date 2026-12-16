/** Compile-time contracts for collecting a batch from one download trigger. */
import type { WebContext } from '../../src/index.ts';
declare const context: WebContext;
void (context.waitForDownloads(async () => undefined, { count: 2 }) satisfies Promise<readonly { readonly path: string; readonly suggestedFilename: string }[]>);
// @ts-expect-error a download names its file once, as `path`
void context.waitForDownload(async () => undefined).then((file) => file.absolutePath);
// @ts-expect-error a batch must name the expected count
void context.waitForDownloads(async () => undefined, {});
// @ts-expect-error the trigger is asynchronous
void context.waitForDownloads(() => undefined, { count: 2 });
