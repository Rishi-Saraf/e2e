/**
 * In-page Playwright-compatible selector engine for `@e2e-dev/bidi`.
 * Supports `>>` chaining, `css=`, `xpath=`, `text=`, `id=`, `nth=`, `visible=`,
 * Playwright text/visibility pseudo-classes (`:visible`, `:has-text()`,
 * `:text()`, `:text-is()`, `:text-matches()`), `:scope`, forgiving `:is()` /
 * `:where()`, open shadow root combinators, and scoped `within` evaluation.
 * Self-contained so `page-lib.ts` serializes it via `toString()`.
 */

export function createSelectorEngine() {
  const BUILTIN_ENGINES = new Set(['css', 'xpath', 'text', 'id', 'nth', 'visible', 'data-testid', 'data-test-id', 'data-test']);

  const normalizeText = (raw: string): string => raw.replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();

  const elementVisible = (el: Element): boolean => {
    if (el instanceof HTMLElement || el instanceof SVGElement) {
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      const rects = el.getClientRects();
      for (let i = 0; i < rects.length; i += 1) {
        const r = rects[i]!;
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    }
    return true;
  };

  /** Open shadow roots only (CSS selectors never pierce closed shadow roots). */
  const openShadow = (el: Element): ShadowRoot | null => el.shadowRoot ?? null;

  /** Collects every element under `root` (and open shadow roots inside it) in Playwright document order: host, host's light subtree, then host's open shadow subtree, then next sibling. */
  const collectSubtree = (root: Document | ShadowRoot | Element, includeSelf: boolean): Element[] => {
    const out: Element[] = [];
    const visit = (node: Node): void => {
      if (node instanceof Element) {
        out.push(node);
        for (let c = node.firstElementChild; c !== null; c = c.nextElementSibling) visit(c);
        const shadow = openShadow(node);
        if (shadow !== null) {
          for (let c = shadow.firstElementChild; c !== null; c = c.nextElementSibling) visit(c);
        }
      } else {
        const parent = node as Document | ShadowRoot;
        for (let c = parent.firstElementChild; c !== null; c = c.nextElementSibling) visit(c);
      }
    };
    if (root instanceof Element) {
      if (includeSelf) {
        visit(root);
      } else {
        for (let c = root.firstElementChild; c !== null; c = c.nextElementSibling) visit(c);
        const shadow = openShadow(root);
        if (shadow !== null) {
          for (let c = shadow.firstElementChild; c !== null; c = c.nextElementSibling) visit(c);
        }
      }
    } else {
      visit(root);
    }
    return out;
  };

  /** Direct children of `el`, including top-level children of its open shadow root. */
  const directChildren = (el: Element): Element[] => {
    const out: Element[] = [];
    for (let c = el.firstElementChild; c !== null; c = c.nextElementSibling) out.push(c);
    const shadow = openShadow(el);
    if (shadow !== null) {
      for (let c = shadow.firstElementChild; c !== null; c = c.nextElementSibling) out.push(c);
    }
    return out;
  };

  /** Parent element crossing open shadow boundaries. */
  const parentElementPiercing = (el: Element): Element | null => {
    if (el.parentElement !== null) return el.parentElement;
    const root = el.getRootNode();
    return root instanceof ShadowRoot && root.mode === 'open' ? root.host : null;
  };

  /** Strips CSS comments outside strings. */
  const stripCssComments = (input: string): string => {
    let out = '';
    let quote = '';
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]!;
      if (quote !== '') {
        out += ch;
        if (ch === '\\' && i + 1 < input.length) {
          i += 1;
          out += input[i]!;
        } else if (ch === quote) {
          quote = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === '/' && input[i + 1] === '*') {
        const end = input.indexOf('*/', i + 2);
        if (end < 0) throw new Error(`Unterminated CSS comment in selector ${JSON.stringify(input)}`);
        out += ' ';
        i = end + 1;
        continue;
      }
      out += ch;
    }
    return out;
  };

  /** Splits `input` on `delimiter` only outside quotes, parentheses, brackets, and regexes. */
  const splitTopLevel = (input: string, delimiter: string): string[] => {
    const parts: string[] = [];
    let current = '';
    let quote = '';
    let paren = 0;
    let bracket = 0;
    for (let i = 0; i < input.length; i += 1) {
      const ch = input[i]!;
      if (quote !== '') {
        current += ch;
        if (ch === '\\' && i + 1 < input.length) {
          i += 1;
          current += input[i]!;
        } else if (ch === quote) {
          quote = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '\\' && i + 1 < input.length) {
        current += ch + input[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '(') paren += 1;
      else if (ch === ')') paren = Math.max(0, paren - 1);
      else if (ch === '[') bracket += 1;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);

      if (paren === 0 && bracket === 0 && input.startsWith(delimiter, i)) {
        parts.push(current);
        current = '';
        i += delimiter.length - 1;
        continue;
      }
      current += ch;
    }
    parts.push(current);
    return parts;
  };

  /** Splits a `>>` chain respecting quotes and nested parens/brackets. */
  const splitChain = (selector: string): string[] => {
    const raw = splitTopLevel(selector, '>>').map((p) => p.trim());
    if (raw.some((p) => p.length === 0)) throw new Error(`Empty selector part in ${JSON.stringify(selector)}`);
    return raw;
  };

  /** Parses one part into `{ engine, body }`. */
  const parsePart = (part: string): { readonly engine: string; readonly body: string } => {
    if (/^\(*\/\//.test(part) || part.startsWith('..') || part.startsWith('/')) return { engine: 'xpath', body: part };
    if (part.startsWith('"') || part.startsWith("'")) return { engine: 'text', body: part };
    const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*=(.*)$/s.exec(part);
    if (match !== null) {
      const engine = match[1]!;
      const body = match[2]!.trim();
      if (!BUILTIN_ENGINES.has(engine)) throw new Error(`Unknown selector engine "${engine}" in ${JSON.stringify(part)}`);
      return { engine, body };
    }
    return { engine: 'css', body: part };
  };

  /** Parses a quoted JS/CSS string literal (required by `:has-text()`, `:text()`, `:text-is()`, `:text-matches()`). */
  const parseQuotedString = (raw: string, pseudo: string): string => {
    const trimmed = raw.trim();
    if (trimmed.length < 2 || (trimmed[0] !== '"' && trimmed[0] !== "'") || trimmed[trimmed.length - 1] !== trimmed[0]) {
      throw new Error(`Pseudo-class :${pseudo}() requires a quoted string argument, got ${JSON.stringify(raw)}`);
    }
    const quote = trimmed[0]!;
    let out = '';
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      const ch = trimmed[i]!;
      if (ch === '\\' && i + 1 < trimmed.length - 1) {
        i += 1;
        const esc = trimmed[i]!;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else out += esc;
      } else if (ch === quote) {
        throw new Error(`Unescaped quote in :${pseudo}(${raw})`);
      } else {
        out += ch;
      }
    }
    return out;
  };

  const parseTextMatcher = (body: string): (text: string) => boolean => {
    const trimmed = body.trim();
    if (trimmed.startsWith('/')) {
      const lastSlash = trimmed.lastIndexOf('/');
      if (lastSlash > 0) {
        const pattern = trimmed.slice(1, lastSlash);
        const flags = trimmed.slice(lastSlash + 1).replace(/[gy]/g, '');
        const re = new RegExp(pattern, flags);
        return (text) => re.test(text);
      }
    }
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      const exact = normalizeText(parseQuotedString(trimmed, 'text'));
      return (text) => normalizeText(text) === exact;
    }
    const needle = normalizeText(trimmed).toLowerCase();
    return (text) => normalizeText(text).toLowerCase().includes(needle);
  };

  /** Shadow-aware element text (light DOM + open shadow roots, skipping script/style/noscript). */
  const elementText = (el: Element): string => {
    if (el instanceof HTMLInputElement && (el.type === 'button' || el.type === 'submit' || el.type === 'reset')) {
      return el.value;
    }
    const collect = (node: Node): string => {
      if (node.nodeType === 3) return node.nodeValue ?? '';
      if (node instanceof Element) {
        if (node.localName === 'script' || node.localName === 'style' || node.localName === 'noscript') return '';
        if (node instanceof HTMLInputElement && (node.type === 'button' || node.type === 'submit' || node.type === 'reset')) {
          return node.value;
        }
        let out = '';
        if (node.shadowRoot !== null) {
          for (let cur = node.shadowRoot.firstChild; cur !== null; cur = cur.nextSibling) out += collect(cur);
        }
        for (let cur = node.firstChild; cur !== null; cur = cur.nextSibling) out += collect(cur);
        return out;
      }
      return '';
    };
    return collect(el);
  };

  /** True if any descendant (including inside open shadow roots) satisfies `pred`. */
  const hasDescendantMatching = (el: Element, pred: (desc: Element) => boolean): boolean => {
    const checkChildren = (parent: ParentNode): boolean => {
      for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
        if (child.localName === 'script' || child.localName === 'style' || child.localName === 'noscript') continue;
        if (pred(child)) return true;
        if (child.shadowRoot !== null && checkChildren(child.shadowRoot)) return true;
        if (checkChildren(child)) return true;
      }
      return false;
    };
    if (el.shadowRoot !== null && checkChildren(el.shadowRoot)) return true;
    return checkChildren(el);
  };

  /** Splits a single complex CSS selector into `{ combinator, compound }[]`. */
  const splitComplex = (complex: string): { readonly combinator: '' | ' ' | '>' | '+' | '~'; readonly compound: string }[] => {
    const tokens: { readonly combinator: '' | ' ' | '>' | '+' | '~'; readonly compound: string }[] = [];
    let pending: '' | ' ' | '>' | '+' | '~' = '';
    let current = '';
    let quote = '';
    let paren = 0;
    let bracket = 0;

    const flush = (): void => {
      const trimmed = current.trim();
      if (trimmed !== '') {
        tokens.push({ combinator: pending, compound: trimmed });
        current = '';
        pending = '';
      }
    };

    const s = complex.trim();
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i]!;
      if (quote !== '') {
        current += ch;
        if (ch === '\\' && i + 1 < s.length) {
          i += 1;
          current += s[i]!;
        } else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '\\' && i + 1 < s.length) {
        // Preserve CSS hex escape + single trailing whitespace (e.g. `#\31 23`).
        let j = i + 1;
        while (j < s.length && j - (i + 1) < 6 && /[0-9a-fA-F]/.test(s[j]!)) j += 1;
        if (j > i + 1 && j < s.length && (s[j] === ' ' || s[j] === '\t')) j += 1;
        else if (j === i + 1) j += 1;
        current += s.slice(i, j);
        i = j - 1;
        continue;
      }
      if (ch === '(') {
        paren += 1;
        current += ch;
        continue;
      }
      if (ch === ')') {
        paren = Math.max(0, paren - 1);
        current += ch;
        continue;
      }
      if (ch === '[') {
        bracket += 1;
        current += ch;
        continue;
      }
      if (ch === ']') {
        bracket = Math.max(0, bracket - 1);
        current += ch;
        continue;
      }
      if (paren === 0 && bracket === 0) {
        if (ch === '>' || ch === '+' || ch === '~') {
          flush();
          pending = ch;
          continue;
        }
        // Only ASCII whitespace separates combinators; U+00A0 is part of an identifier!
        if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
          if (current !== '') {
            flush();
            pending = ' ';
          }
          continue;
        }
      }
      current += ch;
    }
    flush();
    return tokens;
  };

  interface ParsedPseudo {
    readonly name: string;
    readonly arg?: string;
  }

  /** Extracts Playwright / functional pseudo-classes (`:visible`, `:has-text`, `:text`, `:text-is`, `:text-matches`, `:has`, `:is`, `:not`, `:where`, `:scope`) from a compound selector, leaving native CSS in `base`. */
  const parseCompound = (compound: string): { readonly base: string; readonly pseudos: readonly ParsedPseudo[] } => {
    const SPECIAL = new Set(['visible', 'has-text', 'text', 'text-is', 'text-matches', 'has', 'is', 'not', 'where', 'scope']);
    let base = '';
    const pseudos: ParsedPseudo[] = [];
    let quote = '';
    let bracket = 0;

    for (let i = 0; i < compound.length; i += 1) {
      const ch = compound[i]!;
      if (quote !== '') {
        base += ch;
        if (ch === '\\' && i + 1 < compound.length) {
          i += 1;
          base += compound[i]!;
        } else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        base += ch;
        continue;
      }
      if (ch === '\\' && i + 1 < compound.length) {
        base += ch + compound[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === '[') bracket += 1;
      else if (ch === ']') bracket = Math.max(0, bracket - 1);

      if (bracket === 0 && ch === ':' && compound[i + 1] !== ':') {
        const nameMatch = /^:([a-zA-Z-]+)/.exec(compound.slice(i));
        if (nameMatch !== null && SPECIAL.has(nameMatch[1]!)) {
          const name = nameMatch[1]!;
          let end = i + nameMatch[0].length;
          if (compound[end] === '(') {
            let depth = 0;
            let q = '';
            let j = end;
            for (; j < compound.length; j += 1) {
              const c = compound[j]!;
              if (q !== '') {
                if (c === '\\' && j + 1 < compound.length) j += 1;
                else if (c === q) q = '';
              } else if (c === '"' || c === "'") {
                q = c;
              } else if (c === '(') depth += 1;
              else if (c === ')') {
                depth -= 1;
                if (depth === 0) break;
              }
            }
            if (depth !== 0) throw new Error(`Unclosed '(' in :${name}()`);
            const arg = compound.slice(end + 1, j);
            pseudos.push({ name, arg });
            i = j;
            continue;
          }
          if (name === 'has-text' || name === 'text' || name === 'text-is' || name === 'text-matches' || name === 'has' || name === 'is' || name === 'not' || name === 'where') {
            throw new Error(`Pseudo-class :${name} requires parentheses`);
          }
          pseudos.push({ name });
          i = end - 1;
          continue;
        }
      }
      base += ch;
    }

    // Validate native base CSS eagerly when non-empty (so syntax errors throw immediately even on empty pages).
    const trimmedBase = base.trim();
    if (trimmedBase !== '') {
      document.createElement('div').matches(trimmedBase);
    }
    // Eagerly validate pseudo arguments.
    for (const p of pseudos) {
      if (p.name === 'has-text' || p.name === 'text' || p.name === 'text-is') {
        parseQuotedString(p.arg ?? '', p.name);
      } else if (p.name === 'text-matches') {
        const args = splitTopLevel(p.arg ?? '', ',');
        const pat = parseQuotedString(args[0] ?? '', 'text-matches');
        const flags = args[1] !== undefined ? parseQuotedString(args[1], 'text-matches').replace(/[gy]/g, '') : '';
        void new RegExp(pat, flags);
      } else if (p.name === 'not') {
        for (const branch of splitTopLevel(p.arg ?? '', ',')) {
          for (const tok of splitComplex(branch)) parseCompound(tok.compound);
        }
      } else if (p.name === 'has') {
        for (const branch of splitTopLevel(p.arg ?? '', ',')) {
          for (const tok of splitComplex(branch)) parseCompound(tok.compound);
        }
      }
    }
    return { base: trimmedBase, pseudos };
  };

  /** Tests whether `el` matches a parsed compound selector relative to `scopeEl`. */
  const matchesCompound = (el: Element, compoundStr: string, scopeEl: Element | null, forgiving = false): boolean => {
    let parsed: { readonly base: string; readonly pseudos: readonly ParsedPseudo[] };
    try {
      parsed = parseCompound(compoundStr);
    } catch (err) {
      if (forgiving) return false;
      throw err;
    }
    if (parsed.base !== '' && !el.matches(parsed.base)) return false;
    for (const p of parsed.pseudos) {
      if (p.name === 'visible') {
        if (!elementVisible(el)) return false;
      } else if (p.name === 'scope') {
        if (scopeEl !== null ? el !== scopeEl : el !== document.documentElement) return false;
      } else if (p.name === 'has-text') {
        const needle = normalizeText(parseQuotedString(p.arg ?? '', 'has-text')).toLowerCase();
        if (!normalizeText(elementText(el)).toLowerCase().includes(needle)) return false;
      } else if (p.name === 'text') {
        const needle = normalizeText(parseQuotedString(p.arg ?? '', 'text')).toLowerCase();
        const pred = (node: Element): boolean => normalizeText(elementText(node)).toLowerCase().includes(needle);
        if (!pred(el) || hasDescendantMatching(el, pred)) return false;
      } else if (p.name === 'text-is') {
        const exact = normalizeText(parseQuotedString(p.arg ?? '', 'text-is'));
        const pred = (node: Element): boolean => normalizeText(elementText(node)) === exact;
        if (!pred(el) || hasDescendantMatching(el, pred)) return false;
      } else if (p.name === 'text-matches') {
        const args = splitTopLevel(p.arg ?? '', ',');
        const pat = parseQuotedString(args[0] ?? '', 'text-matches');
        const flags = args[1] !== undefined ? parseQuotedString(args[1], 'text-matches').replace(/[gy]/g, '') : '';
        const re = new RegExp(pat, flags);
        const pred = (node: Element): boolean => re.test(normalizeText(elementText(node)));
        if (!pred(el) || hasDescendantMatching(el, pred)) return false;
      } else if (p.name === 'is' || p.name === 'where') {
        // Forgiving selector list: invalid branches are dropped.
        const branches = splitTopLevel(p.arg ?? '', ',');
        let any = false;
        for (const branch of branches) {
          if (matchesComplex(el, branch, scopeEl, true)) {
            any = true;
            break;
          }
        }
        if (!any) return false;
      } else if (p.name === 'not') {
        const branches = splitTopLevel(p.arg ?? '', ',');
        for (const branch of branches) {
          if (matchesComplex(el, branch, scopeEl, forgiving)) return false;
        }
      } else if (p.name === 'has') {
        const branches = splitTopLevel(p.arg ?? '', ',');
        let any = false;
        for (const branch of branches) {
          if (queryCssList(branch, [el]).length > 0) {
            any = true;
            break;
          }
        }
        if (!any) return false;
      }
    }
    return true;
  };

  /** Tests whether `el` matches a complex selector (right-to-left across open shadow boundaries). */
  const matchesComplex = (el: Element, complexStr: string, scopeEl: Element | null, forgiving = false): boolean => {
    const tokens = splitComplex(complexStr);
    if (tokens.length === 0) return false;

    const matchAt = (node: Element, idx: number): boolean => {
      const tok = tokens[idx]!;
      if (!matchesCompound(node, tok.compound, scopeEl, forgiving)) return false;
      if (idx === 0) {
        if (tok.combinator === '' || tok.combinator === ' ') {
          if (scopeEl === null) return true;
          // Ensure `node` stays inside `scopeEl` (or is `scopeEl` itself when `:scope` matched).
          let cur: Element | null = node;
          while (cur !== null) {
            if (cur === scopeEl) return true;
            cur = parentElementPiercing(cur);
          }
          return false;
        }
        if (tok.combinator === '>') return scopeEl !== null && parentElementPiercing(node) === scopeEl;
        if (tok.combinator === '+') return scopeEl !== null && node.previousElementSibling === scopeEl;
        if (tok.combinator === '~') {
          let prev = node.previousElementSibling;
          while (prev !== null) {
            if (prev === scopeEl) return true;
            prev = prev.previousElementSibling;
          }
          return false;
        }
        return true;
      }
      const comb = tok.combinator;
      if (comb === '>') {
        const parent = parentElementPiercing(node);
        return parent !== null && matchAt(parent, idx - 1);
      }
      if (comb === ' ') {
        let parent = parentElementPiercing(node);
        while (parent !== null) {
          if (matchAt(parent, idx - 1)) return true;
          if (parent === scopeEl) break;
          parent = parentElementPiercing(parent);
        }
        return false;
      }
      if (comb === '+') {
        const prev = node.previousElementSibling;
        return prev !== null && matchAt(prev, idx - 1);
      }
      if (comb === '~') {
        let prev = node.previousElementSibling;
        while (prev !== null) {
          if (matchAt(prev, idx - 1)) return true;
          prev = prev.previousElementSibling;
        }
        return false;
      }
      return false;
    };

    return matchAt(el, tokens.length - 1);
  };

  /** Runs a CSS selector list (comma-separated) from `roots` (document or scope elements). */
  const queryCssList = (rawSelector: string, roots: readonly (Document | Element)[]): Element[] => {
    const cleaned = stripCssComments(rawSelector).trim();
    if (cleaned === '') throw new Error('Empty CSS selector');
    const branches = splitTopLevel(cleaned, ',').map((b) => b.trim());
    if (branches.some((b) => b === '')) throw new Error(`Invalid CSS selector: ${JSON.stringify(rawSelector)}`);

    // Eagerly parse and validate every branch even if `roots` is empty.
    for (const branch of branches) {
      const toks = splitComplex(branch);
      if (toks.length === 0) throw new Error(`Invalid CSS selector: ${JSON.stringify(rawSelector)}`);
      for (const tok of toks) parseCompound(tok.compound);
    }

    // Fast path: plain native CSS with no open shadow roots, no Playwright pseudos, no leading combinators, and document root.
    const hasSpecial = /:(?:visible|has-text|text|text-is|text-matches|has|is|not|where|scope)\b/.test(cleaned);
    const hasLeadingComb = branches.some((b) => /^[>+~]/.test(b));
    if (!hasSpecial && !hasLeadingComb && roots.length === 1 && roots[0] === document) {
      const all = collectSubtree(document, false);
      const anyShadow = all.some((el) => el.shadowRoot !== null);
      if (!anyShadow) return [...document.querySelectorAll(cleaned)];
    }

    const matchedSet = new Set<Element>();
    for (const root of roots) {
      const scopeEl = root instanceof Element ? root : null;
      for (const branch of branches) {
        const tokens = splitComplex(branch);
        const firstComb = tokens[0]!.combinator;
        let candidates: Element[];
        if (scopeEl !== null && firstComb === '>') {
          candidates = tokens.length === 1 ? directChildren(scopeEl) : collectSubtree(scopeEl, false);
        } else if (scopeEl !== null && firstComb === '+') {
          candidates = scopeEl.nextElementSibling === null ? [] : tokens.length === 1 ? [scopeEl.nextElementSibling] : collectSubtree(document, false);
        } else if (scopeEl !== null && firstComb === '~') {
          candidates = [];
          for (let s = scopeEl.nextElementSibling; s !== null; s = s.nextElementSibling) {
            if (tokens.length === 1) candidates.push(s);
            else candidates.push(...collectSubtree(s, true));
          }
        } else {
          // Include `scopeEl` itself only when `:scope` appears in the selector.
          const includeSelf = scopeEl !== null && branch.includes(':scope');
          candidates = collectSubtree(root, includeSelf);
        }
        for (const el of candidates) {
          if (matchesComplex(el, branch, scopeEl, false)) matchedSet.add(el);
        }
      }
    }

    if (matchedSet.size <= 1) return [...matchedSet];
    // Preserve Playwright document order (light subtree then open shadow subtree).
    const fullOrder = collectSubtree(document, false);
    const ordered: Element[] = [];
    for (const el of fullOrder) {
      if (matchedSet.has(el)) ordered.push(el);
    }
    return ordered;
  };

  /** Evaluates one selector part against current `roots`. */
  const queryPart = (part: { readonly engine: string; readonly body: string }, roots: readonly (Document | Element)[]): Element[] => {
    switch (part.engine) {
      case 'css':
        return queryCssList(part.body, roots);
      case 'xpath': {
        const out: Element[] = [];
        const seen = new Set<Element>();
        for (const root of roots) {
          // Scope leading `/` or `(//...` relative to `root` when `root` is an Element, matching Playwright.
          const expr = root instanceof Element ? part.body.replace(/^(\(*)\//, '$1./') : part.body;
          const result = document.evaluate(expr, root, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < result.snapshotLength; i += 1) {
            const node = result.snapshotItem(i);
            if (node instanceof Element && !seen.has(node)) {
              seen.add(node);
              out.push(node);
            }
          }
        }
        return out;
      }
      case 'id':
      case 'data-testid':
      case 'data-test-id':
      case 'data-test': {
        const attr = part.engine;
        const val = part.body.replace(/^["']|["']$/g, '');
        const out: Element[] = [];
        const seen = new Set<Element>();
        for (const root of roots) {
          for (const el of collectSubtree(root, false)) {
            if (el.getAttribute(attr) === val && !seen.has(el)) {
              seen.add(el);
              out.push(el);
            }
          }
        }
        return out;
      }
      case 'text': {
        const match = parseTextMatcher(part.body);
        const out: Element[] = [];
        const seen = new Set<Element>();
        // O(n) single-pass post-order traversal: an element matches iff it matches and no descendant matches.
        const visitChildren = (parent: ParentNode): boolean => {
          let any = false;
          for (let child = parent.firstElementChild; child !== null; child = child.nextElementSibling) {
            if (visitElement(child)) any = true;
          }
          return any;
        };
        const visitElement = (el: Element): boolean => {
          if (el.localName === 'script' || el.localName === 'style' || el.localName === 'noscript') return false;
          const selfMatches = match(elementText(el));
          // Optimization: if a substring/exact matcher failed on `el`, check children only for regex/exact cases (exact/regex can match a child even when whole parent text doesn't!).
          let childMatched = false;
          if (el.shadowRoot !== null && visitChildren(el.shadowRoot)) childMatched = true;
          if (visitChildren(el)) childMatched = true;
          if (selfMatches && !childMatched) {
            if (!seen.has(el)) {
              seen.add(el);
              out.push(el);
            }
            return true;
          }
          return selfMatches || childMatched;
        };
        for (const root of roots) {
          if (root instanceof Element) visitElement(root);
          else visitChildren(root);
        }
        return out;
      }
      case 'nth': {
        const n = Number(part.body);
        if (!Number.isInteger(n)) throw new Error(`Invalid nth= index: ${JSON.stringify(part.body)}`);
        const els = roots.filter((r): r is Element => r instanceof Element);
        const idx = n < 0 ? els.length + n : n;
        const picked = els[idx];
        return picked === undefined ? [] : [picked];
      }
      case 'visible': {
        if (part.body !== 'true' && part.body !== 'false') throw new Error(`visible= takes true or false, got ${JSON.stringify(part.body)}`);
        const want = part.body === 'true';
        return roots.filter((r): r is Element => r instanceof Element && elementVisible(r) === want);
      }
      default:
        throw new Error(`Unknown selector engine "${part.engine}"`);
    }
  };

  /** Evaluates a full Playwright selector (including `>>` chains) from `document` or `scopeElements`. */
  return (selector: string, scopeElements?: readonly Element[]): Element[] => {
    const parts = splitChain(selector).map(parsePart);
    // Validate every part eagerly (including nested parts when an outer part matches nothing).
    for (const part of parts) {
      if (part.engine === 'css') {
        const cleaned = stripCssComments(part.body).trim();
        if (cleaned === '') throw new Error(`Empty CSS selector in ${JSON.stringify(selector)}`);
        for (const branch of splitTopLevel(cleaned, ',')) {
          if (branch.trim() === '') throw new Error(`Empty CSS selector branch in ${JSON.stringify(selector)}`);
          const toks = splitComplex(branch);
          if (toks.length === 0) throw new Error(`Invalid CSS selector ${JSON.stringify(branch)}`);
          for (const tok of toks) parseCompound(tok.compound);
        }
      } else if (part.engine === 'nth') {
        if (!Number.isInteger(Number(part.body))) throw new Error(`Invalid nth= index: ${JSON.stringify(part.body)}`);
      } else if (part.engine === 'visible') {
        if (part.body !== 'true' && part.body !== 'false') throw new Error(`visible= takes true or false, got ${JSON.stringify(part.body)}`);
      }
    }
    let current: (Document | Element)[] = scopeElements === undefined ? [document] : [...scopeElements];
    for (const part of parts) {
      if (current.length === 0) return [];
      current = queryPart(part, current);
    }
    return current.filter((node): node is Element => node instanceof Element);
  };
}
