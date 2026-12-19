import * as acorn from 'acorn';
import { buildUnifiedDiff } from '../core/diff.js';
import { decodeHtmlEntities } from '../core/http.js';
import { slugify, clip, byteLength } from '../core/text.js';
import { S, objectSchema } from './schema.js';
import { ToolError, type ToolDef } from './types.js';

/* ============================================================== calc ====== */

const CALC_FUNCTIONS: Record<string, { min: number; max: number; fn: (...a: number[]) => number }> = {
  sqrt: { min: 1, max: 1, fn: (a) => Math.sqrt(a!) },
  abs: { min: 1, max: 1, fn: (a) => Math.abs(a!) },
  round: { min: 1, max: 2, fn: (a, d) => { const p = 10 ** Math.trunc(d ?? 0); return Math.round(a! * p) / p; } },
  floor: { min: 1, max: 1, fn: (a) => Math.floor(a!) },
  ceil: { min: 1, max: 1, fn: (a) => Math.ceil(a!) },
  min: { min: 1, max: 20, fn: (...a) => Math.min(...a) },
  max: { min: 1, max: 20, fn: (...a) => Math.max(...a) },
  pow: { min: 2, max: 2, fn: (a, b) => a! ** b! },
  log: { min: 1, max: 2, fn: (a, b) => (b === undefined ? Math.log10(a!) : Math.log(a!) / Math.log(b)) },
  ln: { min: 1, max: 1, fn: (a) => Math.log(a!) },
  log10: { min: 1, max: 1, fn: (a) => Math.log10(a!) },
  log2: { min: 1, max: 1, fn: (a) => Math.log2(a!) },
  exp: { min: 1, max: 1, fn: (a) => Math.exp(a!) },
  sin: { min: 1, max: 1, fn: (a) => Math.sin(a!) },
  cos: { min: 1, max: 1, fn: (a) => Math.cos(a!) },
  tan: { min: 1, max: 1, fn: (a) => Math.tan(a!) },
  sign: { min: 1, max: 1, fn: (a) => Math.sign(a!) },
};
const CALC_CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

type CalcToken = { type: 'num'; value: number } | { type: 'ident'; value: string } | { type: 'op'; value: string };

function tokenizeCalc(input: string): CalcToken[] {
  const tokens: CalcToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(input.slice(i));
      if (!m) throw new ToolError(`Invalid number at position ${i + 1}.`);
      tokens.push({ type: 'num', value: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i))!;
      tokens.push({ type: 'ident', value: m[0].toLowerCase() });
      i += m[0].length;
      continue;
    }
    if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    throw new ToolError(`Unexpected character "${ch}" at position ${i + 1}. Allowed: numbers, + - * / % ^ ( ) , and functions like sqrt, sin, log, min, max.`);
  }
  if (tokens.length > 240) throw new ToolError('Expression is too long.');
  return tokens;
}

/** Evaluates an arithmetic expression without eval(). Supports + - * / % ^, parentheses and common math functions. */
export function evaluateCalc(expression: string): number {
  const expr = expression.trim();
  if (!expr) throw new ToolError('Expression is empty.');
  if (expr.length > 400) throw new ToolError('Expression is too long (max 400 characters).');
  const tokens = tokenizeCalc(expr);
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const isOp = (v: string) => { const t = peek(); return t?.type === 'op' && t.value === v; };
  const expectOp = (v: string) => {
    if (!isOp(v)) throw new ToolError(`Expected "${v}" at token ${pos + 1}.`);
    pos++;
  };
  const parseExpression = (): number => {
    let value = parseTerm();
    while (isOp('+') || isOp('-')) {
      const op = (tokens[pos++] as { type: 'op'; value: string }).value;
      const rhs = parseTerm();
      value = op === '+' ? value + rhs : value - rhs;
    }
    return value;
  };
  const parseTerm = (): number => {
    let value = parsePower();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = (tokens[pos++] as { type: 'op'; value: string }).value;
      const rhs = parsePower();
      if (op === '*') value = value * rhs;
      else if (op === '/') {
        if (rhs === 0) throw new ToolError('Division by zero.');
        value = value / rhs;
      } else {
        if (rhs === 0) throw new ToolError('Modulo by zero.');
        value = value % rhs;
      }
    }
    return value;
  };
  const parsePower = (): number => {
    const base = parseUnary();
    if (isOp('^')) {
      pos++;
      const exponent = parsePower();
      return base ** exponent;
    }
    return base;
  };
  const parseUnary = (): number => {
    if (isOp('+')) { pos++; return parseUnary(); }
    if (isOp('-')) { pos++; return -parseUnary(); }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    if (depth++ > 60) throw new ToolError('Expression is nested too deeply.');
    try {
      const t = tokens[pos];
      if (!t) throw new ToolError('Unexpected end of expression.');
      if (t.type === 'num') { pos++; return t.value; }
      if (t.type === 'ident') {
        pos++;
        if (isOp('(')) {
          pos++;
          const fn = Object.prototype.hasOwnProperty.call(CALC_FUNCTIONS, t.value) ? CALC_FUNCTIONS[t.value] : undefined;
          if (!fn) throw new ToolError(`Unknown function "${t.value}". Available: ${Object.keys(CALC_FUNCTIONS).join(', ')}.`);
          const args: number[] = [];
          if (!isOp(')')) {
            args.push(parseExpression());
            while (isOp(',')) {
              pos++;
              args.push(parseExpression());
            }
          }
          expectOp(')');
          if (args.length < fn.min || args.length > fn.max) {
            throw new ToolError(`${t.value}() expects ${fn.min === fn.max ? fn.min : `${fn.min}-${fn.max}`} argument(s), got ${args.length}.`);
          }
          return fn.fn(...args);
        }
        if (Object.prototype.hasOwnProperty.call(CALC_CONSTANTS, t.value)) return CALC_CONSTANTS[t.value]!;
        throw new ToolError(`Unknown name "${t.value}". Use parentheses for multiplication and constants pi, e, tau.`);
      }
      if (t.type === 'op' && t.value === '(') {
        pos++;
        const value = parseExpression();
        expectOp(')');
        return value;
      }
      throw new ToolError(`Unexpected token "${t.value}" at position ${pos + 1}.`);
    } finally {
      depth--;
    }
  };
  const result = parseExpression();
  if (pos < tokens.length) throw new ToolError(`Unexpected token "${(tokens[pos] as { value: string | number }).value}" at position ${pos + 1}.`);
  if (!Number.isFinite(result)) throw new ToolError('Result is not a finite number (overflow or invalid operation).');
  return result;
}

/* ========================================================= json_query ===== */

type QueryToken = { kind: 'key'; key: string } | { kind: 'index'; index: number } | { kind: 'wildcard' };

export function parseQueryPath(path: string): QueryToken[] {
  let p = path.trim() || '$';
  if (!p.startsWith('$')) throw new ToolError('JSON path must start with "$", e.g. $.items[0].name');
  p = p.slice(1);
  const tokens: QueryToken[] = [];
  let i = 0;
  while (i < p.length) {
    const ch = p[i]!;
    if (ch === '.') {
      i++;
      if (p[i] === '*') { tokens.push({ kind: 'wildcard' }); i++; continue; }
      const m = /^[A-Za-z0-9_$\-\u0080-\uffff]+/.exec(p.slice(i));
      if (!m) throw new ToolError(`Expected a property name at position ${i + 2} of the path.`);
      tokens.push({ kind: 'key', key: m[0] });
      i += m[0].length;
    } else if (ch === '[') {
      const end = p.indexOf(']', i);
      if (end < 0) throw new ToolError('Unclosed "[" in JSON path.');
      const inner = p.slice(i + 1, end).trim();
      if (inner === '*') tokens.push({ kind: 'wildcard' });
      else if (/^-?\d+$/.test(inner)) tokens.push({ kind: 'index', index: Number(inner) });
      else if (/^(['"]).*\1$/.test(inner)) tokens.push({ kind: 'key', key: inner.slice(1, -1).replace(/\\(['"\\])/g, '$1') });
      else throw new ToolError(`Unsupported bracket selector "[${inner}]". Use [0], [*], ['key'] or ["key"].`);
      i = end + 1;
    } else {
      throw new ToolError(`Unexpected character "${ch}" in JSON path at position ${i + 2}.`);
    }
    if (tokens.length > 30) throw new ToolError('JSON path is too deep.');
  }
  return tokens;
}

export function queryJson(root: unknown, path: string, maxResults = 50): unknown[] {
  const tokens = parseQueryPath(path);
  let current: unknown[] = [root];
  for (const token of tokens) {
    const next: unknown[] = [];
    for (const value of current) {
      if (token.kind === 'key') {
        if (value && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, token.key)) {
          next.push((value as Record<string, unknown>)[token.key]);
        }
      } else if (token.kind === 'index') {
        if (Array.isArray(value)) {
          const idx = token.index < 0 ? value.length + token.index : token.index;
          if (idx >= 0 && idx < value.length) next.push(value[idx]);
        }
      } else {
        if (Array.isArray(value)) next.push(...value);
        else if (value && typeof value === 'object') next.push(...Object.values(value as Record<string, unknown>));
      }
      if (next.length > 500) break;
    }
    current = next.slice(0, 500);
    if (!current.length) break;
  }
  return current.slice(0, maxResults);
}

/* ======================================================== text_codec ====== */

function textToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

function base64ToText(text: string): string {
  const clean = text.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) throw new ToolError('Invalid base64 input.');
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new ToolError('Invalid base64 input.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function htmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ============================================================ js_check ==== */

export type JsCheckFinding = { name: string; kind: string };

export type JsCheckResult = {
  valid: boolean;
  error?: { message: string; line: number; column: number };
  functions: string[];
  classes: string[];
  imports: string[];
  exports: string[];
  variableDeclarations: number;
  warnings: string[];
  nodeCount: number;
};

/** Parses JavaScript with acorn (never executes it) and collects lightweight static facts. */
export function analyzeJavaScript(code: string, sourceType: 'module' | 'script' = 'module'): JsCheckResult {
  const empty: JsCheckResult = { valid: false, functions: [], classes: [], imports: [], exports: [], variableDeclarations: 0, warnings: [], nodeCount: 0 };
  let ast: any;
  try {
    ast = acorn.parse(code, {
      ecmaVersion: 'latest',
      sourceType,
      locations: true,
      allowHashBang: true,
      allowAwaitOutsideFunction: sourceType === 'module',
      allowReturnOutsideFunction: sourceType === 'script',
    });
  } catch (error: any) {
    const line = typeof error?.loc?.line === 'number' ? error.loc.line : 1;
    const column = typeof error?.loc?.column === 'number' ? error.loc.column + 1 : 1;
    const message = String(error?.message ?? 'Syntax error').replace(/\s*\(\d+:\d+\)\s*$/, '');
    return { ...empty, error: { message, line, column } };
  }
  const functions = new Set<string>();
  const classes = new Set<string>();
  const imports = new Set<string>();
  const exports = new Set<string>();
  const warnings = new Set<string>();
  let variableDeclarations = 0;
  let nodeCount = 0;
  const stack: Array<{ node: any; parent: any; key: string }> = [{ node: ast, parent: null, key: '' }];
  while (stack.length) {
    const { node, parent, key } = stack.pop()!;
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push({ node: node[i], parent, key });
      continue;
    }
    if (typeof node.type === 'string') {
      nodeCount++;
      if (nodeCount > 120_000) { warnings.add('AST is very large; analysis stopped early.'); break; }
      switch (node.type) {
        case 'FunctionDeclaration':
          if (node.id?.name) functions.add(node.id.name);
          break;
        case 'ClassDeclaration':
          if (node.id?.name) classes.add(node.id.name);
          break;
        case 'ImportDeclaration':
          if (node.source?.value) imports.add(String(node.source.value));
          break;
        case 'ExportNamedDeclaration':
          if (node.source?.value) imports.add(String(node.source.value));
          if (node.declaration) {
            const d = node.declaration;
            if (d.id?.name) exports.add(d.id.name);
            if (Array.isArray(d.declarations)) for (const dec of d.declarations) if (dec.id?.name) exports.add(dec.id.name);
          }
          for (const s of node.specifiers ?? []) if (s.exported?.name) exports.add(s.exported.name);
          break;
        case 'ExportDefaultDeclaration':
          exports.add('default');
          break;
        case 'ExportAllDeclaration':
          exports.add('*');
          if (node.source?.value) imports.add(String(node.source.value));
          break;
        case 'VariableDeclaration':
          variableDeclarations += node.declarations?.length ?? 0;
          break;
        case 'AssignmentExpression': {
          const left = node.left;
          if (left?.type === 'MemberExpression' && left.property?.name && ['innerHTML', 'outerHTML'].includes(String(left.property.name))) {
            warnings.add('Assignment to innerHTML/outerHTML (XSS risk if the value is untrusted).');
          }
          break;
        }
        case 'CallExpression': {
          const callee = node.callee;
          if (callee?.type === 'Identifier' && callee.name === 'eval') warnings.add('Uses eval() — forbidden in strict environments and unsafe with untrusted input.');
          if (callee?.type === 'NewExpression' || (callee?.type === 'Identifier' && callee.name === 'Function')) {
            // handled below for NewExpression
          }
          if (callee?.type === 'Identifier' && callee.name === 'require') warnings.add('Uses require() — not available in ES modules / Workers without nodejs_compat.');
          if (callee?.type === 'Identifier' && /^(setTimeout|setInterval)$/.test(callee.name) && typeof node.arguments?.[0]?.value === 'string') {
            warnings.add(`${callee.name}() called with a string argument (implicit eval).`);
          }
          break;
        }
        case 'NewExpression':
          if (node.callee?.type === 'Identifier' && node.callee.name === 'Function') warnings.add('Uses new Function() — implicit eval, unsafe with untrusted input.');
          break;
        default:
          break;
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end' || k === 'range' || k === 'parent') continue;
      const value = node[k];
      if (value && typeof value === 'object') stack.push({ node: value, parent: node, key: k });
    }
  }
  const pending = code.match(/\b(TODO|FIXME|HACK)\b/g);
  if (pending) warnings.add(`Contains ${pending.length} TODO/FIXME/HACK marker(s).`);
  return {
    valid: true,
    functions: [...functions].slice(0, 60),
    classes: [...classes].slice(0, 30),
    imports: [...imports].slice(0, 40),
    exports: [...exports].slice(0, 40),
    variableDeclarations,
    warnings: [...warnings].slice(0, 12),
    nodeCount,
  };
}

/* ============================================================== tools ===== */

export const dataTools: ToolDef[] = [
  {
    name: 'calc',
    group: 'Data',
    description: 'Evaluate an arithmetic/math expression safely (no eval): + - * / % ^, parentheses, constants pi/e/tau and functions sqrt, abs, round, floor, ceil, min, max, pow, log, ln, log10, log2, exp, sin, cos, tan, sign.',
    parameters: objectSchema({ expression: S.str('Math expression, e.g. "(2^10 + sqrt(144)) / 3".', { minLength: 1, maxLength: 400 }) }, ['expression']),
    async execute(args) {
      const expression = String(args.expression ?? '');
      const value = evaluateCalc(expression);
      const formatted = Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(12)));
      return { ok: true, content: `${expression.trim()} = ${formatted}` };
    },
  },
  {
    name: 'json_format',
    group: 'Data',
    description: 'Validate a JSON string and return it pretty-printed (or minified). Reports the line/column of syntax errors.',
    parameters: objectSchema(
      {
        json: S.str('JSON text to validate and format.', { minLength: 1, maxLength: 60_000 }),
        minify: S.bool('Return minified JSON instead of pretty-printed.'),
      },
      ['json'],
    ),
    async execute(args) {
      const text = String(args.json ?? '');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        const raw = error instanceof Error ? error.message : 'Invalid JSON';
        let line: number | null = null;
        let col: number | null = null;
        const posMatch = /position (\d+)/.exec(raw);
        if (posMatch) {
          const pos = Math.min(Number(posMatch[1]), text.length);
          const before = text.slice(0, pos);
          line = before.split('\n').length;
          col = pos - before.lastIndexOf('\n');
        }
        throw new ToolError(`Invalid JSON${line ? ` at line ${line}, column ${col}` : ''}: ${raw}`);
      }
      const output = args.minify === true ? JSON.stringify(parsed) : JSON.stringify(parsed, null, 2);
      const kind = Array.isArray(parsed) ? `array (${parsed.length} items)` : parsed === null ? 'null' : typeof parsed === 'object' ? `object (${Object.keys(parsed as object).length} keys)` : typeof parsed;
      return { ok: true, content: `Valid JSON · ${kind} · ${output.length} chars${args.minify ? ' (minified)' : ''}\n${clip(output, 14_000)}` };
    },
  },
  {
    name: 'json_query',
    group: 'Data',
    description: 'Parse a JSON string and extract values with a small JSONPath subset: $.key, .key, [index], [*] wildcard, [\'key\'] / ["key"].',
    parameters: objectSchema(
      {
        json: S.str('JSON text.', { minLength: 1, maxLength: 60_000 }),
        path: S.str('JSONPath expression starting with $ (default "$").', { maxLength: 200 }),
      },
      ['json'],
    ),
    async execute(args) {
      let root: unknown;
      try {
        root = JSON.parse(String(args.json ?? ''));
      } catch (error) {
        throw new ToolError(`Invalid JSON: ${error instanceof Error ? error.message : 'parse error'}`);
      }
      const path = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '$';
      const results = queryJson(root, path, 50);
      if (!results.length) return { ok: true, content: `No values matched path ${path}.` };
      const rendered = results.length === 1 ? JSON.stringify(results[0], null, 2) : JSON.stringify(results, null, 2);
      const header = results.length === 1 ? `1 result for ${path}:` : `${results.length} results for ${path} (as JSON array):`;
      return { ok: true, content: `${header}\n${clip(rendered ?? 'undefined', 12_000)}` };
    },
  },
  {
    name: 'regex_tool',
    group: 'Data',
    description: 'Test, match or replace with a JavaScript regular expression safely (flags g/i/m/s/u; catastrophic-backtracking patterns are rejected). Use to verify regexes before putting them in code.',
    parameters: objectSchema(
      {
        pattern: S.str('Regular expression source (without slashes).', { minLength: 1, maxLength: 400 }),
        flags: S.str('Flags: any of g, i, m, s, u (default "").', { maxLength: 6 }),
        mode: S.str('Operation mode: test (boolean), match (matches with groups), replace (requires replacement).', { enum: ['test', 'match', 'replace'] }),
        text: S.str('Input text (max 30,000 chars).', { maxLength: 30_000 }),
        replacement: S.str('Replacement string for replace mode ($1, $& supported).', { maxLength: 2000 }),
      },
      ['pattern', 'text'],
    ),
    async execute(args) {
      const pattern = String(args.pattern ?? '');
      const flagsRaw = typeof args.flags === 'string' ? args.flags : '';
      const mode = args.mode === 'test' || args.mode === 'replace' ? args.mode : 'match';
      const text = String(args.text ?? '');
      if (!/^[gimsu]*$/.test(flagsRaw) || new Set(flagsRaw).size !== flagsRaw.length) {
        throw new ToolError('Flags may only contain g, i, m, s, u without duplicates.');
      }
      // Reject common catastrophic-backtracking shapes: a quantified group whose body contains
      // alternation / .* / .+ or another unbounded quantifier (e.g. (a+)+, (a|aa)*, (.*a){20}).
      const QUANT = String.raw`(?:[*+]|\{\d*,?\d*\})`;
      const riskyQuantifiedGroup = new RegExp(String.raw`\((?:\\.|[^()])*(?:\.\*|\.\+|\||${QUANT})(?:\\.|[^()])*\)\s*${QUANT}`);
      if (riskyQuantifiedGroup.test(pattern)) {
        throw new ToolError('Pattern looks prone to catastrophic backtracking (a quantified group containing another quantifier, .* / .+ or alternation). Simplify the pattern.');
      }
      let re: RegExp;
      try {
        re = new RegExp(pattern, flagsRaw);
      } catch (error) {
        throw new ToolError(`Invalid regular expression: ${error instanceof Error ? error.message : 'syntax error'}`);
      }
      const flags = flagsRaw.includes('g') ? flagsRaw : `${flagsRaw}g`;
      if (mode === 'test') {
        const ok = new RegExp(pattern, flagsRaw).test(text);
        return { ok: true, content: `test: ${ok}` };
      }
      if (mode === 'replace') {
        if (typeof args.replacement !== 'string') throw new ToolError('replace mode requires the "replacement" argument.');
        const globalRe = new RegExp(pattern, flags);
        let count = 0;
        const replaced = text.replace(globalRe, (...a) => {
          count++;
          return args.replacement as string;
        });
        return { ok: true, content: `Replaced ${count} match${count === 1 ? '' : 'es'}.\n${clip(replaced, 12_000)}` };
      }
      const reGlobal = new RegExp(pattern, flags);
      const out: Array<{ match: string; index: number; groups: Array<string | null>; named?: Record<string, string | null> }> = [];
      let m: RegExpExecArray | null;
      let guard = 0;
      while ((m = reGlobal.exec(text)) && out.length < 20 && guard++ < 5000) {
        out.push({
          match: m[0],
          index: m.index,
          groups: m.slice(1).map((g) => (g === undefined ? null : g)),
          ...(m.groups ? { named: m.groups } : {}),
        });
        if (m[0] === '') reGlobal.lastIndex++;
      }
      if (!out.length) return { ok: true, content: 'No matches.' };
      return { ok: true, content: `${out.length}${out.length >= 20 ? '+' : ''} match(es):\n${clip(JSON.stringify(out, null, 2), 10_000)}` };
    },
  },
  {
    name: 'text_codec',
    group: 'Data',
    description: 'Deterministic text transforms: base64_encode/decode, url_encode/decode, html_escape/unescape, hex_encode/decode, json_escape/unescape, upper, lower, slugify, word_count.',
    parameters: objectSchema(
      {
        text: S.str('Input text (max 30,000 chars).', { maxLength: 30_000 }),
        operation: S.str('Operation to apply.', {
          enum: ['base64_encode', 'base64_decode', 'url_encode', 'url_decode', 'html_escape', 'html_unescape', 'hex_encode', 'hex_decode', 'json_escape', 'json_unescape', 'upper', 'lower', 'slugify', 'word_count'],
        }),
      },
      ['text', 'operation'],
    ),
    async execute(args) {
      const text = String(args.text ?? '');
      const op = String(args.operation ?? '');
      let out = '';
      switch (op) {
        case 'base64_encode': out = textToBase64(text); break;
        case 'base64_decode': out = base64ToText(text); break;
        case 'url_encode': out = encodeURIComponent(text); break;
        case 'url_decode':
          try { out = decodeURIComponent(text.replace(/\+/g, ' ')); } catch { throw new ToolError('Invalid URL-encoded input.'); }
          break;
        case 'html_escape': out = htmlEscape(text); break;
        case 'html_unescape': out = decodeHtmlEntities(text); break;
        case 'hex_encode': out = Array.from(new TextEncoder().encode(text)).map((b) => b.toString(16).padStart(2, '0')).join(''); break;
        case 'hex_decode': {
          const clean = text.replace(/\s+/g, '');
          if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) throw new ToolError('Invalid hex input (must be an even number of hex digits).');
          const bytes = new Uint8Array(clean.length / 2);
          for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
          out = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          break;
        }
        case 'json_escape': out = JSON.stringify(text).slice(1, -1); break;
        case 'json_unescape':
          try {
            const parsed = JSON.parse(`"${text.replace(/"/g, '\\"').replace(/\\\\"/g, '\\"')}"`);
            out = typeof parsed === 'string' ? parsed : text;
          } catch {
            try { out = JSON.parse(text); } catch { throw new ToolError('Invalid JSON-escaped string.'); }
          }
          break;
        case 'upper': out = text.toUpperCase(); break;
        case 'lower': out = text.toLowerCase(); break;
        case 'slugify': out = slugify(text, 80); break;
        case 'word_count': {
          const words = text.trim() ? text.trim().split(/\s+/).length : 0;
          out = `characters: ${text.length}\ncharacters (no whitespace): ${text.replace(/\s/g, '').length}\nwords: ${words}\nlines: ${text === '' ? 0 : text.split(/\r?\n/).length}\nutf8 bytes: ${byteLength(text)}`;
          break;
        }
        default: throw new ToolError(`Unknown operation "${op}".`);
      }
      return { ok: true, content: clip(out, 20_000) || '(empty result)' };
    },
  },
  {
    name: 'js_check',
    group: 'Data',
    description: 'Static JavaScript check with acorn: syntax errors with line/column, functions, classes, imports, exports and safety warnings (eval, innerHTML, etc.). NEVER executes the code. Not a TypeScript or runtime test tool.',
    parameters: objectSchema(
      {
        code: S.str('JavaScript source code (max 60,000 chars).', { minLength: 1, maxLength: 60_000 }),
        source_type: S.str('module (ESM, default) or script (classic).', { enum: ['module', 'script'] }),
      },
      ['code'],
    ),
    async execute(args) {
      const code = String(args.code ?? '');
      if (code.length > 60_000) throw new ToolError('Code is too large for static analysis (max 60,000 chars).');
      const sourceType = args.source_type === 'script' ? 'script' : 'module';
      const result = analyzeJavaScript(code, sourceType);
      if (!result.valid) {
        const e = result.error!;
        return { ok: false, content: `Syntax error at line ${e.line}, column ${e.column}: ${e.message}\n(The code was NOT executed.)` };
      }
      const lines = [
        `Syntax OK (${sourceType}) — parsed ${result.nodeCount} AST nodes. Static analysis only: the code was NOT executed.`,
        result.functions.length ? `Functions: ${result.functions.join(', ')}` : 'Functions: (none)',
        result.classes.length ? `Classes: ${result.classes.join(', ')}` : '',
        result.imports.length ? `Imports: ${result.imports.join(', ')}` : '',
        result.exports.length ? `Exports: ${result.exports.join(', ')}` : '',
        `Variable declarations: ${result.variableDeclarations}`,
        result.warnings.length ? `Warnings:\n${result.warnings.map((w) => `- ${w}`).join('\n')}` : 'Warnings: none',
      ].filter(Boolean);
      return { ok: true, content: lines.join('\n'), summary: 'js_check passed' };
    },
  },
  {
    name: 'diff_text',
    group: 'Data',
    description: 'Compute a unified diff between two text snippets (bounded Myers algorithm) and show added/removed line counts.',
    parameters: objectSchema(
      {
        old_text: S.str('Original text.', { maxLength: 40_000 }),
        new_text: S.str('New text.', { maxLength: 40_000 }),
        context: S.int('Context lines around changes (0-6, default 3).', { minimum: 0, maximum: 6 }),
      },
      ['old_text', 'new_text'],
    ),
    async execute(args) {
      const oldText = String(args.old_text ?? '');
      const newText = String(args.new_text ?? '');
      const ctx = typeof args.context === 'number' ? Math.min(6, Math.max(0, args.context)) : 3;
      const diff = buildUnifiedDiff(oldText, newText, ctx);
      if (!diff.unified) return { ok: true, content: 'No differences.' };
      const note = diff.coarse ? '\n(Coarse diff used for a large rewrite.)' : '';
      return { ok: true, content: `+${diff.added} -${diff.removed} lines (${diff.hunks} hunk${diff.hunks === 1 ? '' : 's'})${note}\n${clip(diff.unified, 7000)}` };
    },
  },
];
