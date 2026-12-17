/**
 * Compiles a TypeScript or JSX file to JavaScript this Node.js runs, with
 * oxc. The output carries an inline source map, so stack traces, a test's
 * location, and failure code frames point at the source. Syntax the running
 * Node.js lacks (`using`, for one) is lowered for it, with helpers from e2e's
 * own copy of `@oxc-project/runtime`, which the project need not install.
 * The caller passes the compiler options that change what runs: JSX, legacy
 * decorators, class field semantics, and import elision.
 */

import type { default as remapping, EncodedSourceMap } from '@jridgewell/remapping';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type * as OxcParser from 'oxc-parser';
import type { JsxOptions, OxcError, TransformOptions } from 'oxc-transform';
import type * as OxcTransform from 'oxc-transform';
import { InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { obj } from '@e2e-dev/core/lib/internal/objects';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { HOOKED_REQUIRE_KEY, type CompiledExtension } from './compiled-files.ts';
import type { CompilerOptions } from './tsconfig.ts';

const ownRequire = createRequire(import.meta.url);

let transform: typeof OxcTransform | undefined;
let parser: typeof OxcParser | undefined;

/**
 * Load each native binding on first use. Most ES modules need only the
 * transformer. CommonJS and the syntax checks below also need the parser.
 * npm can leave out a binding with `--omit=optional` or a lockfile written
 * on another platform (npm/cli#4828).
 */
function loadOxc(name: 'oxc-transform' | 'oxc-parser'): unknown {
  try {
    return ownRequire(name);
  } catch (cause) {
    const reason = (cause instanceof Error ? cause.message : String(cause)).split('\n')[0];
    // napi-rs's loader says so when no platform package is installed.
    const missingBinding = /Cannot find native binding/.test(String((cause as Error | undefined)?.message));
    const platform = `${process.platform}-${process.arch}`;
    const fix = missingBinding
      ? `its native binding for ${platform} (@${name}/binding-${platform}*) is not installed. npm skips it with --omit=optional, or when package-lock.json was written on another platform (npm/cli#4828): install again without --omit=optional, or delete package-lock.json and node_modules and run npm install`
      : `it could not be loaded (${reason})`;
    throw new InfrastructureError('TYPESCRIPT_COMPILER_UNAVAILABLE', `e2e compiles TypeScript with oxc, and ${fix}`, { cause });
  }
}

/** The parser shared by the loader and `e2e init`'s config inspection. */
export function oxcParser(): typeof OxcParser {
  return parser ??= loadOxc('oxc-parser') as typeof OxcParser;
}

/** The transformer shared by the loader and MCP draft fixture detection. */
export function oxcTransform(): typeof OxcTransform {
  return transform ??= loadOxc('oxc-transform') as typeof OxcTransform;
}

/** The first ECMAScript edition that defines class fields rather than assigning them. */
const DEFINED_FIELDS_SINCE = 2022;

/** JSX as the tsconfig asks for it; classic `React.createElement` when it names no automatic runtime. */
function jsxOptions(options: CompilerOptions): JsxOptions {
  if (options.jsx === 'react-jsx' || options.jsx === 'react-jsxdev') {
    return { runtime: 'automatic', importSource: options.jsxImportSource ?? 'react', development: options.jsx === 'react-jsxdev' };
  }
  return {
    runtime: 'classic',
    pragma: options.jsxFactory ?? 'React.createElement',
    pragmaFrag: options.jsxFragmentFactory ?? 'React.Fragment',
  };
}

/**
 * The ECMAScript year a tsconfig `target` names, or undefined for `ESNext`
 * and an unset target. `ES6` is 2015; `ES3` and `ES5` count as 2009, the
 * year of ES5.
 */
function targetYear(target: string | undefined): number | undefined {
  const edition = /^es(\d+)$/i.exec(target ?? '')?.[1];
  if (edition === undefined) return undefined;
  const number = Number(edition);
  if (number === 6) return 2015;
  return number < 2015 ? 2009 : number;
}

/**
 * `useDefineForClassFields` as TypeScript reads it: explicit, or false for a
 * target below ES2022. An unset target keeps define semantics, as esbuild did.
 */
function definesClassFields(options: CompilerOptions): boolean {
  if (options.useDefineForClassFields !== undefined) return options.useDefineForClassFields;
  const year = targetYear(options.target);
  return year === undefined || year >= DEFINED_FIELDS_SINCE;
}

/** The oxc options a tsconfig's compiler options call for. */
function transformOptions(options: CompilerOptions): TransformOptions {
  const assignsFields = !definesClassFields(options);
  return {
    jsx: jsxOptions(options),
    typescript: {
      onlyRemoveTypeImports: options.verbatimModuleSyntax === true,
      removeClassFieldsWithoutInitializer: assignsFields,
    },
    assumptions: { setPublicClassFields: assignsFields },
    ...(options.experimentalDecorators === true
      ? {
          decorator: {
            legacy: true,
            emitDecoratorMetadata: options.emitDecoratorMetadata === true,
            strictNullChecks: options.strictNullChecks ?? options.strict ?? true,
          },
        }
      : {}),
  };
}

/** `file:line:column: message` for one oxc-transform error; it counts UTF-8 bytes, an editor counts characters. */
function describeError(file: string, source: Buffer, error: OxcError): string {
  const start = error.labels[0]?.start;
  if (start === undefined) return `${file}: ${error.message}`;
  return `${file}:${position(source.subarray(0, start).toString('utf8'))}: ${error.message}`;
}

/** `line:column` just past `text`, both counted from 1. */
function position(text: string): string {
  const lines = text.split('\n');
  return `${lines.length}:${lines.at(-1)!.length + 1}`;
}

/**
 * A decorator can start with an identifier, an escape, a parenthesis or a
 * comment. Skip quoted package imports and email-like `word@word` literals.
 */
const CANDIDATE_DECORATOR =
  /(?:^|[\s(,;{}[\]=?:!&|+\-/*%^~<>]|\.\.\.|\b(?:export|default|extends|return|yield|await|static|async|readonly|public|private|protected|abstract|override|declare|new|case|throw|else|do|in|of|typeof|void|delete|instanceof))@\s*[\p{ID_Start}$_(/\\]/u;

let syntaxVisitor: InstanceType<typeof OxcParser.Visitor> | undefined;
let activeProblems: { start: number; message: string }[] = [];
let checkStandardDecorators = false;

/** Returns the shared visitor that finds auto-accessors and standard decorators. */
function unsupportedSyntaxVisitor(): InstanceType<typeof OxcParser.Visitor> {
  if (syntaxVisitor !== undefined) return syntaxVisitor;
  const { Visitor } = oxcParser();
  syntaxVisitor = new Visitor({
    AccessorProperty(node) {
      activeProblems.push({
        start: node.start,
        message: '`accessor` class fields (auto-accessors) are not supported: oxc, which compiles e2e\'s TypeScript, does not lower them yet; write a getter and setter over a private field',
      });
    },
    Decorator(node) {
      if (checkStandardDecorators) {
        activeProblems.push({
          start: node.start,
          message: 'decorators need `"experimentalDecorators": true` in tsconfig.json: e2e compiles TypeScript\'s legacy decorators, and Node.js does not run standard decorators yet',
        });
      }
    },
  });
  return syntaxVisitor;
}

/**
 * Syntax oxc passes through unchanged that Node.js cannot run, found so the
 * error names the line and the fix instead of a bare `SyntaxError` from
 * Node.js with no location. Each check only parses a file whose text could
 * hold the construct, and only deserializes the AST when a class could hold
 * an auto-accessor or a standard decorator.
 */
function rejectUnsupportedSyntax(file: string, source: string, kind: CompiledExtension, options: CompilerOptions): void {
  const legacyDecorators = options.experimentalDecorators === true;
  const commonJs = kind.format === 'commonjs';
  const hasClass = /\bclass\b/.test(source);
  const mayHoldCjsModule = commonJs && /\b(?:import|export)\b/.test(source);
  const mayHoldAccessor = hasClass && /\baccessor\b/.test(source);
  const mayHoldDecorator = !legacyDecorators && hasClass && CANDIDATE_DECORATOR.test(source);
  if (!mayHoldCjsModule && !mayHoldAccessor && !mayHoldDecorator) return;
  const parsed = oxcParser().parseSync(file, source, { lang: kind.lang, sourceType: kind.format });
  const problems: { start: number; message: string }[] = [];
  if (mayHoldCjsModule) {
    for (const declaration of parsed.module.staticImports) {
      if (declaration.entries.length === 0 || declaration.entries.some((entry) => !entry.isType)) {
        problems.push({ start: declaration.start, message: 'a .cts file is CommonJS, and e2e does not turn an import declaration into require(): write `import name = require(...)`, or `import type` for types' });
      }
    }
    for (const declaration of parsed.module.staticExports) {
      // `export interface`, `export type`, and `export declare` emit nothing, as tsc allows in .cts.
      if (declaration.entries.every((entry) => entry.isType)) continue;
      problems.push({ start: declaration.start, message: 'a .cts file is CommonJS, and e2e does not turn an export declaration into module.exports: write `export = ...`' });
    }
    // `export {} from './x'` has no export entries, so oxc-parser omits it from `staticExports`.
    if (parsed.module.hasModuleSyntax) {
      for (const statement of parsed.program.body) {
        if (
          statement.type === 'ExportNamedDeclaration' &&
          statement.exportKind !== 'type' &&
          statement.declaration === null &&
          statement.specifiers.length === 0 &&
          statement.source !== null
        ) {
          problems.push({ start: statement.start, message: 'a .cts file is CommonJS, and e2e does not turn an export declaration into module.exports: write `export = ...`' });
        }
      }
    }
  }
  if (mayHoldAccessor || mayHoldDecorator) {
    activeProblems = problems;
    checkStandardDecorators = !legacyDecorators;
    try {
      unsupportedSyntaxVisitor().visit(parsed.program);
    } finally {
      activeProblems = [];
      checkStandardDecorators = false;
    }
  }
  if (problems.length > 0) {
    throw new SyntaxError(problems.map(({ start, message }) => `${file}:${position(source.slice(0, start))}: ${message}`).join('\n'));
  }
}

/**
 * A `require` that runs resolve hooks, for compiled CommonJS. The `require`
 * Node.js hands a CommonJS module an ES module imported skips them: before
 * nodejs/node#62920 (24.18.0, 26.2.0; not in Node.js 22), and on every
 * version once a `module.register` loader is in the chain too (Yarn PnP,
 * tsx through NODE_OPTIONS). Without it, `require('./helper')` from such a
 * module misses `helper.ts`, a tsconfig alias, and the helpers compiled code
 * requires from e2e's install. The loader puts the function on `globalThis`
 * when it registers (`esm-hooks.ts`): the `require` such a module starts
 * with cannot load another ES module, e2e's included.
 */
const HOOKED_REQUIRE = `require = globalThis[Symbol.for(${JSON.stringify(HOOKED_REQUIRE_KEY)})](__filename);`;

/** Each helper's file in e2e's copy of `@oxc-project/runtime`, resolved once. */
const helperFiles = new Map<string, string>();

/** Resolves one `@oxc-project/runtime` helper specifier from e2e's own install. */
function resolveHelperFile(specifier: string): string {
  let file = helperFiles.get(specifier);
  if (file === undefined) {
    file = ownRequire.resolve(specifier);
    helperFiles.set(specifier, file);
  }
  return file;
}

/** A non-overlapping source span replacement. */
interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Applies disjoint `edits` to `code` from back to front so earlier offsets stay valid. */
function applyEdits(code: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return code;
  const sorted = edits.toSorted((a, b) => b.start - a.start || b.end - a.end);
  let out = code;
  for (const edit of sorted) {
    out = `${out.slice(0, edit.start)}${edit.text}${out.slice(edit.end)}`;
  }
  return out;
}

/** 0-based line index of UTF-16 offset `offset` in `code`. */
function lineIndexAt(code: string, offset: number): number {
  let line = 0;
  for (let index = code.indexOf('\n'); index !== -1 && index < offset; index = code.indexOf('\n', index + 1)) {
    line += 1;
  }
  return line;
}

/** Whether `statement` is a directive prologue string literal such as `'use strict';`. */
function isDirective(statement: OxcParser.Program['body'][number]): boolean {
  return statement.type === 'ExpressionStatement' && typeof statement.directive === 'string';
}

/**
 * Rewrites only the top-level helper imports oxc synthesized for ES modules to
 * point at e2e's own copy of `@oxc-project/runtime`, leaving string literals,
 * comments, and any `@oxc-project/runtime` imports the project wrote intact.
 * Oxc can emit prologue declarations (such as `var _jsxFileName` under
 * `react-jsxdev`) before its helper imports, and every synthesized helper line
 * has an empty source-map line while project-authored imports carry a mapping.
 */
function withOwnEsmHelpers(file: string, code: string, mappings: string, helpers: Readonly<Record<string, string>>): string {
  const needed = new Set(Object.values(helpers));
  if (needed.size === 0) return code;
  const { program } = oxcParser().parseSync(file, code, { lang: 'js', sourceType: 'module' });
  const mappedLines = mappings.split(';');
  const edits: TextEdit[] = [];
  for (const statement of program.body) {
    if (needed.size === 0) break;
    if (
      statement.type === 'ImportDeclaration' &&
      needed.has(statement.source.value) &&
      statement.specifiers.length === 1 &&
      statement.specifiers[0]?.type === 'ImportDefaultSpecifier' &&
      (mappedLines[lineIndexAt(code, statement.start)] ?? '') === ''
    ) {
      needed.delete(statement.source.value);
      edits.push({
        start: statement.source.start,
        end: statement.source.end,
        text: JSON.stringify(pathToFileURL(resolveHelperFile(statement.source.value)).href),
      });
    }
  }
  return applyEdits(code, edits);
}

/**
 * Compiled CommonJS as Node.js can run it, read from a single parse of oxc's
 * output:
 * - Rewrites only the synthesized `var _h = require("@oxc-project/runtime/...")`
 *   helper declarations oxc emitted (identified by their empty source-map line,
 *   even when other generated declarations such as `var _computedKey = Symbol()`
 *   precede them), leaving string literals, comments, and user requires intact.
 * - Oxc keeps a file whose only imports were type-only a module by printing
 *   `export {};`, even for CommonJS, where that statement is a syntax error
 *   and TypeScript emits nothing (still present in oxc 0.162.0,
 *   `crates/oxc_transformer/src/typescript/annotations.rs`, the
 *   `no_modules_remaining && some_modules_deleted` branch). The statement is
 *   blanked out, so nothing after it moves.
 * - `HOOKED_REQUIRE` follows the last directive on its line, so the prologue
 *   stays first and no mapped position moves; with no directive it takes a
 *   line of its own at the top (after a hashbang), and the source map gains an
 *   unmapped line there.
 */
function runnableCommonJs(
  file: string,
  code: string,
  mappings: string,
  helpers: Readonly<Record<string, string>>,
): { code: string; mappings: string } {
  const { program } = oxcParser().parseSync(file, code, { lang: 'js', sourceType: 'commonjs' });
  const needed = new Set(Object.values(helpers));
  const mappedLines = mappings.split(';');
  const edits: TextEdit[] = [];
  let lastDirectiveEnd: number | undefined;
  for (const statement of program.body) {
    if (isDirective(statement)) {
      lastDirectiveEnd = statement.end;
      continue;
    }
    if (needed.size > 0) {
      const declarator =
        statement.type === 'VariableDeclaration' && statement.kind === 'var' && statement.declarations.length === 1
          ? statement.declarations[0]
          : undefined;
      const init = declarator?.id.type === 'Identifier' ? declarator.init : undefined;
      const arg =
        init?.type === 'CallExpression' &&
        init.callee.type === 'Identifier' &&
        init.callee.name === 'require' &&
        init.arguments.length === 1
          ? init.arguments[0]
          : undefined;
      if (
        arg?.type === 'Literal' &&
        typeof arg.value === 'string' &&
        needed.has(arg.value) &&
        (mappedLines[lineIndexAt(code, statement.start)] ?? '') === ''
      ) {
        needed.delete(arg.value);
        edits.push({ start: arg.start, end: arg.end, text: JSON.stringify(resolveHelperFile(arg.value)) });
        continue;
      }
    }
    if (statement.type === 'ExportNamedDeclaration' && statement.declaration === null && statement.source === null && statement.specifiers.length === 0) {
      edits.push({ start: statement.start, end: statement.end, text: ' '.repeat(statement.end - statement.start) });
    }
  }
  if (lastDirectiveEnd !== undefined) {
    edits.push({ start: lastDirectiveEnd, end: lastDirectiveEnd, text: ` ${HOOKED_REQUIRE}` });
    return { code: applyEdits(code, edits), mappings };
  }
  const runnable = applyEdits(code, edits);
  const line = program.hashbang === null ? 0 : 1;
  const lines = runnable.split('\n');
  lines.splice(line, 0, HOOKED_REQUIRE);
  mappedLines.splice(line, 0, '');
  return { code: lines.join('\n'), mappings: mappedLines.join(';') };
}

/** An inline source map at the end of `source`, as another loader earlier in the chain leaves one. */
const INLINE_MAP = /\n\/\/# sourceMappingURL=data:application\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/=]+)\s*$/;

/** Whether `value` is an array whose every entry passes `is`. */
function isArrayOf<T>(value: unknown, is: (entry: unknown) => entry is T): value is T[] {
  return Array.isArray(value) && value.every(is);
}

/** Whether `entry` is a string. */
function isString(entry: unknown): entry is string {
  return typeof entry === 'string';
}

/** Whether `entry` is a string or null, as a source map's `sources` and `sourcesContent` hold. */
function isStringOrNull(entry: unknown): entry is string | null {
  return entry === null || typeof entry === 'string';
}

/** Whether `entry` is an integer, as a source map's `ignoreList` holds. */
function isInteger(entry: unknown): entry is number {
  return Number.isInteger(entry);
}

/**
 * The source map an earlier loader inlined as base64 JSON, rebuilt from the
 * fields composing it reads, or undefined when it is malformed. A malformed
 * map is left out rather than failing the import, so positions lead to the
 * code that loader handed over.
 */
function inlineSourceMap(base64: string): EncodedSourceMap | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const { mappings, sources } = parsed;
  const names = parsed['names'] ?? [];
  const sourceRoot = parsed['sourceRoot'] ?? undefined;
  const sourcesContent = parsed['sourcesContent'] ?? undefined;
  const ignoreList = parsed['ignoreList'] ?? parsed['x_google_ignoreList'] ?? undefined;
  if (
    typeof mappings !== 'string' ||
    !isArrayOf(sources, isStringOrNull) ||
    !isArrayOf(names, isString) ||
    (sourceRoot !== undefined && typeof sourceRoot !== 'string') ||
    (sourcesContent !== undefined && !isArrayOf(sourcesContent, isStringOrNull)) ||
    (ignoreList !== undefined && !isArrayOf(ignoreList, isInteger))
  ) {
    return undefined;
  }
  return { version: 3, mappings, sources, names, ...obj({ sourceRoot, sourcesContent, ignoreList }) };
}

/**
 * `source`, the content of `file` as the next loader handed it over,
 * compiled to JavaScript for its kind with `compilerOptions`, with an
 * inline source map. When an earlier loader already compiled the file and
 * left its own inline map, the two are composed, so positions still lead to
 * the file on disk.
 */
export function compileTypeScript(file: string, source: string, kind: CompiledExtension, compilerOptions: CompilerOptions): string {
  const result = oxcTransform().transformSync(file, source, {
    ...transformOptions(compilerOptions),
    lang: kind.lang,
    sourceType: kind.format,
    target: `node${process.versions.node}`,
    sourcemap: true,
  });
  const errors = result.errors.filter((error) => error.severity === 'Error');
  if (errors.length > 0) {
    const bytes = Buffer.from(source, 'utf8');
    throw new SyntaxError(errors.map((error) => describeError(file, bytes, error)).join('\n'));
  }
  rejectUnsupportedSyntax(file, source, kind, compilerOptions);
  let code = result.code;
  let mappings = result.map?.mappings ?? '';
  if (kind.format === 'commonjs') {
    ({ code, mappings } = runnableCommonJs(file, code, mappings, result.helpersUsed));
  } else {
    code = withOwnEsmHelpers(file, code, mappings, result.helpersUsed);
  }
  // Absolute, so a frame names the file without the loader's query, whatever characters its name holds.
  const own = { version: 3 as const, mappings, names: result.map?.names ?? [], sources: [pathToFileURL(file).href] };
  const encoded = INLINE_MAP.exec(source)?.[1];
  const incoming = encoded === undefined ? undefined : inlineSourceMap(encoded);
  const map = incoming === undefined
    ? own
    : (ownRequire('@jridgewell/remapping') as typeof remapping)([own, incoming], () => null);
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`;
}
