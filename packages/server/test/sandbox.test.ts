import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitSandboxGitHub } from '../src/sandbox.js';

describe('git sandbox', () => {
  it('records app commits in a real git data repo and a real code repo', async () => {
    const gh = new GitSandboxGitHub(mkdtempSync(join(tmpdir(), 'sbx-test-')));
    const head = gh.head().sha;
    await gh.commitSpec('r', { content: 'New @a.b;\n', parentSha: head, message: 'spec: a.b' });
    await gh.commitTrail('r', { path: 'questions.yaml', content: '[]\n', message: 'questions: x' });
    expect(gh.log('specages/r/spec')).toEqual(['spec: a.b', 'seed spec']);
    expect(gh.log('specages/r/trail')).toEqual(['questions: x', 'seed trail']);
    const show = (ref: string) =>
      execFileSync('git', ['--git-dir', gh.dataRepo, 'show', ref], { encoding: 'utf8' });
    expect(show('refs/heads/specages/r/spec:r.specage')).toBe('New @a.b;\n');
    expect(show('refs/heads/specages/r/trail:questions.yaml')).toBe('[]\n');
    expect(
      execFileSync('git', ['-C', gh.codeRepo, 'log', '--format=%s'], { encoding: 'utf8' }),
    ).toContain('init sandbox');
    await gh.dispatchAgent('i', 'w', { k: 1 });
    expect(gh.dispatches).toHaveLength(1);
  });
});
