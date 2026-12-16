/** How a target resolves when its `app.url` is a file: no host, so no site, origin, port, or readiness poll. */

import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineValidateOptions } from '@e2e-dev/core/lib/engine/index';
import { engineApp } from '@e2e-dev/core/lib/config/app';
import { checkTargetApp, resolveTargetApp, type ResolvedApp } from '../../src/config/app.ts';
import { idleStart, stubEngine } from '../helpers/fake-engine.ts';

const url = 'file:///tmp/e2e-file-app/site/index.html';

/** An engine whose `validate` accepts any app, a file one included. */
const fileEngine = stubEngine('fake', 'files');

/** The app a target named `web` resolves to from what its config declares. */
const resolve = (declared: object): ResolvedApp => resolveTargetApp('web', checkTargetApp('web', fileEngine, declared), '/tmp/project');

describe('a file app.url', () => {
  it('resolves with no site or origin, as a test environment, identified by the file', () => {
    const app = resolve({ url });
    expect(app.base?.href).toBe(url);
    expect(app.site).toBeUndefined();
    expect(app.environment).toBe('test');
    expect(app.identity).toBe(url);
    expect(app.portRequest).toBeUndefined();
    const info = engineApp(app);
    expect(info.origin).toBeUndefined();
    expect(info.base).toEqual({ href: url, origin: 'file://', basePath: '/tmp/e2e-file-app/site/index.html' });
    expect(info.site).toBeUndefined();
    expect(info.declared).toEqual({ url });
  });

  it('keeps the origin and site of an http app', () => {
    const app = resolve({ url: 'https://app.example.com/shop' });
    expect(engineApp(app)).toEqual({
      origin: 'https://app.example.com',
      base: { href: 'https://app.example.com/shop', origin: 'https://app.example.com', basePath: '/shop' },
      site: 'example.com',
      declared: { url: 'https://app.example.com/shop' },
    });
    expect(app.identity).toBe('https://app.example.com/shop');
  });

  it('needs a readyUrl beside a command, since a file answers no poll', () => {
    const command = { executable: 'npm', args: ['run', 'api'] };
    expect(() => resolve({ url, command })).toThrowError(
      expect.objectContaining({ code: 'APP_URL_REQUIRED', message: expect.stringContaining('a file answers no readiness poll: declare app.readyUrl') }),
    );
    expect(resolve({ url, command, readyUrl: 'http://localhost:4000/health' }).readyUrl).toBe('http://localhost:4000/health');
  });

  it('is refused when the engine\'s validate refuses a file app, prefixed with the target', () => {
    const plain = defineEngine({
      name: 'plain',
      version: '1.0.0',
      platform: 'fake',
      start: idleStart,
      validate: (_app, { fileApp }) => {
        if (fileApp === true) throw new Error('engine "plain" opens no app from this machine\'s disk');
      },
    });
    expect(() => checkTargetApp('web', plain, { url })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'target "web": engine "plain" opens no app from this machine\'s disk' }),
    );
    expect(() => checkTargetApp('web', plain, { url: 'https://app.example.com' })).not.toThrow();
  });

  it('tells the engine it is a file app, by the harness\'s own reading of the URL', () => {
    const seen: EngineValidateOptions[] = [];
    const engine = defineEngine({ name: 'files', version: '1.0.0', platform: 'fake', start: idleStart, validate: (_app, info) => void seen.push(info) });
    checkTargetApp('web', engine, { url });
    checkTargetApp('web', engine, { url: 'FILE:/tmp/e2e-file-app/site/index.html' });
    checkTargetApp('web', engine, { url: 'https://app.example.com' });
    // `file:8443/report` is the host `file` on port 8443, as it was before file apps.
    checkTargetApp('web', engine, { url: 'file:8443/report' });
    expect(seen).toEqual([{ fileApp: true }, { fileApp: true }, {}, {}]);
  });

  it('keeps a host named file an https app', () => {
    const app = resolve({ url: 'file:8443/report' });
    expect(app.base?.href).toBe('https://file:8443/report');
    expect(engineApp(app)).toMatchObject({ origin: 'https://file:8443' });
  });

  it('refuses {port} in a command, having no port to give', () => {
    expect(() => resolve({ url, readyUrl: 'http://localhost:4000', command: { executable: 'serve', args: ['-p', '{port}'] } })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' }),
    );
  });
});
