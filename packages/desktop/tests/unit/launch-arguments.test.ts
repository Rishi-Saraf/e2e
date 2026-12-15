import { describe, expect, it } from 'vitest';
import { checkLaunchArguments } from '../../src/launch-arguments.ts';

describe('checkLaunchArguments', () => {
  it('checks launch arguments as an object of name to string, number, boolean, or list of strings, and leaves out an undefined value', () => {
    const check = (declared: unknown) => checkLaunchArguments('app.launchArguments', declared);
    const launchArguments = { AppleLanguages: ['fr'], AppleLocale: 'fr_FR', e2e: true, retries: 3, skipOnboarding: undefined };
    expect(check(launchArguments)).toEqual({
      AppleLanguages: ['fr'],
      AppleLocale: 'fr_FR',
      e2e: true,
      retries: 3,
    });
    expect(check({})).toEqual({});
    expect(check(Object.assign(Object.create(null), { e2e: true }))).toEqual({ e2e: true });

    const shape = 'app.launchArguments must be an array of strings or an object of argument name to string, number, boolean, or array of strings';
    expect(() => check('fr_FR')).toThrow(`${shape}, got a string`);
    expect(() => check(null)).toThrow(`${shape}, got null`);
    expect(() => check(new Map([['AppleLocale', 'fr_FR']]))).toThrow(`${shape}, got a Map`);
    expect(() => check({ '': 'x' })).toThrow('app.launchArguments has an empty argument name');
    expect(check({ 'NSSplitView Subview Frames Main': ['0, 0, 200, 600'] })).toEqual({
      'NSSplitView Subview Frames Main': ['0, 0, 200, 600'],
    });
    for (const name of [' AppleLocale', 'AppleLocale ']) {
      expect(() => check({ [name]: 'fr_FR' })).toThrow(
        `app.launchArguments argument name ${JSON.stringify(name)} must not start or end with a space`,
      );
    }
    for (const name of ['Apple\tLocale', 'Apple\u00a0Locale', 'Apple\u2028Locale']) {
      expect(() => check({ [name]: 'fr_FR' })).toThrow(
        `app.launchArguments argument name ${JSON.stringify(name)} must have no control characters and no whitespace other than a space`,
      );
    }
    expect(() => check({ '-AppleLocale': 'fr_FR' })).toThrow(
      'app.launchArguments argument name "-AppleLocale" starts with a dash; remove the dash, the engine adds it',
    );
    expect(() => check({ 'a\u0000b': 'x' })).toThrow('argument name "a\\u0000b" must have no control characters and no whitespace other than a space');
    expect(() => check({ env: 'a\u0000' })).toThrow('app.launchArguments.env holds a NUL character');
    expect(() => check({ tags: ['a', 'b\u0000'] })).toThrow('app.launchArguments.tags holds a NUL character');
    expect(() => check(['-a', 'b\u0000'])).toThrow('app.launchArguments item 1 holds a NUL character');
    expect(() => check(['-a', 1])).toThrow(`${shape}; item 1 is a number`);

    const value = (name: string) => `app.launchArguments.${name} must be a string, number, boolean, or array of strings, got`;
    expect(() => check({ locale: { language: 'fr' } })).toThrow(`${value('locale')} an object`);
    expect(() => check({ languages: ['fr', 1] })).toThrow(
      'app.launchArguments.languages must be a string, number, boolean, or array of strings; item 1 is a number',
    );
    const sparse = ['fr'];
    sparse[2] = 'de';
    expect(() => check({ languages: sparse })).toThrow(
      'app.launchArguments.languages must be a string, number, boolean, or array of strings; item 1 is undefined',
    );
    expect(() => check({ retries: Number.NaN })).toThrow(`${value('retries')} NaN`);
    expect(() => check({ retries: 2 ** 53 })).toThrow(`${value('retries')} a number beyond 2^53 - 1`);
    expect(() => check({ ratio: -1e300 })).toThrow(`${value('ratio')} a number beyond 2^53 - 1`);
    expect(check({ retries: 2 ** 53 - 1, ratio: -1.5 })).toEqual({ retries: 2 ** 53 - 1, ratio: -1.5 });
    expect(() => check({ retries: null })).toThrow(`${value('retries')} null`);
    expect(() => check({ when: new Date(0) })).toThrow(`${value('when')} a Date`);
  });
});
