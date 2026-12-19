import { afterEach, describe, expect, it, vi } from 'vitest';
import { BudgetExceededError } from '../src/core/budget.js';
import { Budget } from '../src/core/budget.js';
import {
  ALL_TOOLS,
  getTool,
  prepareToolCall,
  providerToolSpecs,
  runToolSafely,
  TOOL_MAP,
} from '../src/tools/registry.js';
import { TOOL_NAMES } from '../src/tools/names.js';
import { analyzeJavaScript, evaluateCalc, parseQueryPath, queryJson } from '../src/tools/data.tools.js';
import { parseDuckDuckGoHtml, parseDuckDuckGoLite } from '../src/tools/web.tools.js';
import { capabilitiesReport, getExecutionAdapters } from '../src/execution/adapter.js';
import type { ToolDef } from '../src/tools/types.js';
import type { ToolCallRecord } from '../src/db/types.js';
import {
  createHarness,
  installFetch,
  jsonResponse,
  makeToolContext,
  startTestRun,
  textResponse,
} from './helpers/harness.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function call(name: string, args: Record<string, unknown> = {}, id = 'call_1'): ToolCallRecord {
  return { id, name, arguments: JSON.stringify(args) };
}

async function run(name: string, args: Record<string, unknown>, ctx: Awaited<ReturnType<typeof makeToolContext>>) {
  const def = getTool(name);
  if (!def) throw new Error(`missing tool ${name}`);
  return runToolSafely(def, args, ctx);
}

describe('tool registry', () => {
  it('registers every canonical tool name exactly once', () => {
    expect(TOOL_MAP.size).toBe(ALL_TOOLS.length);
    for (const name of TOOL_NAMES) {
      const def = getTool(name);
      expect(def, name).toBeTruthy();
      expect(def!.description.length).toBeGreaterThan(20);
      expect(def!.parameters).toMatchObject({ type: 'object' });
    }
    const specs = providerToolSpecs([...TOOL_NAMES, 'unknown_tool']);
    expect(specs.map((s) => s.name)).toEqual([...TOOL_NAMES]);
  });

  it('prepareToolCall rejects unknown, disallowed, malformed and schema-invalid calls without throwing', () => {
    expect(prepareToolCall(call('nope', {}), ['calc']).error).toMatch(/Unknown tool "nope"/);
    const disallowed = prepareToolCall(call('calc', { expression: '1+1' }), ['file_read']);
    expect(disallowed.error).toMatch(/not available in this context/);
    expect(disallowed.error).toMatch(/file_read/);
    expect(prepareToolCall(call('calc', { expression: '1+1' }), ['calc']).error).toBeNull();
    expect(prepareToolCall({ id: 'c', name: 'calc', arguments: '{bad json' }, ['calc']).error).toMatch(/Invalid JSON/);
    expect(prepareToolCall({ id: 'c', name: 'calc', arguments: '[1,2]' }, ['calc']).error).toMatch(/must be a JSON object/);
    expect(prepareToolCall(call('calc', {}), ['calc']).error).toMatch(/Invalid arguments for calc/);
    expect(prepareToolCall(call('calc', { expression: '' }), ['calc']).error).toMatch(/Invalid arguments/);
    expect(prepareToolCall(call('calc', { expression: 42 }), ['calc']).error).toMatch(/Invalid arguments/);
    // Empty arguments are treated as {}.
    expect(prepareToolCall({ id: 'c', name: 'env_capabilities', arguments: '' }, ['env_capabilities']).error).toBeNull();
    // Signature ignores whitespace so loop protection sees the same call.
    const a = prepareToolCall({ id: 'a', name: 'calc', arguments: '{ "expression" : "1+1" }' }, ['calc']);
    const b = prepareToolCall({ id: 'b', name: 'calc', arguments: '{"expression":"1+1"}' }, ['calc']);
    expect(a.signature).toBe(b.signature);
  });

  it('runToolSafely converts expected errors and rethrows budget errors', async () => {
    const h = await createHarness();
    const fx = await startTestRun(h, 'hi');
    const ctx = await makeToolContext(h, fx);
    const failed = await run('calc', { expression: '1/0' }, ctx);
    expect(failed.ok).toBe(false);
    expect(failed.content).toMatch(/^Error: Division by zero/);

    const boom: ToolDef = {
      name: 'calc',
      group: 'Data',
      description: 'test boom',
      parameters: { type: 'object', properties: {} },
      async execute() {
        throw new Error('unexpected internal sk-secret-abcdefghijkl');
      },
    };
    const crashed = await runToolSafely(boom, {}, ctx);
    expect(crashed.ok).toBe(false);
    expect(crashed.content).toMatch(/failed unexpectedly/);
    expect(crashed.content).not.toContain('sk-secret-abcdefghijkl');

    const expensive: ToolDef = {
      ...boom,
      async execute() {
        throw new BudgetExceededError('test');
      },
    };
    await expect(runToolSafely(expensive, {}, ctx)).rejects.toBeInstanceOf(BudgetExceededError);
  });
});

describe('native data tools', () => {
  it('evaluateCalc respects precedence, functions, constants and safety limits', () => {
    expect(evaluateCalc('2 + 3 * 4')).toBe(14);
    expect(evaluateCalc('(2 + 3) * 4')).toBe(20);
    expect(evaluateCalc('2 ^ 3 ^ 2')).toBe(512);
    expect(evaluateCalc('-3 + 5')).toBe(2);
    expect(evaluateCalc('sqrt(144) + abs(-2)')).toBe(14);
    expect(evaluateCalc('round(pi, 4)')).toBe(3.1416);
    expect(evaluateCalc('max(1, 7, 3)')).toBe(7);
    expect(evaluateCalc('log(100)')).toBe(2);
    expect(evaluateCalc('log(8, 2)')).toBe(3);
    expect(evaluateCalc('10 % 3')).toBe(1);
    expect(evaluateCalc('1e3 + 1')).toBe(1001);
    expect(() => evaluateCalc('')).toThrow(/empty/i);
    expect(() => evaluateCalc('1/0')).toThrow(/Division by zero/);
    expect(() => evaluateCalc('5 % 0')).toThrow(/Modulo by zero/);
    expect(() => evaluateCalc('process.exit(1)')).toThrow(/Invalid number|Unexpected character|Unknown/);
    expect(() => evaluateCalc('constructor(1)')).toThrow(/Unknown function/);
    expect(() => evaluateCalc('foo + 1')).toThrow(/Unknown name/);
    expect(() => evaluateCalc('2 +')).toThrow(/Unexpected end/);
    expect(() => evaluateCalc('sqrt(1, 2)')).toThrow(/expects 1 argument/);
    expect(() => evaluateCalc('('.repeat(80) + '1' + ')'.repeat(80))).toThrow(/too deeply|too long/);
    expect(() => evaluateCalc('9'.repeat(500))).toThrow(/too long/);
    expect(() => evaluateCalc('1+'.repeat(150) + '1')).toThrow(/too long/);
    expect(() => evaluateCalc('pow(10, 400)')).toThrow(/not a finite number/);
  });

  it('json path querying supports keys, indexes, wildcards and quoted keys', () => {
    const data = {
      items: [
        { id: 1, name: 'alpha', 'weird key': true },
        { id: 2, name: 'beta' },
        { id: 3, name: 'gamma' },
      ],
      nested: { a: { b: [10, 20] } },
    };
    expect(queryJson(data, '$.items[*].name')).toEqual(['alpha', 'beta', 'gamma']);
    expect(queryJson(data, '$.items[1].id')).toEqual([2]);
    expect(queryJson(data, '$.items[-1].id')).toEqual([3]);
    expect(queryJson(data, "$.items[0]['weird key']")).toEqual([true]);
    expect(queryJson(data, '$.nested.a.b[*]')).toEqual([10, 20]);
    expect(() => queryJson(data, '$..b')).toThrow(/Expected a property name/);
    expect(queryJson(data, '$.missing.path')).toEqual([]);
    expect(queryJson(data, '$')).toEqual([data]);
    expect(() => parseQueryPath('items[0]')).toThrow(/must start with/);
    expect(() => parseQueryPath('$.a[')).toThrow(/Unclosed/);
    expect(() => parseQueryPath('$.a[abc]')).toThrow(/Unsupported bracket/);
  });

  it('json_format, json_query, regex_tool, text_codec and diff_text behave', async () => {
    const h = await createHarness();
    const fx = await startTestRun(h, 'tools');
    const ctx = await makeToolContext(h, fx);

    const formatted = await run('json_format', { json: '{"b":1,"a":[1,2]}' }, ctx);
    expect(formatted.ok).toBe(true);
    expect(formatted.content).toContain('Valid JSON · object (2 keys)');
    expect(formatted.content).toContain('"a": [');
    const minified = await run('json_format', { json: '{ "x" : 1 }', minify: true }, ctx);
    expect(minified.content).toContain('{"x":1}');
    const badJson = await run('json_format', { json: '{\n  "a": 1,\n  oops\n}' }, ctx);
    expect(badJson.ok).toBe(false);
    expect(badJson.content).toMatch(/Invalid JSON at line 3/);

    const queried = await run('json_query', { json: '{"users":[{"name":"Sara"},{"name":"Ali"}]}', path: '$.users[*].name' }, ctx);
    expect(queried.content).toContain('2 results');
    expect(queried.content).toContain('"Sara"');
    const none = await run('json_query', { json: '{"a":1}', path: '$.b' }, ctx);
    expect(none.content).toContain('No values matched');
    const badQueryJson = await run('json_query', { json: '{oops', path: '$' }, ctx);
    expect(badQueryJson.ok).toBe(false);

    const reTest = await run('regex_tool', { pattern: '^bag', flags: 'i', mode: 'test', text: 'BAGUETTE' }, ctx);
    expect(reTest.content).toBe('test: true');
    const reMatch = await run('regex_tool', { pattern: '(\\w+)-(\\d+)', flags: 'g', mode: 'match', text: 'id-1 and id-22' }, ctx);
    expect(reMatch.content).toContain('2 match(es)');
    expect(reMatch.content).toContain('"22"');
    const reReplace = await run('regex_tool', { pattern: 'cat', flags: 'gi', mode: 'replace', text: 'Cat and cat', replacement: 'dog' }, ctx);
    expect(reReplace.content).toContain('Replaced 2 matches');
    expect(reReplace.content).toContain('dog and dog');
    const reBadFlags = await run('regex_tool', { pattern: 'a', flags: 'gg', text: 'a' }, ctx);
    expect(reBadFlags.ok).toBe(false);
    expect(reBadFlags.content).toMatch(/without duplicates/);
    const reRedos = await run('regex_tool', { pattern: '(a+)+b', text: 'aaaa', mode: 'test' }, ctx);
    expect(reRedos.ok).toBe(false);
    expect(reRedos.content).toMatch(/catastrophic backtracking/);
    const reNoReplacement = await run('regex_tool', { pattern: 'a', mode: 'replace', text: 'a' }, ctx);
    expect(reNoReplacement.ok).toBe(false);

    const b64 = await run('text_codec', { text: 'سلام baguette', operation: 'base64_encode' }, ctx);
    expect(b64.ok).toBe(true);
    const back = await run('text_codec', { text: b64.content, operation: 'base64_decode' }, ctx);
    expect(back.content).toBe('سلام baguette');
    expect((await run('text_codec', { text: 'a b&c', operation: 'url_encode' }, ctx)).content).toBe('a%20b%26c');
    expect((await run('text_codec', { text: 'a%20b+c', operation: 'url_decode' }, ctx)).content).toBe('a b c');
    expect((await run('text_codec', { text: '<a href="x">&</a>', operation: 'html_escape' }, ctx)).content).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
    const hex = await run('text_codec', { text: 'BAG', operation: 'hex_encode' }, ctx);
    expect(hex.content).toBe('424147');
    expect((await run('text_codec', { text: hex.content, operation: 'hex_decode' }, ctx)).content).toBe('BAG');
    expect((await run('text_codec', { text: 'Hello World!', operation: 'slugify' }, ctx)).content).toBe('hello-world');
    const counts = await run('text_codec', { text: 'one two\nthree', operation: 'word_count' }, ctx);
    expect(counts.content).toContain('words: 3');
    expect(counts.content).toContain('lines: 2');
    expect((await run('text_codec', { text: 'zz', operation: 'hex_decode' }, ctx)).ok).toBe(false);
    expect((await run('text_codec', { text: 'aGVsbG8', operation: 'base64_decode' }, ctx)).content).toBe('hello');

    const diff = await run('diff_text', { old_text: 'a\nb\nc\n', new_text: 'a\nB\nc\nd\n' }, ctx);
    expect(diff.content).toContain('+2 -1 lines');
    expect(diff.content).toContain('-b');
    expect(diff.content).toContain('+B');
    expect((await run('diff_text', { old_text: 'same', new_text: 'same' }, ctx)).content).toBe('No differences.');
  });

  it('analyzeJavaScript and js_check statically validate code without executing it', async () => {
    const good = analyzeJavaScript(
      [
        "import fs from 'node:fs';",
        'export function greet(name) { return `hi ${name}`; }',
        'export class Greeter {}',
        'const a = 1, b = 2;',
        'export default greet;',
        '// TODO: refactor',
      ].join('\n'),
    );
    expect(good.valid).toBe(true);
    expect(good.functions).toContain('greet');
    expect(good.classes).toContain('Greeter');
    expect(good.imports).toContain('node:fs');
    expect(good.exports).toEqual(expect.arrayContaining(['greet', 'Greeter', 'default']));
    expect(good.variableDeclarations).toBe(2);
    expect(good.warnings.join(' ')).toMatch(/TODO/);

    const unsafe = analyzeJavaScript("eval('1'); el.innerHTML = x; new Function('return 1'); require('x'); setTimeout('x()', 1);", 'script');
    expect(unsafe.valid).toBe(true);
    expect(unsafe.warnings.join('\n')).toMatch(/eval\(\)/);
    expect(unsafe.warnings.join('\n')).toMatch(/innerHTML/);
    expect(unsafe.warnings.join('\n')).toMatch(/new Function/);
    expect(unsafe.warnings.join('\n')).toMatch(/require\(\)/);
    expect(unsafe.warnings.join('\n')).toMatch(/implicit eval/);

    const broken = analyzeJavaScript('const a = 1;\nconst b = ;\n');
    expect(broken.valid).toBe(false);
    expect(broken.error?.line).toBe(2);
    expect(broken.error?.column).toBeGreaterThan(0);
    const scriptReturn = analyzeJavaScript('return 5;', 'script');
    expect(scriptReturn.valid).toBe(true);

    const h = await createHarness();
    const fx = await startTestRun(h, 'check js');
    const ctx = await makeToolContext(h, fx);
    const ok = await run('js_check', { code: 'export const x = 1;' }, ctx);
    expect(ok.ok).toBe(true);
    expect(ok.content).toContain('Syntax OK (module)');
    expect(ok.content).toContain('NOT executed');
    const bad = await run('js_check', { code: 'let = ;' }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.content).toMatch(/Syntax error at line 1/);
  });

  it('update_plan and env_capabilities', async () => {
    const h = await createHarness();
    const fx = await startTestRun(h, 'plan');
    const ctx = await makeToolContext(h, fx);
    const plan = await run('update_plan', { steps: [{ step: 'Read files', status: 'done' }, { step: 'Write answer', status: 'in_progress' }] }, ctx);
    expect(plan.ok).toBe(true);
    expect(plan.content).toContain('[x] Read files');
    expect(plan.content).toContain('[~] Write answer');
    expect(ctx.plan.map((s) => s.status)).toEqual(['done', 'in_progress']);

    const caps = await run('env_capabilities', {}, ctx);
    expect(caps.ok).toBe(true);
    expect(caps.content).toContain('Cloudflare Workers Free');
    expect(caps.content).toContain('[UNAVAILABLE] Python execution');
    expect(caps.content).toContain('[UNAVAILABLE] Shell / terminal');
    expect(caps.content).toContain('[UNAVAILABLE] npm / package installation');
    expect(caps.content).toContain('Tools enabled for this agent right now');
    expect(capabilitiesReport({ maxSteps: 5, sliceMs: 20_000, subrequestBudget: 42, tools: ['calc'], unavailableTools: ['web_fetch'] })).toContain('Disabled for this agent right now: web_fetch');
    const adapters = getExecutionAdapters();
    const python = adapters.find((a) => a.id === 'python')!;
    expect(python.isAvailable()).toBe(false);
    await expect(python.invoke?.('print(1)')).rejects.toThrow(/unavailable/);
  });
});

describe('workspace, memory and skill tools through ToolContext', () => {
  it('project/file tools: create, write, read, edit, search, diff, send; delete requires approval', async () => {
    const h = await createHarness();
    const fx = await startTestRun(h, 'work on project');
    const ctx = await makeToolContext(h, fx);

    // Without an active project, workspace tools fail cleanly with a hint.
    const noProject = await run('file_list', {}, ctx);
    expect(noProject.ok).toBe(false);
    expect(noProject.content).toMatch(/No active project/);

    expect((await run('project_list', {}, ctx)).content).toContain('No projects yet');
    const created = await run('project_create', { name: 'Demo', description: 'Demo project' }, ctx);
    expect(created.ok).toBe(true);
    expect(created.content).toContain('Created project "Demo"');
    expect(ctx.project?.name).toBe('Demo');
    expect((await run('project_list', {}, ctx)).content).toContain('Demo');
    expect((await run('project_list', {}, ctx)).content).toContain('[active]');

    const wrote = await run('file_write', { path: 'src/app.ts', content: 'const name = "world";\nexport function hi() {\n  return "hello " + name;\n}\n' }, ctx);
    expect(wrote.ok).toBe(true);
    expect(wrote.content).toMatch(/Created src\/app\.ts · \+4 -0 lines/);
    const wrote2 = await run('file_write', { path: 'README.md', content: '# Demo\nHello' }, ctx);
    expect(wrote2.ok).toBe(true);
    const noop = await run('file_write', { path: 'README.md', content: '# Demo\nHello' }, ctx);
    expect(noop.content).toMatch(/No changes/);

    const listing = await run('file_list', {}, ctx);
    expect(listing.content).toContain('src/app.ts');
    expect(listing.content).toContain('README.md');
    const prefixListing = await run('file_list', { prefix: 'src/' }, ctx);
    expect(prefixListing.content).toContain('src/app.ts');
    expect(prefixListing.content).not.toContain('README.md');

    const read = await run('file_read', { path: 'src/app.ts', start_line: 2, end_line: 4 }, ctx);
    expect(read.content).toContain('lines 2-4 of 5');
    expect(read.content).toContain('export function hi()');
    expect((await run('file_read', { path: 'missing.txt' }, ctx)).content).toMatch(/File not found: missing\.txt.*Available files/);

    const edited = await run('file_edit', { path: 'src/app.ts', old_text: '"world"', new_text: '"BAGUETTE"' }, ctx);
    expect(edited.ok).toBe(true);
    expect(edited.content).toContain('Edited src/app.ts');
    expect(edited.content).toContain('+const name = "BAGUETTE";');
    expect(edited.content).toContain('-const name = "world";');
    const badEdit = await run('file_edit', { path: 'src/app.ts', old_text: 'not-there', new_text: 'x' }, ctx);
    expect(badEdit.ok).toBe(false);

    const searched = await run('file_search', { query: 'baguette' }, ctx);
    expect(searched.ok).toBe(true);
    expect(searched.content).toContain('src/app.ts');
    expect(searched.content).toMatch(/src\/app\.ts:1:/);

    // Patch tool: build the patch from the current content.
    const { buildUnifiedDiff } = await import('../src/core/diff.js');
    const diff = buildUnifiedDiff('const name = "BAGUETTE";\nexport function hi() {\n  return "hello " + name;\n}\n', 'const name = "BAGUETTE";\nexport function hi() {\n  return "hello " + name;\n}\nexport const version = 1;\n');
    const patched = await run('file_patch', { path: 'src/app.ts', patch: diff.unified }, ctx);
    expect(patched.ok).toBe(true);
    expect(patched.content).toContain('Patched src/app.ts · +1 -0 lines');

    const fullDiff = await run('project_diff', { path: 'src/app.ts' }, ctx);
    expect(fullDiff.ok).toBe(true);
    const changes = await run('project_changes', {}, ctx);
    expect(changes.ok).toBe(true);
    expect(changes.content).toContain('src/app.ts');

    const sent = await run('file_send', { path: 'README.md' }, ctx);
    expect(sent.ok).toBe(true);
    expect(ctx.outgoing.map((f) => f.path)).toEqual(['README.md']);

    const deleteDef = getTool('file_delete')!;
    expect(deleteDef.needsApproval).toBe(true);
    expect(deleteDef.approvalSummary!({ path: 'README.md', reason: 'cleanup' })).toContain('Delete file "README.md"');
    expect(deleteDef.precheck!({ path: 'README.md' }, ctx)).toBeNull();
    expect(deleteDef.precheck!({ path: '../evil' }, ctx)).toMatch(/cannot contain|traversal|invalid|\*\*/i);
    const preview = await deleteDef.approvalPreview!({ path: 'README.md' }, ctx);
    expect(preview).toContain('Project: Demo');
    const removed = await run('file_delete', { path: 'README.md' }, ctx);
    expect(removed.ok).toBe(true);
    expect(removed.content).toContain('Deleted README.md');
  });

  it('memory tools and skill tools operate on the owner database', async () => {
    const h = await createHarness();
    const fx = await startTestRun(h, 'remember');
    const toggles: Array<{ name: string; active: boolean }> = [];
    const ctx = await makeToolContext(h, fx, {
      applySkillToggle: async (name, active) => {
        toggles.push({ name, active });
        return { changed: true, note: 'ok' };
      },
    });

    const saved = await run('memory_save', { content: 'Owner prefers tab indentation in Go code', tags: 'style,go' }, ctx);
    expect(saved.ok).toBe(true);
    expect(saved.content).toContain('Saved to long-term memory');
    const deduped = await run('memory_save', { content: 'Owner prefers tab indentation in Go code', tags: 'style,go' }, ctx);
    expect(deduped.content).toMatch(/Already remembered/);
    const search = await run('memory_search', { query: 'tab indentation Go' }, ctx);
    expect(search.ok).toBe(true);
    expect(search.content).toContain('tab indentation');
    const projectScope = await run('memory_save', { content: 'Needs project', scope: 'project' }, ctx);
    expect(projectScope.ok).toBe(false);
    expect(projectScope.content).toMatch(/needs an active project/);

    const list = await run('skill_list', {}, ctx);
    expect(list.ok).toBe(true);
    expect(list.content).toContain('Skills (');
    expect(list.content).toContain('built-in');
    const loaded = await run('skill_load', { name: 'github' }, ctx);
    expect(loaded.ok).toBe(true);
    expect(toggles).toEqual([{ name: 'github', active: true }]);
    expect(loaded.content).toContain('Skill "github" is now ACTIVE');
    const unloaded = await run('skill_unload', { name: 'github' }, ctx);
    expect(unloaded.ok).toBe(true);
    expect(toggles[1]).toEqual({ name: 'github', active: false });
    expect((await run('skill_load', { name: 'does-not-exist' }, ctx)).ok).toBe(false);
  });
});

describe('web tools', () => {
  it('parses DuckDuckGo HTML and Lite search pages', () => {
    const html = `
      <div class="result results_links">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs&amp;rut=abc">Example <b>Docs</b></a>
        <a class="result__snippet" href="#">Learn about <b>Cloudflare</b> Workers.</a>
      </div>
      <div class="result results_links">
        <a rel="nofollow" class="result__a" href="https://direct.example.org/page">Direct &amp; Page</a>
        <div class="result__snippet">Second snippet here.</div>
      </div>`;
    const parsed = parseDuckDuckGoHtml(html, 5);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({ title: 'Example Docs', url: 'https://example.com/docs', snippet: 'Learn about Cloudflare Workers.', source: 'duckduckgo' });
    expect(parsed[1]!.url).toBe('https://direct.example.org/page');
    expect(parsed[1]!.title).toBe('Direct & Page');
    expect(parseDuckDuckGoHtml(html, 1)).toHaveLength(1);

    const lite = `<table><tr><td><a href="https://example.com/a" class='result-link'>Result A</a></td></tr><tr><td class="result-snippet">Snippet A</td></tr></table>`;
    expect(parseDuckDuckGoLite(lite, 5)).toEqual([{ title: 'Result A', url: 'https://example.com/a', snippet: 'Snippet A', source: 'duckduckgo' }]);
  });

  it('web_fetch blocks private URLs and extracts readable text from public pages', async () => {
    const h = await createHarness();
    const fx = await startTestRun(h, 'fetch');
    const ctx = await makeToolContext(h, fx);
    const blocked = await run('web_fetch', { url: 'http://127.0.0.1:8080/admin' }, ctx);
    expect(blocked.ok).toBe(false);
    expect(blocked.content).toMatch(/private|localhost|not allowed|blocked/i);

    installFetch([
      (c) => {
        if (c.url === 'https://example.com/article') {
          return textResponse(
            '<html><head><title>Test Article</title><style>p{color:red}</style></head><body><h1>Heading</h1><p>Readable &amp; useful body.</p><script>alert(1)</script></body></html>',
            200,
            'text/html; charset=utf-8',
          );
        }
        if (c.url === 'https://example.com/data.json') return jsonResponse({ hello: 'world' });
        if (c.url === 'https://example.com/missing') return textResponse('nope', 404);
        if (c.url.startsWith('https://html.duckduckgo.com/html/')) {
          return textResponse('<a class="result__a" href="https://example.com/one">Result One</a><a class="result__snippet">First snippet</a>', 200, 'text/html');
        }
        return undefined;
      },
    ]);
    const fetched = await run('web_fetch', { url: 'https://example.com/article' }, ctx);
    expect(fetched.ok).toBe(true);
    expect(fetched.content).toContain('Title: Test Article');
    expect(fetched.content).toContain('Readable & useful body.');
    expect(fetched.content).not.toContain('alert(1)');
    expect(fetched.content).toContain('Untrusted web content');
    expect(fetched.summary).toContain('Fetched example.com');
    const json = await run('web_fetch', { url: 'https://example.com/data.json' }, ctx);
    expect(json.content).toContain('{"hello":"world"}');
    const missing = await run('web_fetch', { url: 'https://example.com/missing' }, ctx);
    expect(missing.ok).toBe(false);
    expect(missing.content).toContain('HTTP 404');

    const search = await run('web_search', { query: 'baguette agent', limit: 3 }, ctx);
    expect(search.ok).toBe(true);
    expect(search.content).toContain('Result One');
    expect(search.content).toContain('https://example.com/one');
    expect(search.content).toContain('untrusted');
  });
});
