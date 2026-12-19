import type { ResolvedConfig } from '../env.js';
import type { Budget } from '../core/budget.js';
import { readBodyCapped } from '../core/http.js';
import { redact, safeErrorText } from '../core/redact.js';

/** GitHub REST client. Public reads work without a token; writes/private repos need a user PAT. */
export class GitHubError extends Error {
  constructor(
    message: string,
    public readonly status: number | null = null,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'GitHubError';
  }
}

export interface GitHubRepoInfo {
  owner: string;
  name: string;
  fullName: string;
  description: string | null;
  defaultBranch: string;
  private: boolean;
  htmlUrl: string;
  stars: number;
  forks: number;
  openIssues: number;
  language: string | null;
  updatedAt: string | null;
}

export interface GitHubTreeEntry {
  path: string;
  type: 'blob' | 'tree' | 'commit';
  size?: number;
  sha: string;
}

export interface GitHubIssueSummary {
  number: number;
  title: string;
  state: string;
  user: string;
  labels: string[];
  comments: number;
  createdAt: string;
  updatedAt: string;
  url: string;
  bodyPreview: string;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export class GitHubClient {
  constructor(
    private readonly cfg: ResolvedConfig,
    private readonly budget: Budget,
    private readonly token: string | null,
  ) {}

  get hasToken(): boolean {
    return Boolean(this.token);
  }

  private secrets(): Array<string | null | undefined> {
    return [this.token];
  }

  private async requestJson<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    this.budget.spend(1, 'github_api');
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'BAGUETTE-Agent/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(`${this.cfg.githubApiBase}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch (error) {
      throw new GitHubError(`GitHub request failed: ${safeErrorText(error, this.secrets())}`, null, true);
    }
    if (!response.ok) {
      let detail = '';
      try {
        const parsed = (await response.json()) as { message?: string };
        detail = typeof parsed?.message === 'string' ? redact(parsed.message, this.secrets()) : '';
      } catch {
        /* non-JSON error */
      }
      if (response.status === 404) throw new GitHubError(`GitHub resource not found (${path.split('?')[0]}).`, 404);
      if (response.status === 401) throw new GitHubError('GitHub rejected the saved token (bad credentials). Update it in /settings.', 401);
      if (response.status === 403 || response.status === 429) {
        const remaining = response.headers.get('x-ratelimit-remaining');
        if (remaining === '0' || response.status === 429) {
          throw new GitHubError(
            this.token
              ? 'GitHub API rate limit reached for the saved token. Try again later.'
              : 'GitHub API rate limit reached (unauthenticated requests allow 60 per hour). Try again later or add a GitHub token in /settings.',
            response.status,
            true,
          );
        }
        throw new GitHubError(`GitHub denied access${detail ? `: ${detail}` : ' (the saved token may lack permission).'}`, 403);
      }
      throw new GitHubError(
        `GitHub API error HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status,
        response.status >= 500,
      );
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new GitHubError('GitHub returned invalid JSON.', response.status, true);
    }
  }

  async getRepo(owner: string, repo: string): Promise<GitHubRepoInfo> {
    const data = await this.requestJson<any>('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    return {
      owner: String(data.owner?.login ?? owner),
      name: String(data.name ?? repo),
      fullName: String(data.full_name ?? `${owner}/${repo}`),
      description: typeof data.description === 'string' ? data.description : null,
      defaultBranch: String(data.default_branch ?? 'main'),
      private: Boolean(data.private),
      htmlUrl: String(data.html_url ?? `https://github.com/${owner}/${repo}`),
      stars: Number(data.stargazers_count ?? 0),
      forks: Number(data.forks_count ?? 0),
      openIssues: Number(data.open_issues_count ?? 0),
      language: typeof data.language === 'string' ? data.language : null,
      updatedAt: typeof data.updated_at === 'string' ? data.updated_at : null,
    };
  }

  async getCommitSha(owner: string, repo: string, ref: string): Promise<string> {
    const data = await this.requestJson<any>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    );
    if (typeof data?.sha !== 'string') throw new GitHubError('Could not resolve the requested Git ref.');
    return data.sha;
  }

  async getTree(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{ entries: GitHubTreeEntry[]; truncated: boolean }> {
    const data = await this.requestJson<any>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    );
    const entries: GitHubTreeEntry[] = Array.isArray(data?.tree)
      ? data.tree.map((e: any) => ({
          path: String(e.path ?? ''),
          type: e.type === 'tree' ? 'tree' : e.type === 'commit' ? 'commit' : 'blob',
          size: typeof e.size === 'number' ? e.size : undefined,
          sha: String(e.sha ?? ''),
        }))
      : [];
    return { entries, truncated: Boolean(data?.truncated) };
  }

  /** Downloads a raw text file. Returns null on 404. */
  async rawFile(owner: string, repo: string, ref: string, path: string): Promise<string | null> {
    this.budget.spend(1, 'github_raw');
    const encodedPath = path.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const url = `${this.cfg.githubRawBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${encodedPath}`;
    const headers: Record<string, string> = { 'User-Agent': 'BAGUETTE-Agent/1.0' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    } catch (error) {
      throw new GitHubError(`GitHub raw download failed: ${safeErrorText(error, this.secrets())}`, null, true);
    }
    if (response.status === 404) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      return null;
    }
    if (!response.ok) throw new GitHubError(`GitHub raw download returned HTTP ${response.status}.`, response.status, response.status >= 500);
    const { bytes } = await readBodyCapped(response, 400_000);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  /** Reads a text file via the REST contents API (works for private repos with a token). Returns null on 404. */
  async getContentFile(owner: string, repo: string, path: string, ref: string): Promise<string | null> {
    this.budget.spend(1, 'github_contents');
    const encodedPath = path.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const url = `${this.cfg.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.raw+json',
      'User-Agent': 'BAGUETTE-Agent/1.0',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let response: Response;
    try {
      response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    } catch (error) {
      throw new GitHubError(`GitHub file download failed: ${safeErrorText(error, this.secrets())}`, null, true);
    }
    if (response.status === 404) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      return null;
    }
    if (response.status === 403 || response.status === 429) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new GitHubError(
        this.token
          ? 'GitHub API rate limit or permission error while reading the file. Try again later.'
          : 'GitHub API rate limit reached (unauthenticated requests allow 60 per hour). Add a token in /settings or try again later.',
        response.status,
        true,
      );
    }
    if (!response.ok) throw new GitHubError(`GitHub returned HTTP ${response.status} while reading ${path}.`, response.status, response.status >= 500);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && !contentType.includes('raw')) {
      // Large files are returned as JSON metadata; report clearly instead of dumping base64.
      try {
        const parsed = (await response.json()) as any;
        if (typeof parsed?.content === 'string' && typeof parsed?.encoding === 'string') {
          if (parsed.encoding === 'base64' && Number(parsed.size ?? 0) <= 240_000) {
            const binary = atob(parsed.content.replace(/\n/g, ''));
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
          }
          return `(File too large to read: ${Number(parsed.size ?? 0)} bytes)`;
        }
      } catch {
        /* fall through */
      }
      return '(GitHub returned metadata instead of file content; path may be a directory.)';
    }
    const { bytes } = await readBodyCapped(response, 300_000);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }

  /** Downloads a gzip tarball snapshot (public via codeload, or with token through the API). */
  async downloadTarball(owner: string, repo: string, ref: string, maxBytes: number): Promise<Uint8Array> {
    this.budget.spend(1, 'github_tarball');
    const headers: Record<string, string> = { 'User-Agent': 'BAGUETTE-Agent/1.0' };
    let url: string;
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
      headers.Accept = 'application/vnd.github+json';
      url = `${this.cfg.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(ref)}`;
    } else {
      url = `${this.cfg.githubCodeloadBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${encodeURIComponent(ref)}`;
    }
    let response: Response;
    try {
      response = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw new GitHubError(`Repository download failed: ${safeErrorText(error, this.secrets())}`, null, true);
    }
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      if (response.status === 404) {
        throw new GitHubError('Repository, ref or subfolder not found (private repositories require a GitHub token in /settings).', 404);
      }
      throw new GitHubError(`Repository download returned HTTP ${response.status}.`, response.status, response.status >= 500 || response.status === 429);
    }
    const { bytes, truncated } = await readBodyCapped(response, maxBytes);
    if (truncated) {
      throw new GitHubError(
        `Repository archive is larger than the ${Math.round(maxBytes / 1024)} KB import limit. Import a specific subfolder path instead.`,
      );
    }
    return bytes;
  }

  async listIssues(owner: string, repo: string, state: 'open' | 'closed' | 'all', limit: number): Promise<GitHubIssueSummary[]> {
    const perPage = Math.min(Math.max(limit * 2, 5), 30);
    const data = await this.requestJson<any[]>(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${state}&per_page=${perPage}&sort=updated`,
    );
    const issues: GitHubIssueSummary[] = [];
    for (const item of Array.isArray(data) ? data : []) {
      if (item?.pull_request) continue;
      issues.push({
        number: Number(item.number),
        title: String(item.title ?? ''),
        state: String(item.state ?? ''),
        user: String(item.user?.login ?? 'unknown'),
        labels: Array.isArray(item.labels) ? item.labels.map((l: any) => String(l?.name ?? '')).filter(Boolean) : [],
        comments: Number(item.comments ?? 0),
        createdAt: String(item.created_at ?? ''),
        updatedAt: String(item.updated_at ?? ''),
        url: String(item.html_url ?? ''),
        bodyPreview: String(item.body ?? '').replace(/\s+/g, ' ').slice(0, 240),
      });
      if (issues.length >= limit) break;
    }
    return issues;
  }

  async createIssue(owner: string, repo: string, title: string, body: string): Promise<{ number: number; url: string }> {
    this.requireToken('Creating issues');
    const data = await this.requestJson<any>('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, {
      title,
      body,
    });
    return { number: Number(data.number), url: String(data.html_url ?? '') };
  }

  async putFile(
    owner: string,
    repo: string,
    path: string,
    content: string,
    message: string,
    branch?: string,
  ): Promise<{ url: string; commit: string }> {
    this.requireToken('Writing files');
    const encodedPath = path.split('/').map((seg) => encodeURIComponent(seg)).join('/');
    const refQuery = branch ? `?ref=${encodeURIComponent(branch)}` : '';
    let sha: string | undefined;
    this.budget.spend(1, 'github_api');
    const existing = await fetch(
      `${this.cfg.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${refQuery}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'BAGUETTE-Agent/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
          Authorization: `Bearer ${this.token}`,
        },
        signal: AbortSignal.timeout(20000),
      },
    );
    if (existing.ok) {
      try {
        const meta = (await existing.json()) as any;
        if (meta && typeof meta.sha === 'string') sha = meta.sha;
      } catch {
        /* ignore */
      }
    } else {
      try {
        await existing.body?.cancel();
      } catch {
        /* ignore */
      }
      if (existing.status !== 404) {
        throw new GitHubError(`Could not check the existing file on GitHub (HTTP ${existing.status}).`, existing.status);
      }
    }
    const payload: Record<string, unknown> = {
      message,
      content: utf8ToBase64(content),
    };
    if (sha) payload.sha = sha;
    if (branch) payload.branch = branch;
    const data = await this.requestJson<any>('PUT', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`, payload);
    return { url: String(data?.content?.html_url ?? ''), commit: String(data?.commit?.sha ?? '') };
  }

  private requireToken(action: string): void {
    if (!this.token) {
      throw new GitHubError(`${action} on GitHub requires a Personal Access Token. Ask the owner to add one in /settings.`, 401);
    }
  }
}
