/**
 * Unified initial app startup (`openInitialApp`): calls `openApp` whenever the
 * engine implements it, treats `APP_URL_REQUIRED` without `app.url` as nothing
 * to open yet, and falls back to `navigate` when `app.url` is set without `openApp`.
 */

import { describe, expect, it, vi } from 'vitest';
import { launch } from '@e2e-dev/core';
import { ConfigurationError, defineEngine, type EngineSessionHandle } from '@e2e-dev/core/engine';
import { openInitialApp } from '@e2e-dev/core/lib/run/app';

function engineOf(handle: Partial<EngineSessionHandle>) {
  return defineEngine({
    name: 'probe',
    version: '1.0.0',
    platform: 'kiosk',
    start: async () => ({
      launch: async () => ({
        observe: async () => ({ revision: '1', root: { ref: { id: 'root', revision: '1' }, role: 'root' }, viewport: { width: 800, height: 600 } }),
        locate: async () => [],
        perform: async () => undefined,
        actions: { kinds: ['tap'] as const },
        artifacts: { screenshot: async () => new Blob([new Uint8Array()], { type: 'image/png' }) },
        dispose: async () => undefined,
        ...handle,
      }),
      dispose: async () => undefined,
    }),
  });
}

describe('openInitialApp', () => {
  it('calls openApp for an engine with openApp and app.url (even when navigate also exists)', async () => {
    const openApp = vi.fn(async () => undefined);
    const navigate = vi.fn(async () => undefined);
    await using context = await launch(engineOf({ openApp, navigate }), { app: { url: 'https://app.example.com' } });
    expect(await openInitialApp(context.app)).toBe(true);
    expect(openApp).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('treats APP_URL_REQUIRED without app.url as nothing to open yet', async () => {
    const openApp = vi.fn(async () => {
      throw new ConfigurationError('APP_URL_REQUIRED', 'no app.url configured');
    });
    await using context = await launch(engineOf({ openApp, navigate: async () => undefined }));
    expect(await openInitialApp(context.app)).toBe(false);
    expect(openApp).toHaveBeenCalledTimes(1);
  });

  it('launches a pinned app when openApp succeeds without app.url', async () => {
    const openApp = vi.fn(async () => undefined);
    await using context = await launch(engineOf({ openApp, navigate: async () => undefined }), { app: { bundleId: 'com.example.app' } });
    expect(await openInitialApp(context.app)).toBe(true);
    expect(openApp).toHaveBeenCalledTimes(1);
  });

  it('treats UNSUPPORTED_CAPABILITY without app.url or pinned app identity as nothing to open yet', async () => {
    const openApp = vi.fn(async () => {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'mobile() needs app.bundleId or app.appPath');
    });
    await using context = await launch(engineOf({ openApp, navigate: async () => undefined }));
    expect(await openInitialApp(context.app)).toBe(false);
    expect(openApp).toHaveBeenCalledTimes(1);
  });

  it('preserves URL-free APP_URL_REQUIRED diagnostics for query-bearing relative paths and drops unsafe APP_UNREACHABLE detail', async () => {
    const { EngineError } = await import('@e2e-dev/core/engine');
    await using noBase = await launch(
      engineOf({
        navigate: async () => {
          throw new ConfigurationError('APP_URL_REQUIRED', 'screen.navigate() needs app.linkBase to join a path to; the target declares none');
        },
      }),
    );
    await expect(noBase.screen.navigate('/orders?token=secret')).rejects.toMatchObject({
      code: 'APP_URL_REQUIRED',
      message: expect.stringContaining('app.linkBase'),
    });

    await using unreachable = await launch(
      engineOf({
        navigate: async () => {
          throw new EngineError('APP_UNREACHABLE', 'failed at /login?token=secret123', { retryable: false });
        },
      }),
      { app: { url: 'http://127.0.0.1:4599' } },
    );
    const error = await unreachable.screen.navigate('/login').then(() => undefined, (cause: unknown) => cause as Error);
    expect(error).toMatchObject({ code: 'APP_UNREACHABLE' });
    expect(error?.message).not.toContain('secret123');
    expect(String(error?.cause)).not.toContain('secret123');
  });

  it('returns false when neither openApp nor app.url is present', async () => {
    await using context = await launch(engineOf({ navigate: async () => undefined }));
    expect(await openInitialApp(context.app)).toBe(false);
  });
});
