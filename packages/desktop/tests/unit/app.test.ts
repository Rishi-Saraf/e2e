import { describe, expect, it } from 'vitest';
import { launchArgumentList, validateDesktopApp } from '../../src/app.ts';

describe('launchArgumentList', () => {
  it('passes a list through as given and sends nothing for none, on either OS', () => {
    for (const platform of ['macos', 'windows'] as const) {
      expect(launchArgumentList({ launchArguments: ['-e2e', 'YES'] }, platform)).toEqual(['-e2e', 'YES']);
      expect(launchArgumentList({}, platform)).toEqual([]);
    }
    expect(launchArgumentList({ launchArguments: {} }, 'macos')).toEqual([]);
  });

  it('spells an object as user defaults the way NSUserDefaults reads them', () => {
    expect(launchArgumentList({ launchArguments: { AppleLanguages: ['fr', 'en-GB'], AppleLocale: 'fr_FR', e2e: true, dark: false, retries: 3, offset: -1, mode: '(draft)', flag: '-x', quote: 'say "hi"\\' } }, 'macos')).toEqual([
      '-AppleLanguages', '(fr, en-GB)',
      '-AppleLocale', 'fr_FR',
      '-e2e', 'YES',
      '-dark', 'NO',
      '-retries', '3',
      '-offset', '"-1"',
      '-mode', '"(draft)"',
      '-flag', '"-x"',
      '-quote', '"say \\"hi\\"\\\\"',
    ]);
  });

  it('never spells an object as macOS user defaults for a Windows app', () => {
    expect(() => launchArgumentList({ launchArguments: { e2e: true } }, 'windows')).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });
});

describe('validateDesktopApp', () => {
  it('refuses object launch arguments on Windows at config load, and takes a list there', () => {
    expect(() => validateDesktopApp({ appPath: 'build/App.exe', launchArguments: { e2e: true } }, {}, 'windows')).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('a Windows desktop() target takes a list of command-line arguments') }),
    );
    expect(validateDesktopApp({ appPath: 'build/App.exe', launchArguments: ['--profile', 'test'] }, {}, 'windows')).toEqual({ appIdentity: 'build/App.exe' });
    expect(validateDesktopApp({ appPath: 'build/App.app', launchArguments: { e2e: true } }, {}, 'macos')).toEqual({ appIdentity: 'build/App.app' });
  });

  it('names one build by one identity however its relative path is spelled', () => {
    const identity = (appPath: string, platform: 'macos' | 'windows' = 'macos') => validateDesktopApp({ appPath }, {}, platform).appIdentity;
    for (const spelled of ['build/App.app', './build/App.app', 'build/App.app/', 'build//App.app', './build/./App.app/']) {
      expect(identity(spelled), spelled).toBe('build/App.app');
    }
    expect(identity('.\\build\\App.exe', 'windows')).toBe('build/App.exe');
    expect(identity('build/App.exe', 'windows')).toBe('build/App.exe');
    // A bundle id names the app before any path does.
    expect(validateDesktopApp({ bundleId: 'com.example.app', appPath: './build/App.app' }, {}, 'macos')).toEqual({ appIdentity: 'com.example.app' });
  });

  it('validates app.openFiles as an array of non-empty file paths without NUL characters', () => {
    expect(validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: [] }, {}, 'macos')).toEqual({ appIdentity: 'com.apple.Preview' });
    expect(validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: ['fixtures/sample.png', '/tmp/doc.pdf'] }, {}, 'macos')).toEqual({ appIdentity: 'com.apple.Preview' });
    expect(validateDesktopApp({ appPath: 'build/App.exe', openFiles: ['fixtures\\doc.txt'] }, {}, 'windows')).toEqual({ appIdentity: 'build/App.exe' });
    for (const bad of ['sample.png', null, 42, { path: 'sample.png' }]) {
      expect(() => validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: bad }, {}, 'macos')).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.openFiles must be an array of file paths') }),
      );
    }
    for (const badItem of ['', '   ', 42, null, undefined]) {
      expect(() => validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: ['ok.png', badItem] }, {}, 'macos')).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.openFiles item 1 must be a non-empty file path') }),
      );
    }
    expect(() => validateDesktopApp({ bundleId: 'com.apple.Preview', openFiles: ['ok\u0000.png'] }, {}, 'macos')).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.openFiles item 0 holds a NUL character') }),
    );
  });
});
