/** Canonical tool names shared by profiles, skills and the registry. */
export const TOOL_NAMES = [
  // project workspace
  'project_list',
  'project_create',
  'project_open',
  'file_list',
  'file_read',
  'file_write',
  'file_edit',
  'file_patch',
  'file_delete',
  'file_search',
  'project_diff',
  'project_changes',
  'file_send',
  // web
  'web_search',
  'web_fetch',
  // github
  'github_repo_info',
  'github_read_file',
  'github_list_issues',
  'github_import',
  'github_create_issue',
  'github_put_file',
  // deterministic native operations
  'calc',
  'json_query',
  'json_format',
  'regex_tool',
  'text_codec',
  'js_check',
  'diff_text',
  // memory
  'memory_save',
  'memory_search',
  // skills
  'skill_list',
  'skill_load',
  'skill_unload',
  'skill_create',
  'skill_install_url',
  // MCP (Streamable HTTP client)
  'mcp_list',
  'mcp_call',
  'mcp_refresh',
  // orchestration / environment
  'update_plan',
  'env_capabilities',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const KNOWN_TOOLS: ReadonlySet<string> = new Set<string>(TOOL_NAMES);

/** Tools that stay available whenever the agent profile allows them, even under skill tool restrictions. */
export const SKILL_META_TOOLS: ReadonlySet<string> = new Set([
  'skill_list',
  'skill_load',
  'skill_unload',
  'skill_create',
  'skill_install_url',
  'mcp_list',
  'update_plan',
]);
