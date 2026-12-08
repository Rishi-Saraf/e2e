/**
 * What an AI trace keeps of a model call's content. The AI SDK's
 * OpenTelemetry integration writes content as JSON text (messages in the
 * GenAI shapes, tool arguments and results); this reads that JSON back,
 * omits inline media, and redacts it value by value.
 */

import type { RedactedJson } from './ai-trace-otlp.ts';

/**
 * A tool result's output with encoded media omitted from its content parts.
 * The output keeps the SDK's shape: the convention leaves a tool response
 * free-form, and user JSON in it is not inspected.
 */
function toolOutput(output: unknown): unknown {
  const record = traceObject(output);
  if (record?.['type'] !== 'content' || !Array.isArray(record['value'])) return output;
  return { ...record, value: record['value'].map(toolOutputPart) };
}

/** Tools return media in the message part shapes as well as the tool output ones. */
function toolOutputPart(part: unknown): unknown {
  const record = traceObject(part);
  switch (record?.['type']) {
    case 'image':
      return { ...record, image: omitInlineData(record['image']) };
    case 'file':
    case 'reasoning-file': {
      const data = traceObject(record['data']);
      if (data?.['type'] === 'data') return { ...record, data: { ...data, data: omitInlineData(data['data']) } };
      if (data?.['type'] === 'url') return { ...record, data: { ...data, url: omitDataUrl(data['url']) } };
      return { ...record, data: omitInlineData(record['data']) };
    }
    case 'image-data':
    case 'file-data':
      return { ...record, data: omitInlineData(record['data']) };
    case 'image-url':
    case 'file-url':
      return { ...record, url: omitDataUrl(record['url']) };
    default:
      return part;
  }
}

/** The object fields needed to read an SDK content part. */
function traceObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Keeps remote URLs and references while omitting inline binary data without decoding it. */
function omitInlineData(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const prefix = /^data:[^,]*;base64,/i.exec(value);
  if (prefix === null && /^[a-z][a-z\d+.-]*:/i.test(value)) return value;
  const encoded = (prefix === null ? value : value.slice(prefix[0].length)).replaceAll(/\s/g, '');
  return binaryNote(Buffer.byteLength(encoded, 'base64'));
}

/** A base64 data URL contains inline bytes; other URL forms remain useful diagnostics. */
function omitDataUrl(value: unknown): unknown {
  return typeof value === 'string' && /^data:[^,]*;base64,/i.test(value) ? omitInlineData(value) : value;
}

/** The marker that stands for omitted media. */
function binaryNote(bytes: number): string {
  return `[binary ${bytes} bytes omitted]`;
}

/**
 * Whether a value is what `Buffer.prototype.toJSON` produces. The AI SDK keeps
 * JSON-normalized copies of tool results (the step's response messages and the
 * next request's prompt), where a Buffer is already this plain object.
 */
function serializedBufferBytes(value: unknown): number | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('data')) return undefined;
  // Read descriptors, not properties, so no accessor runs here. A hole or an accessor element has no value.
  const own = (holder: object, key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(holder, key)?.value;
  const data = own(value, 'data');
  if (own(value, 'type') !== 'Buffer' || !Array.isArray(data)) return undefined;
  for (let index = 0; index < data.length; index += 1) {
    const byte = own(data, index);
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) return undefined;
  }
  return data.length;
}

/**
 * JSON with binary views omitted and text redacted after toJSON has exposed
 * its serialized value. Binary is checked on that value: a typed array or
 * `ArrayBuffer` (including one another object's toJSON returns), and the
 * plain `{ type: 'Buffer', data: [...] }` that a Node `Buffer`'s toJSON
 * produces and the AI SDK keeps in its JSON copies. The property is not read
 * again, so an accessor runs once, as without a replacer.
 */
export function stringify(value: unknown, redact: (text: string) => string = text => text): string {
  return JSON.stringify(value, (_key: string, current: unknown) => {
    if (current instanceof ArrayBuffer || ArrayBuffer.isView(current)) return binaryNote(current.byteLength);
    const serialized = serializedBufferBytes(current);
    if (serialized !== undefined) return binaryNote(serialized);
    if (typeof current === 'string') return redact(current);
    // A numeric secret (a PIN, a one-time code) can come back as a JSON number.
    if (typeof current === 'number') {
      const text = String(current);
      const redacted = redact(text);
      return redacted === text ? current : redacted;
    }
    if (typeof current === 'bigint') return redact(current.toString());
    if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
      return Object.fromEntries(Object.entries(current).map(([key, entry]) => [redact(key), entry]));
    }
    return current;
  });
}

/** A content part of the GenAI message shapes, inline media omitted. */
function messagePart(part: unknown): unknown {
  const record = traceObject(part);
  if (record?.['type'] === 'blob') return { ...record, content: omitInlineData(record['content']) };
  if (record?.['type'] === 'uri') return { ...record, uri: omitDataUrl(record['uri']) };
  if (record?.['type'] === 'tool_call_response') return { ...record, response: toolOutput(record['response']) };
  return part;
}

function messages(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((message: unknown) => {
    const record = traceObject(message);
    return record === undefined || !Array.isArray(record['parts'])
      ? message
      : { ...record, parts: record['parts'].map(messagePart) };
  });
}

/** Decision state carries its files as prompt file parts; a text file's data is its text. */
function decisionState(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((part: unknown) => {
    const record = traceObject(part);
    const mediaType = record?.['mediaType'];
    if (record?.['type'] !== 'file' || (typeof mediaType === 'string' && mediaType.startsWith('text/'))) return part;
    return { ...record, data: omitInlineData(record['data']) };
  });
}

/** The attributes whose JSON has media at known places. Other JSON is user data and is not inspected. */
const WITHOUT_MEDIA: ReadonlyMap<string, (value: unknown) => unknown> = new Map([
  ['gen_ai.input.messages', messages],
  ['gen_ai.output.messages', messages],
  ['ai.decision.state', decisionState],
]);

/** The attributes the integration always writes as JSON, a bare number or `null` included. */
const ALWAYS_JSON: ReadonlySet<string> = new Set(['gen_ai.tool.call.arguments', 'gen_ai.tool.call.result']);

/**
 * A string attribute that holds JSON, with media omitted and every value
 * redacted; undefined for plain text. JSON is redacted value by value because
 * a secret with a quote or a line break in it is escaped in the text, where
 * the ledger would not match it.
 */
export function redactedContent(key: string, text: string, redact: (text: string) => string): RedactedJson | undefined {
  if (!ALWAYS_JSON.has(key) && !/^\s*[[{"]/.test(text)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return { json: stringify(WITHOUT_MEDIA.get(key)?.(value) ?? value, redact) };
}

/**
 * A tool's raw result as plain JSON data, binary omitted while it still has
 * its type: the integration serializes the result itself, and a typed array
 * comes out of `JSON.stringify` as an object of indexed bytes.
 */
export function jsonData(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(stringify(value)) as unknown;
  } catch {
    // A circular result has no JSON; the span is still worth writing.
    return '[not serializable]';
  }
}
