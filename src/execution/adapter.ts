import { KNOWN_TOOLS } from '../tools/names.js';

/**
 * Execution adapter interface.
 *
 * BAGUETTE runs on Cloudflare Workers Free, which offers JavaScript (V8 isolates)
 * with Web APIs but no shell, no Python interpreter, no native binaries and no
 * package manager. Instead of pretending, each capability is modelled as an
 * adapter that declares its own availability, limits and a callable entry point.
 * The agent can inspect the real state with the `env_capabilities` tool.
 */

export type CapabilityId =
  | 'native_js'
  | 'json_data'
  | 'static_analysis'
  | 'text_diff'
  | 'workspace_files'
  | 'github_rest'
  | 'web_research'
  | 'telegram_files'
  | 'python'
  | 'shell'
  | 'npm_install'
  | 'arbitrary_subprocess';

export type AdapterInfo = {
  id: CapabilityId;
  label: string;
  available: boolean;
  /** Short explanation when unavailable, or limits when available. */
  note: string;
  /** Tools implementing this capability (when available). */
  tools?: string[];
};

export interface ExecutionAdapter {
  readonly id: CapabilityId;
  readonly label: string;
  isAvailable(): boolean;
  describe(): AdapterInfo;
  /** Optional entry point. Unavailable adapters always refuse with a clear message. */
  invoke?(input: string): Promise<string>;
}

class StaticAdapter implements ExecutionAdapter {
  constructor(
    readonly id: CapabilityId,
    readonly label: string,
    private readonly note: string,
    private readonly tools: string[],
  ) {}
  isAvailable(): boolean {
    return true;
  }
  describe(): AdapterInfo {
    return { id: this.id, label: this.label, available: true, note: this.note, tools: this.tools };
  }
}

class UnavailableAdapter implements ExecutionAdapter {
  constructor(
    readonly id: CapabilityId,
    readonly label: string,
    private readonly reason: string,
  ) {}
  isAvailable(): boolean {
    return false;
  }
  describe(): AdapterInfo {
    return { id: this.id, label: this.label, available: false, note: this.reason };
  }
  async invoke(): Promise<string> {
    throw new Error(`${this.label} is unavailable: ${this.reason}`);
  }
}

export function getExecutionAdapters(): ExecutionAdapter[] {
  return [
    new StaticAdapter(
      'native_js',
      'Native JavaScript (safe operations)',
      'Runs inside the Worker isolate with the tool registry: arithmetic, JSON, regex, hashing/encoding, text and bounded diffs. No eval() of model code.',
      ['calc', 'json_query', 'json_format', 'regex_tool', 'text_codec', 'diff_text'],
    ),
    new StaticAdapter(
      'static_analysis',
      'JavaScript static analysis',
      'acorn parser: syntax validation and lightweight AST inspection. Code is never executed.',
      ['js_check'],
    ),
    new StaticAdapter(
      'workspace_files',
      'D1 project workspace',
      'Text files stored in D1: browse, read, write, exact-edit, unified patch, search, diffs and change history. 200 KB per file, 400 files / 4 MB per project.',
      ['project_list', 'project_create', 'project_open', 'file_list', 'file_read', 'file_write', 'file_edit', 'file_patch', 'file_delete', 'file_search', 'project_diff', 'project_changes', 'file_send'],
    ),
    new StaticAdapter(
      'github_rest',
      'GitHub REST API',
      'Public repositories work without authentication (60 requests/hour per IP). Writes and private repositories need a PAT saved in /settings; writes require approval.',
      ['github_repo_info', 'github_read_file', 'github_list_issues', 'github_import', 'github_create_issue', 'github_put_file'],
    ),
    new StaticAdapter('web_research', 'Web search & fetch', 'Free, no-key search (DuckDuckGo HTML with Wikipedia fallback) and safe public-URL fetching with SSRF guards.', ['web_search', 'web_fetch']),
    new StaticAdapter('telegram_files', 'Telegram file delivery', 'Queues text files from the workspace and sends them as Telegram documents with the final answer.', ['file_send']),
    new StaticAdapter('json_data', 'JSON & data utilities', 'Parse, format, query (JSONPath subset) and transform JSON deterministically.', ['json_format', 'json_query', 'text_codec']),
    new UnavailableAdapter('python', 'Python execution', 'Python is not installed in Cloudflare Workers Free. Python code can be written and reviewed as workspace files, but not executed here.'),
    new UnavailableAdapter('shell', 'Shell / terminal', 'Workers Free has no shell or OS process access.'),
    new UnavailableAdapter('npm_install', 'npm / package installation', 'There is no Node.js package manager in the Worker runtime.'),
    new UnavailableAdapter('arbitrary_subprocess', 'Arbitrary subprocess execution', 'No subprocesses can be spawned on Workers Free; unsafe eval/shell workarounds are intentionally not provided.'),
  ];
}

export function capabilitiesReport(limits: {
  maxSteps: number;
  sliceMs: number;
  subrequestBudget: number;
  tools: string[];
  unavailableTools?: string[];
}): string {
  const adapters = getExecutionAdapters();
  const lines: string[] = [];
  lines.push('Runtime: Cloudflare Workers Free + D1 Free (zero-cost, no R2, no paid services).');
  lines.push('Hard platform facts: 10 ms CPU per invocation, 50 subrequests per invocation (fetch + D1; a D1 batch counts as 1), no persistent filesystem, no shell, no Python, no npm.');
  lines.push(`Agent run limits: max ${limits.maxSteps} model steps, ~${Math.round(limits.sliceMs / 1000)} s work slice per invocation (resumable via cron), soft subrequest budget ${limits.subrequestBudget}.`);
  lines.push('');
  lines.push('Execution adapters:');
  for (const adapter of adapters) {
    const a = adapter.describe();
    lines.push(`- [${a.available ? 'available' : 'UNAVAILABLE'}] ${a.label}: ${a.note}${a.tools?.length ? ` Tools: ${a.tools.join(', ')}.` : ''}`);
  }
  lines.push('');
  lines.push(`Tools registered in total: ${KNOWN_TOOLS.size}.`);
  lines.push(`Tools enabled for this agent right now (${limits.tools.length}): ${limits.tools.join(', ') || '(none)'}.`);
  if (limits.unavailableTools?.length) {
    lines.push(`Disabled for this agent right now: ${limits.unavailableTools.join(', ')}.`);
  }
  lines.push('');
  lines.push('Honesty rule: never claim code was executed, tests passed or Python ran. Use js_check for JavaScript syntax only; give the owner exact local commands for anything requiring execution.');
  return lines.join('\n');
}
