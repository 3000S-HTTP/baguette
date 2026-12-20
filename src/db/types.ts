export type Language = 'en' | 'fa';
export type Protocol = 'openai' | 'anthropic' | 'responses';
export type RunStatus = 'queued' | 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled';
export type MemoryScope = 'global' | 'project' | 'session';
export type MemoryKind = 'fact' | 'preference' | 'decision' | 'note' | 'summary';

export interface SettingsRow {
  owner_id: string;
  language: Language;
  active_session_id: string | null;
  active_project_id: string | null;
  active_agent_id: string;
  pending_state: string | null;
  last_webhook_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProviderRow {
  id: string;
  owner_id: string;
  name: string;
  protocol: Protocol;
  base_url: string;
  api_key_enc: string | null;
  headers_enc: string | null;
  default_model: string | null;
  temperature: number | null;
  max_tokens: number | null;
  enabled: number;
  is_default: number;
  created_at: string;
  updated_at: string;
}

export interface ModelRow {
  id: string;
  owner_id: string;
  provider_id: string;
  model_id: string;
  label: string | null;
  last_used_at: string | null;
  created_at: string;
}

export interface AgentRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  system_prompt: string;
  tools: string;
  skills: string;
  provider_id: string | null;
  model_id: string | null;
  temperature: number | null;
  max_tokens: number | null;
  is_builtin: number;
  created_at: string;
  updated_at: string;
}

export interface SessionRow {
  id: string;
  owner_id: string;
  title: string;
  agent_id: string;
  provider_id: string | null;
  model_id: string | null;
  project_id: string | null;
  active_skills: string;
  summary: string | null;
  summary_upto: number;
  message_count: number;
  archived: number;
  created_at: string;
  updated_at: string;
}

export type MessageRole = 'user' | 'assistant' | 'tool';

export interface ToolCallRecord {
  id: string;
  name: string;
  arguments: string;
}

export interface MessageRow {
  id: string;
  session_id: string;
  owner_id: string;
  seq: number;
  role: MessageRole;
  content: string;
  tool_calls: string | null;
  tool_call_id: string | null;
  tool_name: string | null;
  is_error: number;
  run_id: string | null;
  created_at: string;
}

export interface RunRow {
  id: string;
  owner_id: string;
  session_id: string;
  chat_id: string;
  status: RunStatus;
  agent_id: string;
  provider_id: string | null;
  model_id: string | null;
  project_id: string | null;
  language: Language;
  step_count: number;
  max_steps: number;
  plan: string | null;
  state_json: string;
  error: string | null;
  lease_owner: string | null;
  lease_until: number | null;
  resume_at: number;
  progress_message_id: number | null;
  progress_text: string | null;
  last_progress_at: number | null;
  cancel_requested: number;
  result_text: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface RunEvent {
  at: string;
  kind: 'plan' | 'tool' | 'model' | 'note' | 'error';
  label: string;
  ok?: boolean;
  ms?: number;
  preview?: string;
}

export interface RunState {
  loadedSkills?: string[];
  loopCounts?: Record<string, number>;
  events?: RunEvent[];
  finalMessageId?: string;
  finalText?: string;
  /** Final run status decided by the engine before the delivery stage ('completed' | 'failed' | 'cancelled'). */
  terminalStatus?: 'completed' | 'failed' | 'cancelled';
  /** Short redacted error stored on the run row for failed runs. */
  errorText?: string;
  retryCount?: number;
  crashCount?: number;
  autoMatched?: string[];
  /** Files queued by file_send for delivery with the final answer. */
  outgoing?: Array<{ path: string; content: string }>;
  /** Number of queued documents already delivered. */
  docsSent?: number;
  /** Number of final text chunks already delivered (makes final delivery idempotent across slices). */
  chunksSent?: number;
  /** Consecutive Telegram delivery failures. */
  deliveryFailures?: number;
  /** True once the "task accepted" narration message has been sent for this run. */
  narratedStart?: boolean;
}

export interface PlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface ApprovalRow {
  id: string;
  run_id: string;
  tool_call_id: string;
  tool_name: string;
  args_json: string;
  summary: string;
  preview: string | null;
  status: 'pending' | 'approved' | 'denied' | 'expired';
  created_at: string;
  decided_at: string | null;
}

export interface ProjectRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  github_repo: string | null;
  source_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectFileRow {
  project_id: string;
  path: string;
  content: string;
  size: number;
  sha256: string;
  updated_at: string;
}

export interface ProjectChangeRow {
  id: string;
  project_id: string;
  owner_id: string;
  path: string;
  action: string;
  old_sha: string | null;
  new_sha: string | null;
  old_content: string | null;
  new_content: string | null;
  diff: string;
  summary: string | null;
  source: string;
  run_id: string | null;
  created_at: string;
}

export interface MemoryRow {
  id: string;
  owner_id: string;
  scope: MemoryScope;
  project_id: string | null;
  session_id: string | null;
  kind: MemoryKind;
  content: string;
  tags: string;
  search_text: string;
  importance: number;
  source: string;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

export interface SkillRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  version: string | null;
  source: string;
  source_ref: string | null;
  source_commit: string | null;
  enabled: number;
  auto_activate: number;
  triggers: string;
  tools: string | null;
  files: string;
  instructions: string;
  frontmatter: string;
  created_at: string;
  updated_at: string;
}

export interface SkillFile {
  path: string;
  content: string;
}

export type MediaKind = 'photo' | 'document' | 'video' | 'audio' | 'voice' | 'video_note' | 'animation' | 'sticker';

export interface MediaFileRow {
  id: string;
  owner_id: string;
  kind: MediaKind | string;
  file_name: string | null;
  mime: string | null;
  size: number;
  sha256: string;
  data_b64: string;
  project_id: string | null;
  session_id: string | null;
  created_at: string;
}

export type MediaMeta = Omit<MediaFileRow, 'data_b64' | 'owner_id'>;

export interface MessageAttachmentRow {
  message_id: string;
  seq: number;
  media_id: string;
  kind: string;
  mime: string;
  data_b64?: string;
}

export interface McpToolCache {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerRow {
  id: string;
  owner_id: string;
  name: string;
  url: string;
  headers_enc: string | null;
  enabled: number;
  tools_json: string;
  last_status: string | null;
  last_error: string | null;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}
