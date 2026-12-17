/**
 * The engine's `storage` group: a handle's cookies and origin storage as
 * Playwright's storage state, in a versioned JSON envelope. A set replaces
 * the handle's context with one seeded from it.
 */

import type { BrowserContext } from 'playwright-core';
import { ConfigurationError, type EngineStorage } from '@e2e-dev/core/engine';
import type { StorageState } from './attempt-session.ts';
import { isExpiry } from './cookies.ts';
import type { PlaywrightSurface } from './surface.ts';

const STATE_FORMAT = 'playwright-storage-state';

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  partitionKey?: string;
  _crHasCrossSiteAncestor?: boolean;
}

interface KeyPath {
  keyPath?: string;
  keyPathArray?: string[];
}

interface Store extends KeyPath {
  name: string;
  autoIncrement: boolean;
  indexes: (KeyPath & { name: string; unique: boolean; multiEntry: boolean })[];
  records: { key?: unknown; keyEncoded?: unknown; value?: unknown; valueEncoded?: unknown }[];
}

interface Database {
  name: string;
  version: number;
  stores: Store[];
}

export interface StoredOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
  indexedDB?: Database[];
}

export interface StorageSnapshot {
  cookies: StoredCookie[];
  origins: StoredOrigin[];
}

/** Encodes a portable v1 session for context.storage. */
export function serializeStorageState(state: StorageSnapshot): Blob {
  return new Blob([JSON.stringify({ format: STATE_FORMAT, version: 1, state })], { type: 'application/json' });
}

export function storageOf(surface: PlaywrightSurface): EngineStorage {
  return {
    get: (call) => surface.guard(call, 'storage read', async () => {
      const state = await surface.requireContext().storageState({ indexedDB: true });
      return { data: serializeStorageState(state) };
    }),
    set: (storage, call) => surface.mutate(call, 'storage write', async (current) => {
      const state = parseStorageState(await storage.data.text());
      await surface.replaceStorage(state, current);
    }),
  };
}

/** Typed-array kinds Playwright's `setStorageState` decoder supports, mapped to bytes per element. */
const PLAYWRIGHT_TYPED_ARRAY_BPE = new Map<string, number>([
  ['i8', 1], ['ui8', 1], ['ui8c', 1],
  ['i16', 2], ['ui16', 2],
  ['i32', 4], ['ui32', 4], ['f32', 4],
  ['f64', 8], ['bi64', 8], ['bui64', 8],
]);

/** Translates Chromium's extended IndexedDB tags (sliced/shared views, sparse holes) into Playwright v1 wire records. */
function normalizeEncodedForPlaywright(root: unknown): unknown {
  const buffers = new Map<number, Buffer>();
  const views = new Map<number, { readonly k: string; readonly b: string }>();
  const rewrite = (node: unknown): unknown => {
    if (!isRecord(node)) return node;
    if (typeof node.ref === 'number') {
      const ab = buffers.get(node.ref);
      if (ab !== undefined) return { ab: { b: ab.toString('base64') } };
      const view = views.get(node.ref);
      if (view !== undefined) return { ta: view };
      return node;
    }
    if (node.v === 'hole') return { v: 'undefined' };
    if (isRecord(node.ab) && typeof node.ab.b === 'string') {
      const raw = Buffer.from(node.ab.b, 'base64');
      if (typeof node.id === 'number') buffers.set(node.id, raw);
      return { ab: { b: node.ab.b } };
    }
    if (isRecord(node.ta) && typeof node.ta.k === 'string') {
      const bpe = PLAYWRIGHT_TYPED_ARRAY_BPE.get(node.ta.k);
      if (bpe === undefined) {
        throw new ConfigurationError('SESSION_INVALID', `Playwright storage restore does not support typed array kind "${node.ta.k}"`);
      }
      if (node.ta.buf !== undefined) {
        const resolved = rewrite(node.ta.buf);
        if (!isRecord(resolved) || !isRecord(resolved.ab) || typeof resolved.ab.b !== 'string') {
          throw new ConfigurationError('SESSION_INVALID', 'malformed IndexedDB typed array buffer reference');
        }
        const full = Buffer.from(resolved.ab.b, 'base64');
        const offset = node.ta.o === undefined ? 0 : node.ta.o;
        const length = node.ta.l === undefined ? full.byteLength - (typeof offset === 'number' ? offset : 0) : node.ta.l;
        if (
          typeof offset !== 'number' || typeof length !== 'number'
          || !Number.isInteger(offset) || !Number.isInteger(length)
          || offset < 0 || length < 0 || offset + length > full.byteLength
          || offset % bpe !== 0 || length % bpe !== 0
        ) {
          throw new ConfigurationError('SESSION_INVALID', 'malformed IndexedDB typed array bounds');
        }
        const b = full.subarray(offset, offset + length).toString('base64');
        const view = { k: node.ta.k, b };
        if (typeof node.id === 'number') views.set(node.id, view);
        return { ta: view };
      }
      if (typeof node.ta.b === 'string') {
        const raw = Buffer.from(node.ta.b, 'base64');
        if (raw.byteLength % bpe !== 0) {
          throw new ConfigurationError('SESSION_INVALID', 'malformed IndexedDB typed array alignment');
        }
        const view = { k: node.ta.k, b: node.ta.b };
        if (typeof node.id === 'number') views.set(node.id, view);
        return { ta: view };
      }
      throw new ConfigurationError('SESSION_INVALID', 'malformed IndexedDB typed array record');
    }
    if (Array.isArray(node.a)) return { ...node, a: node.a.map(rewrite) };
    if (Array.isArray(node.s)) return { ...node, s: node.s.map(rewrite) };
    if (Array.isArray(node.o)) {
      return {
        ...node,
        o: node.o.map((entry) => (isRecord(entry) ? { ...entry, v: rewrite(entry.v) } : entry)),
      };
    }
    if (Array.isArray(node.m)) {
      return {
        ...node,
        m: node.m.map((entry) => (isRecord(entry) ? { ...entry, k: rewrite(entry.k), v: rewrite(entry.v) } : entry)),
      };
    }
    return node;
  };
  return rewrite(root);
}

/** Downgrades Chromium-extended IndexedDB encodings inside `state` so Playwright's `setStorageState` accepts them. */
function toPlaywrightStorageState(state: StorageState): StorageState {
  const snapshot = state as StorageSnapshot;
  if (!snapshot.origins.some((origin) => origin.indexedDB?.some((db) => db.stores.some((store) => store.records.some((r) => r.keyEncoded !== undefined || r.valueEncoded !== undefined))))) {
    return state;
  }
  return {
    ...snapshot,
    origins: snapshot.origins.map((origin) =>
      origin.indexedDB === undefined
        ? origin
        : {
          ...origin,
          indexedDB: origin.indexedDB.map((db) => ({
            ...db,
            stores: db.stores.map((store) => ({
              ...store,
              records: store.records.map((record) => ({
                ...record,
                ...(record.keyEncoded === undefined ? {} : { keyEncoded: normalizeEncodedForPlaywright(record.keyEncoded) }),
                ...(record.valueEncoded === undefined ? {} : { valueEncoded: normalizeEncodedForPlaywright(record.valueEncoded) }),
              })),
            })),
          })),
        },
    ),
  } as StorageState;
}

/** Seed only the unpublished context so a provider refusing a new context remains an engine error. */
export async function restoreStorage(context: BrowserContext, state: StorageState): Promise<void> {
  const normalized = toPlaywrightStorageState(state);
  try {
    await context.setStorageState(normalized);
  } catch {
    // Playwright's message and cause can contain credentials from the blob.
    throw new ConfigurationError('SESSION_INVALID', 'the browser rejected the saved storage state');
  }
}

/** The storage state inside a `storage.get` envelope; anything else is `SESSION_INVALID`. */
export function parseStorageState(data: string, options?: { readonly allowOpfs?: boolean }): StorageState & StorageSnapshot {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    throw new ConfigurationError('SESSION_INVALID', 'the stored browser storage is not JSON');
  }
  const { format, version, state } = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as { format?: unknown; version?: unknown; state?: unknown };
  if (format !== STATE_FORMAT || version !== 1) {
    throw new ConfigurationError('SESSION_INVALID', 'unsupported browser storage format or version');
  }
  // A string here would be read by Playwright as a file path; stored storage must never point the browser at the filesystem.
  if (!isStorageState(state, options?.allowOpfs ?? true)) throw new ConfigurationError('SESSION_INVALID', 'the stored storage is not a storage-state object');
  return state;
}

/** Check the envelope contents before Playwright applies browser-specific validation. */
function isStorageState(data: unknown, allowOpfs: boolean): data is StorageState & StorageSnapshot {
  if (!isRecord(data)) return false;
  const { cookies, origins } = data;
  return Array.isArray(cookies) && cookies.every(isCookie) && Array.isArray(origins) && origins.every((entry) => isOrigin(entry, allowOpfs));
}

const SAME_SITE: ReadonlySet<unknown> = new Set(['Strict', 'Lax', 'None']);

function isCookie(cookie: unknown): boolean {
  if (!isRecord(cookie)) return false;
  const { name, value, domain, path, expires, httpOnly, secure, sameSite, partitionKey, _crHasCrossSiteAncestor } = cookie;
  return (
    typeof name === 'string' &&
    typeof value === 'string' &&
    typeof domain === 'string' &&
    typeof path === 'string' &&
    (expires === undefined || isExpiry(expires)) &&
    (httpOnly === undefined || typeof httpOnly === 'boolean') &&
    (secure === undefined || typeof secure === 'boolean') &&
    (sameSite === undefined || SAME_SITE.has(sameSite)) &&
    (partitionKey === undefined || typeof partitionKey === 'string') &&
    (_crHasCrossSiteAncestor === undefined || typeof _crHasCrossSiteAncestor === 'boolean')
  );
}

/** Checks one origin before applying saved data or accepting a browser read. */
export function isOrigin(entry: unknown, allowOpfs = true): entry is StoredOrigin {
  if (!isRecord(entry)) return false;
  const { origin, localStorage, indexedDB, opfs } = entry;
  return (
    typeof origin === 'string' &&
    (allowOpfs || opfs === undefined || (Array.isArray(opfs) && opfs.length === 0)) &&
    Array.isArray(localStorage) &&
    localStorage.every((item) => isRecord(item) && typeof item['name'] === 'string' && typeof item['value'] === 'string') &&
    (indexedDB === undefined || everyOf(indexedDB, isDatabase))
  );
}

/** An IndexedDB database as Playwright's protocol takes it, down to each store, record, and index. */
function isDatabase(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const { name, version, stores } = entry;
  return typeof name === 'string' && typeof version === 'number' && Number.isInteger(version) && version > 0 && everyOf(stores, isStore);
}

function isStore(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    typeof entry['name'] === 'string' &&
    typeof entry['autoIncrement'] === 'boolean' &&
    isKeyPath(entry) &&
    everyOf(entry['records'], isRecord) &&
    everyOf(entry['indexes'], (index) => isRecord(index) && typeof index['name'] === 'string' && typeof index['multiEntry'] === 'boolean' && typeof index['unique'] === 'boolean' && isKeyPath(index))
  );
}

function isKeyPath(entry: Readonly<Record<string, unknown>>): boolean {
  const { keyPath, keyPathArray } = entry;
  return (keyPath === undefined || typeof keyPath === 'string') && (keyPathArray === undefined || everyOf(keyPathArray, (part) => typeof part === 'string'));
}

function everyOf(value: unknown, check: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
