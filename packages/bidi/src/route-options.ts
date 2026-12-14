/**
 * Argument validation for a route handler's decisions (`fulfill`, `continue`,
 * `fallback`, `abort`, `fetch`), HTTP header checks, and MIME type lookup for
 * file responses and uploads.
 */

import { statSync } from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
import { rejectUnknownOptions, TestError, validateJsonValue, type JsonValue } from '@e2e-dev/core/engine';

/** RFC 9110 header name token grammar. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** Control characters forbidden in HTTP header field values (RFC 9110). */
// oxlint-disable-next-line no-control-regex -- RFC 9110 field-value control characters
const FIELD_VALUE_CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

/** Validates one HTTP header name and value; returns a human-readable problem or undefined. */
export function headerProblem(name: string, value: unknown): string | undefined {
  if (name === '' || !HEADER_NAME.test(name)) return `header name ${JSON.stringify(name)} is not a valid HTTP header name`;
  if (typeof value !== 'string') return `header ${JSON.stringify(name)} must have a string value`;
  if (FIELD_VALUE_CONTROL.test(value)) return `header ${JSON.stringify(name)} value must not contain a control character`;
  return undefined;
}

/** Lower-cases every header name into a prototype-free map so `constructor` and `toString` stay ordinary headers. */
export function lowercaseHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(headers)) out[name.toLowerCase()] = value;
  return out;
}

/** Common web file extensions mapped to media types (matching Playwright / `@e2e-dev/web`). */
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.eot': 'application/vnd.ms-fontobject',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.htm': 'text/html; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.m4a': 'audio/mp4',
  '.md': 'text/markdown; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.ogg': 'audio/ogg',
  '.ogv': 'video/ogg',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xhtml': 'application/xhtml+xml',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

/** Derives a `Content-Type` from a file path's extension, defaulting to `application/octet-stream`. */
export function mimeTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext]! : 'application/octet-stream';
}

/** Validated `route.fulfill` decision. */
export interface FulfillDecision {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly contentType?: string;
  readonly json?: JsonValue;
  readonly body?: string | Buffer;
  readonly path?: string;
}

/** Validated `route.continue` decision. */
export interface ContinueDecision {
  readonly url?: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly postData?: string;
}

const FULFILL_KEYS = ['status', 'headers', 'contentType', 'json', 'body', 'path'];
const CONTINUE_KEYS = ['url', 'method', 'headers', 'postData'];

/** Validates `route.fulfill(response)`. */
export function parseFulfill(response: unknown, resolvePath: (file: string) => string): FulfillDecision {
  const fields = requireOptions('route.fulfill', response, FULFILL_KEYS, false);
  const sources = ['json', 'body', 'path'].filter((key) => fields[key] !== undefined);
  if (sources.length > 1) {
    throw new TestError('INVALID_ARGUMENT', `route.fulfill takes one of json, body, or path; got ${sources.join(' and ')}`);
  }
  const { status, headers, contentType, json, body, path: filePath } = fields;
  if (status !== undefined && !(Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599)) {
    throw new TestError('INVALID_ARGUMENT', 'route.fulfill status must be an integer from 100 to 599');
  }
  if (json !== undefined) validateJsonValue(json, 'route.fulfill json');
  const file = filePath === undefined ? undefined : resolvePath(requireString('route.fulfill', 'path', filePath, true));
  if (file !== undefined) requireFile(file);
  const replied = requireHeaders('route.fulfill', headers, 'response') ?? (Object.create(null) as Record<string, string>);
  const type = contentType === undefined
    ? Object.entries(replied).find(([name]) => name.toLowerCase() === 'content-type')?.[1]
    : requireString('route.fulfill', 'contentType', contentType, true);
  return {
    status: (status as number | undefined) ?? 200,
    headers: replied,
    ...(type === undefined ? {} : { contentType: type }),
    ...(json === undefined ? {} : { json: json as JsonValue }),
    ...(body === undefined ? {} : { body: requireBody(body) }),
    ...(file === undefined ? {} : { path: file }),
  };
}

/** Validates `route.continue(overrides)`. */
export function parseContinue(overrides: unknown, requestUrl: string, resolveUrl: (url: string) => string): ContinueDecision {
  const fields = requireOptions('route.continue', overrides, CONTINUE_KEYS, true);
  const { url, method, headers, postData } = fields;
  let target: string | undefined;
  if (url !== undefined) {
    target = resolveUrl(requireString('route.continue', 'url', url, true));
    const from = new URL(requestUrl).protocol;
    const to = new URL(target).protocol;
    if (from !== to) {
      throw new TestError('INVALID_ARGUMENT', `route.continue url must keep the request's ${from} scheme; got ${to}`);
    }
  }
  const replaced = requireHeaders('route.continue', headers, 'request');
  return {
    ...(target === undefined ? {} : { url: target }),
    ...(method === undefined ? {} : { method: requireString('route.continue', 'method', method, true) }),
    ...(replaced === undefined ? {} : { headers: replaced }),
    ...(postData === undefined ? {} : { postData: requireString('route.continue', 'postData', postData, false) }),
  };
}

/** Rejects any argument passed to a decision that takes none (`abort`, `fallback`, `fetch`). */
export function requireNoArguments(api: string, args: readonly unknown[]): void {
  if (args.some((arg) => arg !== undefined)) {
    throw new TestError('INVALID_ARGUMENT', `${api}() takes no arguments`);
  }
}

function requireOptions(api: string, value: unknown, allowed: readonly string[], optional: boolean): Record<string, unknown> {
  if (value === undefined) {
    if (optional) return {};
    throw new TestError('INVALID_ARGUMENT', `${api} takes an options object`);
  }
  rejectUnknownOptions(api, value as object, allowed);
  return value as Record<string, unknown>;
}

function requireString(api: string, key: string, value: unknown, nonempty: boolean): string {
  if (typeof value !== 'string' || (nonempty && value.length === 0)) {
    throw new TestError('INVALID_ARGUMENT', `${api} ${key} must be a ${nonempty ? 'nonempty ' : ''}string`);
  }
  return value;
}

function requireHeaders(api: string, value: unknown, kind: 'request' | 'response'): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TestError('INVALID_ARGUMENT', `${api} headers must map names to string values`);
  }
  const out = Object.create(null) as Record<string, string>;
  for (const [name, entry] of Object.entries(value)) {
    if (entry === undefined && kind === 'request') continue;
    if (typeof entry !== 'string') throw new TestError('INVALID_ARGUMENT', `${api} ${headerProblem(name, entry)}`);
    const lines = kind === 'response' && name.toLowerCase() === 'set-cookie' ? entry.split('\n') : [entry];
    for (const line of lines) {
      const problem = headerProblem(name, line);
      if (problem !== undefined) throw new TestError('INVALID_ARGUMENT', `${api} ${problem}`);
    }
    out[name] = entry;
  }
  return out;
}

function requireBody(value: unknown): string | Buffer {
  if (typeof value === 'string') return value;
  if (types.isUint8Array(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TestError('INVALID_ARGUMENT', 'route.fulfill body must be a string, Buffer, or Uint8Array');
}

function requireFile(file: string): void {
  try {
    const stats = statSync(file);
    if (!stats.isFile()) throw new TestError('INVALID_ARGUMENT', `route.fulfill path is not a readable file: ${file}`);
  } catch (cause) {
    if (cause instanceof TestError) throw cause;
    throw new TestError('INVALID_ARGUMENT', `route.fulfill path is not a readable file: ${file}`, { cause });
  }
}
