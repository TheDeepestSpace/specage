import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without types
import { isApproved, sweepable, APPROVER } from '../../../scripts/approval.mjs';

const r = (
  body: string,
  commit_id: string,
  t: number,
  login = 'the-intern-bot[bot]',
  type = 'Bot',
) => ({
  user: { login, type },
  body,
  commit_id,
  submitted_at: new Date(t * 1000).toISOString(),
});

describe('isApproved', () => {
  it('accepts latest bot APPROVE at head', () => {
    expect(isApproved([r('APPROVE\nlgtm', 'abc', 1)], 'abc')).toBe(true);
  });
  it('rejects stale commit', () => {
    expect(isApproved([r('APPROVE', 'old', 1)], 'abc')).toBe(false);
  });
  it('latest review wins', () => {
    expect(isApproved([r('APPROVE', 'abc', 1), r('CHANGES REQUESTED', 'abc', 2)], 'abc')).toBe(
      false,
    );
    expect(isApproved([r('CHANGES REQUESTED', 'abc', 1), r('APPROVE', 'abc', 2)], 'abc')).toBe(
      true,
    );
  });
  it('ignores other users and non-APPROVE bodies', () => {
    expect(isApproved([r('APPROVE', 'abc', 1, 'someone')], 'abc')).toBe(false);
    expect(isApproved([r('APPROVED-ish? no', 'abc', 1)], 'abc')).toBe(false);
    expect(isApproved([], 'abc')).toBe(false);
  });
  it('rejects a human account registered with the bot name', () => {
    // a user named `the-intern-bot` (no [bot] suffix, type User) must never count
    expect(isApproved([r('APPROVE', 'abc', 1, 'the-intern-bot', 'User')], 'abc')).toBe(false);
    // even with the literal [bot] suffix in the login, a non-Bot user type is rejected
    expect(isApproved([r('APPROVE', 'abc', 1, 'the-intern-bot[bot]', 'User')], 'abc')).toBe(false);
    // missing type (defensive: never approve on absent evidence)
    expect(isApproved([{ ...r('APPROVE', 'abc', 1), user: { login: APPROVER } }], 'abc')).toBe(
      false,
    );
    // a bare bot login without the [bot] suffix no longer matches
    expect(isApproved([r('APPROVE', 'abc', 1, 'the-intern-bot', 'Bot')], 'abc')).toBe(false);
  });
  it('accepts paginated (slurped) input', () => {
    expect(isApproved([[r('APPROVE', 'abc', 1)], []], 'abc')).toBe(true);
  });
});

describe('sweepable', () => {
  const pr = (o: Record<string, unknown> = {}) => ({
    number: 1,
    state: 'open',
    user: { login: 'the-intern-bot[bot]', type: 'Bot' },
    head: { ref: 'specage/x', repo: { full_name: 'o/r' } },
    ...o,
  });
  it('accepts an open same-repo bot PR on a specage/* branch', () => {
    expect(sweepable([pr()], 'o/r')).toEqual([1]);
    expect(sweepable([pr()], 'O/R')).toEqual([1]); // repo names are case-insensitive
  });
  it('rejects fork PRs even with matching branch name and author', () => {
    expect(
      sweepable([pr({ head: { ref: 'specage/x', repo: { full_name: 'evil/r' } } })], 'o/r'),
    ).toEqual([]);
    // deleted fork: head.repo is null
    expect(sweepable([pr({ head: { ref: 'specage/x', repo: null } })], 'o/r')).toEqual([]);
  });
  it('rejects PRs not authored by the bot', () => {
    expect(sweepable([pr({ user: { login: 'the-intern-bot', type: 'User' } })], 'o/r')).toEqual([]);
    expect(
      sweepable([pr({ user: { login: 'the-intern-bot[bot]', type: 'User' } })], 'o/r'),
    ).toEqual([]);
  });
  it('rejects non-specage branches and non-open PRs', () => {
    expect(
      sweepable([pr({ head: { ref: 'feature/x', repo: { full_name: 'o/r' } } })], 'o/r'),
    ).toEqual([]);
    expect(sweepable([pr({ state: 'closed' })], 'o/r')).toEqual([]);
  });
  it('accepts slurped pages and sorts numerically', () => {
    expect(sweepable([[pr({ number: 10 })], [pr({ number: 2 })]], 'o/r')).toEqual([2, 10]);
  });
});
