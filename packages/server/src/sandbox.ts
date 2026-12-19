// Sandbox for e2e: a real local git data repo (bare, temp dir) behind the FakeGitHub API, plus a
// fixture project code repo. External flows (the-intern dispatch, Actions callbacks) stay mocked
// and are recorded on `dispatches`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FakeGitHub } from './fake-github.js';
import { specBranch, trailBranch } from './github.js';

const ENV = {
  GIT_AUTHOR_NAME: 'specage-sandbox',
  GIT_AUTHOR_EMAIL: 'sandbox@specage.invalid',
  GIT_COMMITTER_NAME: 'specage-sandbox',
  GIT_COMMITTER_EMAIL: 'sandbox@specage.invalid',
};
function git(args: string[], opts: { cwd?: string; gitDir?: string; input?: string } = {}) {
  return execFileSync('git', args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    env: { ...process.env, ...ENV, ...(opts.gitDir ? { GIT_DIR: opts.gitDir } : {}) },
  }).trim();
}

/** Sandbox project code repo: a tiny real git repo the e2e flows treat as the project's repo. */
export function createSandboxCodeRepo(dir = mkdtempSync(join(tmpdir(), 'specage-code-'))): string {
  git(['init', '-q', '-b', 'main', dir]);
  writeFileSync(join(dir, 'README.md'), '# sandbox project\n');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/Weapon.h'), 'struct Weapon { int mag; };\n');
  git(['add', '-A'], { cwd: dir });
  git(['commit', '-q', '-m', 'init sandbox project'], { cwd: dir });
  return dir;
}

/** FakeGitHub whose spec/trail commits are also written to a real bare git repo (the data repo). */
export class GitSandboxGitHub extends FakeGitHub {
  readonly dataRepo: string;
  readonly codeRepo: string;
  constructor(root = mkdtempSync(join(tmpdir(), 'specage-sandbox-'))) {
    super();
    this.dataRepo = join(root, 'data.git');
    this.codeRepo = createSandboxCodeRepo(join(root, 'code'));
    git(['init', '-q', '--bare', '-b', 'main', this.dataRepo]);
    this.mirror(specBranch('r'), 'seed spec');
    this.mirror(trailBranch('r'), 'seed trail');
  }
  /** write the fake's current files for a branch as one commit on top of the branch in the real repo */
  mirror(branch: string, message: string): string {
    const files: Record<string, string> = {};
    if (branch === specBranch('r')) files['r.specage'] = this.head().spec;
    const prefix = `${branch}:`;
    for (const [k, v] of Object.entries(this.files))
      if (k.startsWith(prefix)) files[k.slice(prefix.length)] = v;
    const idx = join(dirname(this.dataRepo), `index-${Date.now()}-${Math.random()}`);
    const run = (a: string[], input?: string) => {
      return execFileSync('git', a, {
        input,
        encoding: 'utf8',
        env: { ...process.env, ...ENV, GIT_DIR: this.dataRepo, GIT_INDEX_FILE: idx },
      }).trim();
    };
    for (const [p, c] of Object.entries(files)) {
      const blob = run(['hash-object', '-w', '--stdin'], c);
      run(['update-index', '--add', '--cacheinfo', `100644,${blob},${p}`]);
    }
    const tree = run(['write-tree']);
    let parent: string[] = [];
    try {
      parent = [
        '-p',
        git(['rev-parse', '--verify', `refs/heads/${branch}`], { gitDir: this.dataRepo }),
      ];
    } catch {
      /* first commit on the branch */
    }
    const sha = run(['commit-tree', tree, ...parent, '-m', message]);
    git(['update-ref', `refs/heads/${branch}`, sha], { gitDir: this.dataRepo });
    return sha;
  }
  override async commitSpec(
    p: string,
    o: { path?: string; content: string; parentSha: string; message: string },
  ) {
    const r = await super.commitSpec(p, o);
    this.mirror(specBranch('r'), o.message);
    return r;
  }
  override async commitTrail(p: string, o: { path: string; content: string; message: string }) {
    const r = await super.commitTrail(p, o);
    this.mirror(trailBranch('r'), o.message);
    return r;
  }
  /** `git log` on a branch of the sandbox data repo (subjects, newest first) */
  log(branch: string): string[] {
    return git(['log', '--format=%s', `refs/heads/${branch}`], { gitDir: this.dataRepo })
      .split('\n')
      .filter(Boolean);
  }
}
