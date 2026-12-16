import { describe, expect, it } from 'vitest';
import { defineEngine, type EngineAppDeclaration } from '@e2e-dev/core/lib/engine/index';
import { engineApp } from '@e2e-dev/core/lib/config/app';
import { checkTargetApp, resolveTargetApp } from '../../src/config/app.ts';
import { idleStart, startWith } from '../helpers/fake-engine.ts';

/** An engine that navigates and records what its `validate` saw. */
function recordingEngine(seen: EngineAppDeclaration[]) {
  return defineEngine({
    name: 'recording',
    version: '1.0.0',
    platform: 'fake',
    start: startWith({ navigate: async () => undefined }),
    validate: (app) => void seen.push(app),
  });
}

describe('EngineApp.declared', () => {
  it('hands the engine every app field but the app process core runs', () => {
    const seen: EngineAppDeclaration[] = [];
    const checked = checkTargetApp('phone', recordingEngine(seen), {
      bundleId: 'com.example.app',
      appPath: 'build/App.app',
      linkBase: 'example://',
      identity: 'example-app',
      environment: 'staging',
      launchArguments: ['--fast'],
      permissions: { camera: 'grant', location: undefined },
      command: { executable: 'serve' },
      readyUrl: 'http://localhost:4000/health',
    });
    const expected = {
      bundleId: 'com.example.app',
      appPath: 'build/App.app',
      linkBase: 'example://',
      identity: 'example-app',
      environment: 'staging',
      launchArguments: ['--fast'],
      permissions: { camera: 'grant' },
    };
    expect(seen).toEqual([expected]);
    expect(checked.declared).toEqual(expected);
  });
});

describe('app.linkBase', () => {
  it("is the engine's to check: core hands it to validate as written, even beside app.url", () => {
    const seen: EngineAppDeclaration[] = [];
    checkTargetApp('web', recordingEngine(seen), { url: 'http://127.0.0.1:3000', linkBase: 'shopapp://' });
    expect(seen).toEqual([{ url: 'http://127.0.0.1:3000', linkBase: 'shopapp://' }]);
  });
});

describe('app.basicAuth', () => {
  const engine = recordingEngine([]);

  it.each([
    ['a string', 'user:hunter2', 'string'],
    ['a number', 1234, 'number'],
    ['null', null, 'null'],
    ['an array', ['user', 'hunter2'], 'an array'],
  ])('names only the type of %s, never the value', (_name, basicAuth, type) => {
    let message = '';
    try {
      checkTargetApp('web', engine, { url: 'https://app.example.com', basicAuth });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`target "web" app.basicAuth must be an object of { username, password }, got ${type}`);
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('1234');
  });

  it('refuses a plain password too short to redact, which would rewrite ordinary text', () => {
    let error: unknown;
    try {
      checkTargetApp('web', engine, { url: 'https://app.example.com', basicAuth: { username: 'ada', password: 'test' } });
    } catch (cause) {
      error = cause;
    }
    expect(error).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringMatching(/^target "web" app\.basicAuth\.password must be at least 6 characters .*; or use secrets\.get\(name\)$/) });
    expect(() => checkTargetApp('web', engine, { url: 'https://app.example.com', basicAuth: { username: 'ada', password: 'test12' } })).not.toThrow();
  });
});

describe('app.basicAuth in validate', () => {
  const password = 'hunter2-synthetic';

  it('hands validate a placeholder password, and keeps the real one on the declaration open reads', () => {
    const seen: EngineAppDeclaration[] = [];
    const checked = checkTargetApp('web', recordingEngine(seen), { url: 'https://app.example.com', basicAuth: { username: 'ada', password } });
    expect(seen.map((app) => app.basicAuth)).toEqual([{ username: 'ada', password: '<withheld>' }]);
    expect(checked.declared.basicAuth).toEqual({ username: 'ada', password });
  });

  it('hands prepare, start, and doctor the declaration without basicAuth', () => {
    const checked = checkTargetApp('web', recordingEngine([]), { url: 'https://app.example.com', basicAuth: { username: 'ada', password } });
    const app = engineApp(resolveTargetApp('web', checked, process.cwd()));
    expect(app.declared).toEqual({ url: 'https://app.example.com' });
    expect(JSON.stringify(app)).not.toContain(password);
  });

  it('never echoes the password in the config error an engine throws from what validate saw', () => {
    // An engine that puts the whole declaration in its error, as a careless one might.
    const echoing = defineEngine({
      name: 'echoing',
      version: '1.0.0',
      platform: 'fake',
      start: idleStart,
      validate: (app) => {
        throw new Error(`cannot drive ${JSON.stringify(app)}`);
      },
    });
    let message = '';
    try {
      checkTargetApp('web', echoing, { url: 'https://app.example.com', basicAuth: { username: 'ada', password } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('target "web": cannot drive');
    for (const form of [password, Buffer.from(password).toString('base64'), Buffer.from(`ada:${password}`).toString('base64')]) {
      expect(message).not.toContain(form);
    }
  });
});
