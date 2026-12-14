/**
 * Page-side `localStorage` and `IndexedDB` capture and restore functions for
 * saved sessions (`state.ts`). Self-contained so `state.ts` serializes them
 * via `toString()` and resilient to pages that replace `window.JSON`.
 */

/** One IndexedDB index definition. */
export interface StoredIdbIndex {
  readonly name: string;
  readonly keyPath: string | readonly string[];
  readonly unique: boolean;
  readonly multiEntry: boolean;
}

/** One IndexedDB object store and its records. */
export interface StoredIdbStore {
  readonly name: string;
  readonly keyPath: string | readonly string[] | null;
  readonly autoIncrement: boolean;
  readonly indexes: readonly StoredIdbIndex[];
  readonly records: readonly { readonly key?: unknown; readonly value: unknown }[];
}

/** One IndexedDB database snapshot. */
export interface StoredIdbDatabase {
  readonly name: string;
  readonly version: number;
  readonly stores: readonly StoredIdbStore[];
}

/** One origin's storage read from the page. */
export interface OriginStorageSnapshot {
  readonly origin: string;
  readonly localStorage: readonly (readonly [string, string])[];
  readonly indexedDB: readonly StoredIdbDatabase[];
}

/**
 * Reads `localStorage` and every IndexedDB database (including one named `""`)
 * of the current document's origin. Self-contained; returns a JSON-safe
 * structured object directly over BiDi (never relies on `window.JSON`).
 */
export async function readOriginStorage(): Promise<OriginStorageSnapshot> {
  if (!/^https?:\/\//.test(location.origin)) {
    return { origin: location.origin, localStorage: [], indexedDB: [] };
  }

  const encodeValue = (value: unknown): unknown => {
    if (value === undefined) return { __e2e_idb: 'undef' };
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return { __e2e_idb: 'nan' };
      if (value === Infinity) return { __e2e_idb: 'inf' };
      if (value === -Infinity) return { __e2e_idb: '-inf' };
      if (Object.is(value, -0)) return { __e2e_idb: '-0' };
      return value;
    }
    if (value instanceof Date) return { __e2e_idb: 'date', v: value.getTime() };
    if (value instanceof Uint8Array) return { __e2e_idb: 'u8', v: Array.from(value) };
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        items.push(i in value ? encodeValue(value[i]) : { __e2e_idb: 'hole' });
      }
      return { __e2e_idb: 'arr', v: items };
    }
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value as Record<string, unknown>)) {
        out[key] = encodeValue((value as Record<string, unknown>)[key]);
      }
      return out;
    }
    return null;
  };

  const ls: [string, string][] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key !== null) ls.push([key, localStorage.getItem(key) ?? '']);
  }

  const databases: StoredIdbDatabase[] = [];
  if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
    const infos = await indexedDB.databases().catch(() => []);
    for (const info of infos) {
      if (typeof info.name !== 'string') continue;
      const db = await new Promise<IDBDatabase | undefined>((resolve) => {
        const req = indexedDB.open(info.name!);
        req.addEventListener('success', () => resolve(req.result), { once: true });
        req.addEventListener('error', () => resolve(undefined), { once: true });
        req.addEventListener('blocked', () => resolve(undefined), { once: true });
      });
      if (db === undefined) continue;
      try {
        const storeNames = Array.from(db.objectStoreNames);
        const stores: StoredIdbStore[] = [];
        if (storeNames.length > 0) {
          const tx = db.transaction(storeNames, 'readonly');
          for (const storeName of storeNames) {
            const store = tx.objectStore(storeName);
            const indexes: StoredIdbIndex[] = Array.from(store.indexNames).map((idxName) => {
              const idx = store.index(idxName);
              return {
                name: idx.name,
                keyPath: Array.isArray(idx.keyPath) ? [...idx.keyPath] : idx.keyPath,
                unique: idx.unique,
                multiEntry: idx.multiEntry,
              };
            });
            const records = await new Promise<{ readonly key?: unknown; readonly value: unknown }[]>((resolve, reject) => {
              const collected: { readonly key?: unknown; readonly value: unknown }[] = [];
              const cursorReq = store.openCursor();
              cursorReq.addEventListener('success', () => {
                const cursor = cursorReq.result;
                if (cursor === null) {
                  resolve(collected);
                  return;
                }
                collected.push({
                  ...(store.keyPath === null ? { key: encodeValue(cursor.primaryKey) } : {}),
                  value: encodeValue(cursor.value),
                });
                cursor.continue();
              });
              cursorReq.addEventListener('error', () => reject(cursorReq.error), { once: true });
            });
            stores.push({
              name: store.name,
              keyPath: Array.isArray(store.keyPath) ? [...store.keyPath] : store.keyPath,
              autoIncrement: store.autoIncrement,
              indexes,
              records,
            });
          }
        }
        databases.push({ name: db.name, version: db.version, stores });
      } finally {
        db.close();
      }
    }
  }

  return { origin: location.origin, localStorage: ls, indexedDB: databases };
}

/**
 * Replaces `localStorage` and IndexedDB for `origin` in the current document.
 * Returns `true` synchronously when `databases` is empty, or a `Promise<boolean>` when restoring IndexedDB.
 */
export function writeOriginStorage(
  origin: string,
  localStorageEntries: readonly (readonly [string, string])[],
  databases: readonly StoredIdbDatabase[],
): boolean | Promise<boolean> {
  if (location.origin !== origin) return false;
  localStorage.clear();
  for (const [key, value] of localStorageEntries) localStorage.setItem(key, value);
  if (databases.length === 0 || typeof indexedDB === 'undefined') return true;

  const decodeValue = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value;
    const rec = value as Record<string, unknown>;
    const tag = rec['__e2e_idb'];
    if (typeof tag === 'string') {
      if (tag === 'undef') return undefined;
      if (tag === 'hole') return undefined;
      if (tag === 'nan') return Number.NaN;
      if (tag === 'inf') return Infinity;
      if (tag === '-inf') return -Infinity;
      if (tag === '-0') return -0;
      if (tag === 'date') return new Date(Number(rec['v']));
      if (tag === 'u8') return new Uint8Array(rec['v'] as number[]);
      if (tag === 'arr') {
        const raw = rec['v'] as unknown[];
        const arr: unknown[] = Array.from({ length: raw.length });
        for (let i = 0; i < raw.length; i += 1) {
          const item = raw[i];
          if (item !== null && typeof item === 'object' && (item as Record<string, unknown>)['__e2e_idb'] === 'hole') {
            arr[i] = undefined;
          } else {
            arr[i] = decodeValue(item);
          }
        }
        return arr;
      }
    }
    if (Array.isArray(value)) return value.map(decodeValue);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec)) out[key] = decodeValue(rec[key]);
    return out;
  };

  return (async () => {
    for (const spec of databases) {
      // Delete any existing database with the same name (including `""`) before recreating.
      await new Promise<void>((resolve) => {
        const del = indexedDB.deleteDatabase(spec.name);
        del.addEventListener('success', () => resolve(), { once: true });
        del.addEventListener('error', () => resolve(), { once: true });
        del.addEventListener('blocked', () => resolve(), { once: true });
      });
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(spec.name, spec.version);
        req.addEventListener('upgradeneeded', () => {
          const upgraded = req.result;
          for (const storeSpec of spec.stores) {
            const store = upgraded.createObjectStore(storeSpec.name, {
              ...(storeSpec.keyPath === null ? {} : { keyPath: storeSpec.keyPath as string | string[] }),
              autoIncrement: storeSpec.autoIncrement,
            });
            for (const idxSpec of storeSpec.indexes) {
              store.createIndex(idxSpec.name, idxSpec.keyPath as string | string[], {
                unique: idxSpec.unique,
                multiEntry: idxSpec.multiEntry,
              });
            }
          }
        }, { once: true });
        req.addEventListener('success', () => resolve(req.result), { once: true });
        req.addEventListener('error', () => reject(req.error), { once: true });
      });
      try {
        const populated = spec.stores.filter((s) => s.records.length > 0);
        if (populated.length > 0) {
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(
              populated.map((s) => s.name),
              'readwrite',
            );
            for (const storeSpec of populated) {
              const store = tx.objectStore(storeSpec.name);
              for (const record of storeSpec.records) {
                const decodedVal = decodeValue(record.value);
                if ('key' in record && store.keyPath === null) {
                  store.put(decodedVal, decodeValue(record.key) as IDBValidKey);
                } else {
                  store.put(decodedVal);
                }
              }
            }
            tx.addEventListener('complete', () => resolve(), { once: true });
            tx.addEventListener('error', () => reject(tx.error), { once: true });
            tx.addEventListener('abort', () => reject(tx.error), { once: true });
          });
        }
      } finally {
        db.close();
      }
    }
    return true;
  })();
}
