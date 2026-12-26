import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  globToRegExp,
  jurisdictionForProject,
  matchJurisdiction,
  parseJurisdiction,
} from '../src/jurisdiction.js';

const ctx = (project: string, repo: string) =>
  `{project: ${project}, repo: ${repo}, data_repo: O/data}`;
const idx = (entries: string) => `version: 1\nentries:\n${entries}`;

describe('jurisdiction index', () => {
  it('the checked-in jurisdiction.yaml is valid and covers only specage/* branches', () => {
    const entries = parseJurisdiction(
      readFileSync(resolve(__dirname, '../../../jurisdiction.yaml'), 'utf8'),
    );
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.branches).toEqual(['specage/*']);
      expect(e.context.repo).toBe(e.repo);
    }
  });

  it('matches repo + branch glob, first entry wins, case-insensitive repo', () => {
    const entries = parseJurisdiction(
      idx(
        `  - {repo: O/app, branches: ['specage/*'], context: ${ctx('app', 'O/app')}}\n` +
          `  - {repo: O/app, context: ${ctx('app', 'O/app')}, access: [{repo: O/data, scope: read}]}\n` +
          `  - {repo: O/lib, branches: ['feat/**'], context: ${ctx('lib', 'O/lib')}}\n`,
      ),
    );
    expect(matchJurisdiction(entries, { repo: 'o/APP', branch: 'specage/x' })?.branches).toEqual([
      'specage/*',
    ]);
    // the whole-repo entry covers issues (no branch) and other branches
    expect(matchJurisdiction(entries, { repo: 'O/app' })?.access).toEqual([
      { repo: 'O/data', scope: 'read' },
    ]);
    expect(matchJurisdiction(entries, { repo: 'O/lib', branch: 'feat/a/b' })).not.toBeNull();
    expect(matchJurisdiction(entries, { repo: 'O/lib', branch: 'main' })).toBeNull();
    expect(matchJurisdiction(entries, { repo: 'O/lib' })).toBeNull();
    expect(matchJurisdiction(entries, { repo: 'O/other', branch: 'specage/x' })).toBeNull();
    expect(jurisdictionForProject(entries, 'lib')?.repo).toBe('O/lib');
    expect(jurisdictionForProject(entries, 'nope')).toBeNull();
  });

  it('globs follow the-intern: * stays in a segment, ** crosses', () => {
    expect(globToRegExp('specage/*').test('specage/a')).toBe(true);
    expect(globToRegExp('specage/*').test('specage/a/b')).toBe(false);
    expect(globToRegExp('specage/**').test('specage/a/b')).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });

  it.each([
    ['not a map', '[]', /must be a map/],
    ['wrong version', 'version: 2\nentries: []', /version must be 1/],
    ['unknown top key', 'version: 1\nentries: []\nextra: 1', /unknown key 'extra'/],
    [
      'unknown entry key',
      idx(`  - {repo: O/a, context: ${ctx('a', 'O/a')}, x: 1}`),
      /unknown key 'x'/,
    ],
    ['bad repo', idx(`  - {repo: nope, context: ${ctx('a', 'nope')}}`), /owner\/repo required/],
    [
      'empty branches',
      idx(`  - {repo: O/a, branches: [], context: ${ctx('a', 'O/a')}}`),
      /branches/,
    ],
    ['missing context', idx('  - {repo: O/a}'), /context: must be a map/],
    [
      'context.repo mismatch',
      idx(`  - {repo: O/a, context: ${ctx('a', 'O/b')}}`),
      /must equal repo/,
    ],
    [
      'data repo = code repo',
      idx('  - {repo: O/a, context: {project: a, repo: O/a, data_repo: O/a}}'),
      /not be the code repo/,
    ],
    ['bad project', idx(`  - {repo: O/a, context: ${ctx('"a b"', 'O/a')}}`), /project/],
    [
      'project on two repos',
      idx(
        `  - {repo: O/a, context: ${ctx('a', 'O/a')}}\n  - {repo: O/b, context: ${ctx('a', 'O/b')}}`,
      ),
      /already mapped/,
    ],
    [
      'bad scope',
      idx(`  - {repo: O/a, context: ${ctx('a', 'O/a')}, access: [{repo: O/d, scope: admin}]}`),
      /malformed/,
    ],
    [
      'oversized context',
      idx(
        `  - {repo: O/a, context: {project: a, repo: O/a, data_repo: O/d, pad: "${'x'.repeat(8001)}"}}`,
      ),
      /larger than 8000/,
    ],
  ])('rejects %s', (_n, text, err) => {
    expect(() => parseJurisdiction(text)).toThrow(err);
  });
});
