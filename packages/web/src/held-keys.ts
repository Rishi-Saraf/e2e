/**
 * The modifiers a test holds on a page through `screen.keyboard.down()`, as
 * the engine itself tracks them: a key press that names a held modifier
 * lifts it, as Playwright's press does. A touch reports them on every event it sends,
 * as a real device does, and an action that asks for one of them leaves it
 * down: the test pressed it, so the test releases it. The modifiers touch
 * actions press for themselves are down too while they hold them, so a
 * touch reports those as well.
 */

import type { Page } from 'playwright-core';
import type { KeyModifier } from '@e2e-dev/core/engine';
import { resolveModifier } from './press-character.ts';

/** Each key name Playwright reads as a modifier: a side-specific name stands for the modifier itself, as in Playwright's own record. */
const MODIFIER_KEYS: ReadonlyMap<string, KeyModifier> = new Map(
  (['Alt', 'Control', 'Meta', 'Shift'] as const).flatMap((modifier) => [
    [modifier, modifier],
    [`${modifier}Left`, modifier],
    [`${modifier}Right`, modifier],
  ]),
);

const held = new WeakMap<Page, Set<KeyModifier>>();

/** How many touch actions hold each modifier they pressed for themselves on a page: the key goes up once the last of them releases it. */
const pressed = new WeakMap<Page, Map<KeyModifier, number>>();

/** The modifier `key` names, `ControlOrMeta` resolved for this platform; undefined for a key that is not one. */
function modifierOf(key: string): KeyModifier | undefined {
  return key === 'ControlOrMeta' ? resolveModifier(key) : MODIFIER_KEYS.get(key);
}

/**
 * Notes that the test pressed `key` on `page`. Noted before the key goes out,
 * as Playwright notes it: a press that fails may still have reached the page.
 */
export function noteKeyDown(page: Page, key: string): void {
  const modifier = modifierOf(key);
  if (modifier === undefined) return;
  const keys = held.get(page) ?? new Set();
  keys.add(modifier);
  held.set(page, keys);
}

/** Notes that the test released `key` on `page`, before the key goes out. */
export function noteKeyUp(page: Page, key: string): void {
  const modifier = modifierOf(key);
  if (modifier !== undefined) held.get(page)?.delete(modifier);
}

/**
 * Notes that a press of the chord `keys` (`Shift+a`) went out on `page`:
 * Playwright lifts every key of a chord, so a modifier in it that the test
 * held is up afterwards. Noted once the press succeeded: one that fails, on
 * an unknown key or before its element is ready, lifts nothing it pressed.
 */
export function noteKeyPress(page: Page, keys: string): void {
  for (const key of chordKeys(keys)) noteKeyUp(page, key);
}

/**
 * Notes that a press of the chord `keys` is about to go out on `page`.
 * Playwright presses a chord's keys one by one and lifts none when a later
 * one fails, so `Shift+NotARealKey` leaves Shift down: the modifiers before
 * the chord's first other key are noted held, as the keyboard holds them
 * until the press succeeds and `noteKeyPress` lifts them.
 */
export function noteChordDown(page: Page, keys: string): void {
  for (const key of chordKeys(keys).slice(0, -1)) {
    if (modifierOf(key) === undefined) return;
    noteKeyDown(page, key);
  }
}

/** The keys of a chord, split as Playwright splits one: a `+` right after another separator is the plus key. */
function chordKeys(keys: string): string[] {
  const split: string[] = [];
  let building = '';
  for (const char of keys) {
    if (char === '+' && building !== '') {
      split.push(building);
      building = '';
    } else {
      building += char;
    }
  }
  split.push(building);
  return split;
}

/** Whether the test holds `modifier` on `page`. */
export function holdsModifier(page: Page, modifier: KeyModifier): boolean {
  return held.get(page)?.has(resolveModifier(modifier)) === true;
}

/**
 * Notes that a touch action holds `modifier` on `page` for itself, before the
 * key goes out. True when no other touch action holds it, so the key has to
 * go down.
 */
export function noteActionKeyDown(page: Page, modifier: KeyModifier): boolean {
  const keys = pressed.get(page) ?? new Map<KeyModifier, number>();
  const key = resolveModifier(modifier);
  const holders = keys.get(key) ?? 0;
  keys.set(key, holders + 1);
  pressed.set(page, keys);
  return holders === 0;
}

/**
 * Notes that a touch action no longer holds `modifier` on `page`, before the
 * key goes out. True when no other touch action still holds it, so the key
 * has to go up.
 */
export function noteActionKeyUp(page: Page, modifier: KeyModifier): boolean {
  const keys = pressed.get(page);
  const key = resolveModifier(modifier);
  const holders = (keys?.get(key) ?? 1) - 1;
  if (holders > 0) keys?.set(key, holders);
  else keys?.delete(key);
  return holders === 0;
}

/** The modifiers down on `page`: the test's, and those touch actions pressed for themselves. */
export function heldModifiers(page: Page): readonly KeyModifier[] {
  return [...new Set([...(held.get(page) ?? []), ...(pressed.get(page)?.keys() ?? [])])];
}
