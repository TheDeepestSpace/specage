import { createPrivateKey, createSign } from 'node:crypto';
import type { MergeFacts } from './setup.js';

/** Accepts PEM with real newlines, literal \n, collapsed spaces, or base64 of the PEM. */
export function normalizePem(raw: string): string {
  let k = raw.trim().replace(/^["']|["']$/g, '');
  if (!k.includes('-----BEGIN')) k = Buffer.from(k, 'base64').toString('utf8');
  k = k.replace(/\\n/g, '\n');
  const m = k.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
  if (!m) return k;
  const body = m[2].replace(/\s+/g, '');
  return `-----BEGIN ${m[1]}-----\n${body.match(/.{1,64}/g)!.join('\n')}\n-----END ${m[1]}-----\n`;
}

export class Conflict extends Error {}
export class NotFound extends Error {}
/** The App lacks a permission or access to a repo; the message says what to grant. */
export class PermissionError extends Error {}

export interface RepoInfo {
  full_name: string;
  private: boolean;
  default_branch: string;
}

export const specBranch = (project: string) => `specages/${project}/spec`;
export const trailBranch = (project: string) => `specages/${project}/trail`;

/** All git data lives in the one data repo the client is bound to. */
export interface GitHub {
  /** project names with a specages/<project>/spec branch in the data repo */
  listProjects(): Promise<string[]>;
  /** throws NotFound unless the specage App is installed on the data repo */
  assertInstalled(): Promise<void>;
  getFile(path: string, ref: string): Promise<string | null>;
  /** commit sha at a ref such as "heads/specages/x/spec" */
  getRef(ref: string): Promise<string | null>;
  /**
   * Commit one file to the project's trail branch on top of its current head (read inside the call).
   * Throws Conflict if the branch moved meanwhile, NotFound if the trail branch is missing.
   */
  commitTrail(
    project: string,
    o: { path: string; content: string; message: string },
  ): Promise<string>;
  /** last dispatched spec commit for a project (ref specage/dispatched/<project>), or null */
  getCursor(project: string): Promise<string | null>;
  /** repos the App installation can see (not limited to the data repo) */
  listInstallationRepos(): Promise<RepoInfo[]>;
  getRepo(repo: string): Promise<RepoInfo | null>;
  /** a project-repo file at a pinned commit sha, or null when absent/unreadable */
  getRepoFile(repo: string, path: string, sha: string): Promise<string | null>;
  /** auto-merge facts for a project repo's default branch; fields are null when unreadable */
  getMergeFacts(repo: string, branch: string): Promise<MergeFacts>;
  /**
   * PR numbers with a queued / in-progress workflow run on the repo, or null when unreadable
   * (e.g. the App lacks Actions read). One call per status; callers cache.
   */
  getActivePrs(repo: string): Promise<number[] | null>;
  /** creates missing labels on a project repo; throws PermissionError without Issues access */
  ensureLabels(repo: string, labels: string[]): Promise<void>;
  /** creates an orphan branch specages/<project>/<kind> with one commit; throws Conflict if it exists */
  createOrphanBranch(
    project: string,
    kind: 'spec' | 'trail',
    files: Record<string, string>,
    message: string,
  ): Promise<string>;
  /**
   * Fire the-intern's dispatcher workflow with one `dispatch` JSON (generic dispatch_agent). Needs
   * Actions: write on the intern repo. Throws PermissionError when the App lacks it.
   */
  dispatchAgent(
    internRepo: string,
    workflow: string,
    dispatch: Record<string, unknown>,
  ): Promise<void>;
  /** non-force commit onto the project's spec branch; throws Conflict if the branch moved */
  commitSpec(
    project: string,
    o: {
      path: string;
      content: string;
      message: string;
      parentSha: string;
    },
  ): Promise<string>;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const SEG = '[\\w.-]+';
/** The complete set of GitHub operations the server may perform. Anything else is refused. */
export const ALLOWED: { method: string; auth: 'jwt' | 'install'; re: RegExp }[] = [
  { method: 'GET', auth: 'jwt', re: new RegExp(`^/repos/${SEG}/${SEG}/installation$`) },
  { method: 'POST', auth: 'jwt', re: /^\/app\/installations\/\d+\/access_tokens$/ },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/contents/[^?]+\\?ref=[^&]+$`),
  },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/git/ref/(heads|tags|specage/dispatched)/[^?]+$`),
  },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/git/blobs/[0-9a-f]{40}$`),
  },
  { method: 'GET', auth: 'install', re: /^\/installation\/repositories\?per_page=\d+$/ },
  { method: 'GET', auth: 'install', re: new RegExp(`^/repos/${SEG}/${SEG}$`) },
  { method: 'POST', auth: 'install', re: new RegExp(`^/repos/${SEG}/${SEG}/labels$`) },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/branches/[^?]+/protection/required_status_checks$`),
  },
  { method: 'GET', auth: 'install', re: new RegExp(`^/repos/${SEG}/${SEG}/rules/branches/[^?]+$`) },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/git/matching-refs/heads/specages/$`),
  },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(
      `^/repos/${SEG}/${SEG}/actions/runs\\?status=(queued|in_progress)&per_page=\\d+$`,
    ),
  },
  {
    method: 'GET',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/git/commits/[0-9a-f]{40}$`),
  },
  {
    method: 'POST',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/git/(blobs|trees|commits)$`),
  },
  {
    method: 'PATCH',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/git/refs/heads/specages/${SEG}/(spec|trail)$`),
  },
  { method: 'POST', auth: 'install', re: new RegExp(`^/repos/${SEG}/${SEG}/git/refs$`) },
  {
    method: 'POST',
    auth: 'install',
    re: new RegExp(`^/repos/${SEG}/${SEG}/actions/workflows/[\\w.-]+\\.ya?ml/dispatches$`),
  },
  { method: 'PUT', auth: 'install', re: new RegExp(`^/repos/${SEG}/${SEG}/contents/README\\.md$`) },
];

export class RealGitHub implements GitHub {
  private tokens = new Map<string, { token: string; exp: number }>();
  constructor(
    private o: {
      /** owner/repo of the data repo */
      dataRepo: string;
      appId?: string;
      privateKey?: string;
      devToken?: string;
      fetch?: Fetch;
      now?: () => number;
    },
  ) {}
  private f: Fetch = (u, i) => (this.o.fetch ?? fetch)(u, i);
  private now = () => (this.o.now ?? Date.now)();
  private get repo() {
    return this.o.dataRepo.split('/')[1];
  }

  private jwt(): string {
    const b64 = (x: object) => Buffer.from(JSON.stringify(x)).toString('base64url');
    const t = Math.floor(this.now() / 1000);
    const data = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat: t - 30, exp: t + 540, iss: this.o.appId })}`;
    const sig = createSign('RSA-SHA256')
      .update(data)
      .sign(createPrivateKey(normalizePem(this.o.privateKey!)))
      .toString('base64url');
    return `${data}.${sig}`;
  }

  private async req(
    method: string,
    path: string,
    auth: { kind: 'jwt' } | { kind: 'install'; token: string },
    body?: unknown,
  ): Promise<Response> {
    const rule = ALLOWED.find(
      (r) =>
        r.method === method &&
        r.re.test(path) &&
        r.auth === (auth.kind === 'jwt' ? 'jwt' : 'install'),
    );
    if (!rule) throw new Error(`GitHub operation not allowlisted: ${method} ${path}`);
    const token = this.o.devToken ?? (auth.kind === 'jwt' ? this.jwt() : auth.token);
    return this.f(`https://api.github.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'specage-server',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  private async installationId(): Promise<number> {
    if (this.o.devToken) return 0;
    const r = await this.req('GET', `/repos/${this.o.dataRepo}/installation`, { kind: 'jwt' });
    if (r.status === 404) throw new NotFound('specage App is not installed on the data repo');
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return ((await r.json()) as any).id;
  }

  /** 1 h installation token limited to the data repo; cached until 5 minutes before expiry. Never leaves the server. */
  private async repoToken(perm: 'write' | 'read' = 'write'): Promise<string> {
    if (this.o.devToken) return this.o.devToken;
    const c = this.tokens.get(perm);
    if (c && c.exp - 5 * 60_000 > this.now()) return c.token;
    const id = await this.installationId();
    const r = await this.req(
      'POST',
      `/app/installations/${id}/access_tokens`,
      { kind: 'jwt' },
      { repositories: [this.repo], permissions: { contents: perm } },
    );
    if (!r.ok) throw new Error(`GitHub token mint failed: ${r.status}`);
    const j = (await r.json()) as any;
    this.tokens.set(perm, { token: j.token, exp: Date.parse(j.expires_at) });
    return j.token;
  }

  /**
   * Token for project repos: Issues write + metadata read across the installation (not the data repo's
   * contents). Fails with PermissionError when the App was not granted Issues access.
   */
  private async wideToken(): Promise<string> {
    if (this.o.devToken) return this.o.devToken;
    const c = this.tokens.get('wide');
    if (c && c.exp - 5 * 60_000 > this.now()) return c.token;
    const id = await this.installationId();
    const r = await this.req(
      'POST',
      `/app/installations/${id}/access_tokens`,
      { kind: 'jwt' },
      { permissions: { issues: 'write', metadata: 'read' } },
    );
    if (r.status === 422 || r.status === 403)
      throw new PermissionError(
        'specage App needs "Issues: read & write" (and Metadata: read) to be granted on the installation',
      );
    if (!r.ok) throw new Error(`GitHub token mint failed: ${r.status}`);
    const j = (await r.json()) as any;
    this.tokens.set('wide', { token: j.token, exp: Date.parse(j.expires_at) });
    return j.token;
  }

  /**
   * Read-only token for repo settings and branch protection (Administration: read). Falls back to the
   * wide token when the App was not granted it; protection then reads as unverified.
   */
  private async adminReadToken(): Promise<string> {
    if (this.o.devToken) return this.o.devToken;
    const c = this.tokens.get('admin');
    if (c && c.exp - 5 * 60_000 > this.now()) return c.token;
    const id = await this.installationId();
    const r = await this.req(
      'POST',
      `/app/installations/${id}/access_tokens`,
      { kind: 'jwt' },
      { permissions: { administration: 'read', metadata: 'read' } },
    );
    if (r.status === 422 || r.status === 403) return this.wideToken();
    if (!r.ok) throw new Error(`GitHub token mint failed: ${r.status}`);
    const j = (await r.json()) as any;
    this.tokens.set('admin', { token: j.token, exp: Date.parse(j.expires_at) });
    return j.token;
  }

  /** Actions write on the intern repo only (dispatches the-intern's workflow). */
  private async internToken(internRepo: string): Promise<string> {
    if (this.o.devToken) return this.o.devToken;
    const key = `intern:${internRepo}`;
    const c = this.tokens.get(key);
    if (c && c.exp - 5 * 60_000 > this.now()) return c.token;
    const id = await this.installationId();
    const r = await this.req(
      'POST',
      `/app/installations/${id}/access_tokens`,
      { kind: 'jwt' },
      { repositories: [internRepo.split('/')[1]], permissions: { actions: 'write' } },
    );
    if (r.status === 422 || r.status === 403)
      throw new PermissionError(
        `specage App needs "Actions: read & write" on ${internRepo} to dispatch the planner`,
      );
    if (!r.ok) throw new Error(`GitHub token mint failed: ${r.status}`);
    const j = (await r.json()) as any;
    this.tokens.set(key, { token: j.token, exp: Date.parse(j.expires_at) });
    return j.token;
  }

  async dispatchAgent(internRepo: string, workflow: string, dispatch: Record<string, unknown>) {
    const r = await this.req(
      'POST',
      `/repos/${internRepo}/actions/workflows/${workflow}/dispatches`,
      { kind: 'install', token: await this.internToken(internRepo) },
      { ref: 'main', inputs: { dispatch: JSON.stringify(dispatch) } },
    );
    if (r.status === 403 || r.status === 404)
      throw new PermissionError(`dispatch to ${internRepo} refused (${r.status})`);
    if (!r.ok) throw new Error(`GitHub dispatch failed: ${r.status}`);
  }

  private async wideReq(method: string, path: string, body?: unknown) {
    return this.req(method, path, { kind: 'install', token: await this.wideToken() }, body);
  }

  private async repoReq(method: string, sub: string, body?: unknown) {
    const token = await this.repoToken();
    return this.req(method, `/repos/${this.o.dataRepo}${sub}`, { kind: 'install', token }, body);
  }

  async assertInstalled() {
    await this.installationId();
  }

  async listProjects(): Promise<string[]> {
    const r = await this.repoReq('GET', '/git/matching-refs/heads/specages/');
    if (r.status === 409) return []; // empty repo: no commits/refs yet
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return ((await r.json()) as any[])
      .map((x) => /^refs\/heads\/specages\/(.+)\/spec$/.exec(x.ref)?.[1])
      .filter((p): p is string => !!p)
      .sort();
  }

  async getFile(path: string, ref: string): Promise<string | null> {
    const r = await this.repoReq(
      'GET',
      `/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
    );
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const j = (await r.json()) as any;
    return this.decodeContent(j, (sha) => this.repoReq('GET', `/git/blobs/${sha}`));
  }

  /**
   * Decode a contents-API file response. For files over 1 MB the contents API answers with
   * `encoding: "none"` and empty `content` — silently treating that as an empty file loses the
   * data (e.g. a comments.yaml past 1 MB read as "no threads"), so fetch the git blob instead
   * (works up to 100 MB).
   */
  private async decodeContent(
    j: { content: string; encoding?: string; sha: string },
    blob: (sha: string) => Promise<Response>,
  ): Promise<string> {
    if (j.encoding !== 'none') return Buffer.from(j.content, 'base64').toString('utf8');
    const r = await blob(j.sha);
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return Buffer.from(((await r.json()) as any).content, 'base64').toString('utf8');
  }

  async getRef(ref: string): Promise<string | null> {
    const r = await this.repoReq('GET', `/git/ref/${ref}`);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const j = (await r.json()) as any;
    return j.object.sha;
  }

  async getCursor(project: string) {
    return this.getRef(`specage/dispatched/${project}`);
  }

  async listInstallationRepos(): Promise<RepoInfo[]> {
    const r = await this.wideReq('GET', '/installation/repositories?per_page=100');
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return ((await r.json()) as any).repositories.map((x: any) => ({
      full_name: x.full_name,
      private: !!x.private,
      default_branch: x.default_branch,
    }));
  }

  async getRepo(repo: string): Promise<RepoInfo | null> {
    const r = await this.wideReq('GET', `/repos/${repo}`);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const x = (await r.json()) as any;
    return { full_name: x.full_name, private: !!x.private, default_branch: x.default_branch };
  }

  async getRepoFile(repo: string, path: string, sha: string): Promise<string | null> {
    const r = await this.wideReq(
      'GET',
      `/repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(sha)}`,
    );
    if (r.status === 404 || r.status === 403) return null;
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    const j = (await r.json()) as any;
    if (typeof j.content !== 'string') return null;
    return this.decodeContent(j, (s) => this.wideReq('GET', `/repos/${repo}/git/blobs/${s}`));
  }

  async getMergeFacts(repo: string, branch: string): Promise<MergeFacts> {
    const token = await this.adminReadToken();
    const get = (path: string) => this.req('GET', path, { kind: 'install', token });
    const out: MergeFacts = { allow_auto_merge: null, required_checks: null };
    const rr = await get(`/repos/${repo}`);
    if (rr.ok) {
      const v = ((await rr.json()) as any).allow_auto_merge;
      if (typeof v === 'boolean') out.allow_auto_merge = v;
    }
    const b = encodeURIComponent(branch);
    const names: string[] = [];
    let known = 0;
    const pr = await get(`/repos/${repo}/branches/${b}/protection/required_status_checks`);
    if (pr.ok) {
      known++;
      const j = (await pr.json()) as any;
      names.push(...(j.contexts ?? []), ...(j.checks ?? []).map((x: any) => x.context));
    } else if (
      pr.status === 404 &&
      /not protected/i.test(((await pr.json().catch(() => ({}))) as any).message ?? '')
    ) {
      known++; // no classic protection on this branch
    }
    const ru = await get(`/repos/${repo}/rules/branches/${b}`);
    if (ru.ok) {
      known++;
      for (const x of (await ru.json()) as any[])
        if (x.type === 'required_status_checks')
          names.push(...(x.parameters?.required_status_checks ?? []).map((c: any) => c.context));
    }
    if (known > 0) out.required_checks = names;
    if (known === 1) out.partial = true;
    return out;
  }

  async getActivePrs(repo: string): Promise<number[] | null> {
    const token = await this.adminReadToken();
    const prs = new Set<number>();
    for (const status of ['queued', 'in_progress']) {
      const r = await this.req('GET', `/repos/${repo}/actions/runs?status=${status}&per_page=100`, {
        kind: 'install',
        token,
      });
      if (!r.ok) return null;
      for (const run of ((await r.json()) as any).workflow_runs ?? [])
        for (const pr of run.pull_requests ?? []) prs.add(pr.number);
    }
    return [...prs];
  }

  async ensureLabels(repo: string, labels: string[]) {
    for (const name of labels) {
      const r = await this.wideReq('POST', `/repos/${repo}/labels`, { name, color: '5319e7' });
      if (r.status === 422) continue; // already exists
      if (r.status === 403 || r.status === 404)
        throw new PermissionError(`specage App cannot write labels on ${repo}: grant Issues write`);
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
    }
  }

  async createOrphanBranch(
    project: string,
    kind: 'spec' | 'trail',
    files: Record<string, string>,
    message: string,
  ) {
    const branch = kind === 'spec' ? specBranch(project) : trailBranch(project);
    if (await this.getRef(`heads/${branch}`)) throw new Conflict('branch exists');
    const must = async (r: Response) => {
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      return (await r.json()) as any;
    };
    // git data API refuses an empty repo (409); seed it with a README commit via the contents API
    const probe = await this.repoReq('POST', '/git/blobs', { content: '', encoding: 'utf-8' });
    if (probe.status === 409) {
      await must(
        await this.repoReq('PUT', '/contents/README.md', {
          message: 'Initialise specage data repo',
          content: Buffer.from('# specage data\n').toString('base64'),
        }),
      );
    }
    const tree: { path: string; mode: string; type: string; sha: string }[] = [];
    for (const [path, content] of Object.entries(files)) {
      const blob = await must(
        await this.repoReq('POST', '/git/blobs', { content, encoding: 'utf-8' }),
      );
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const t = await must(await this.repoReq('POST', '/git/trees', { tree }));
    const commit = await must(
      await this.repoReq('POST', '/git/commits', {
        message,
        tree: t.sha,
        parents: [],
      }),
    );
    const u = await this.repoReq('POST', '/git/refs', {
      ref: `refs/heads/${branch}`,
      sha: commit.sha,
    });
    if (u.status === 422) throw new Conflict('branch exists');
    await must(u);
    return commit.sha as string;
  }

  async commitSpec(
    project: string,
    o: {
      path: string;
      content: string;
      message: string;
      parentSha: string;
    },
  ) {
    return this.commitOn(specBranch(project), o);
  }

  async commitTrail(project: string, o: { path: string; content: string; message: string }) {
    const parentSha = await this.getRef(`heads/${trailBranch(project)}`);
    if (!parentSha) throw new NotFound('trail branch');
    return this.commitOn(trailBranch(project), { ...o, parentSha });
  }

  private async commitOn(
    branch: string,
    o: { path: string; content: string; message: string; parentSha: string },
  ) {
    const must = async (r: Response) => {
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      return (await r.json()) as any;
    };
    const parent = await must(await this.repoReq('GET', `/git/commits/${o.parentSha}`));
    const blob = await must(
      await this.repoReq('POST', '/git/blobs', { content: o.content, encoding: 'utf-8' }),
    );
    const tree = await must(
      await this.repoReq('POST', '/git/trees', {
        base_tree: parent.tree.sha,
        tree: [{ path: o.path, mode: '100644', type: 'blob', sha: blob.sha }],
      }),
    );
    const commit = await must(
      await this.repoReq('POST', '/git/commits', {
        message: o.message,
        tree: tree.sha,
        parents: [o.parentSha],
      }),
    );
    const u = await this.repoReq('PATCH', `/git/refs/heads/${branch}`, {
      sha: commit.sha,
      force: false,
    });
    if (u.status === 422) throw new Conflict('spec moved');
    await must(u);
    return commit.sha as string;
  }
}
