// Approval evidence for merge-sweep. The bot cannot submit real approvals, so its review is a
// COMMENTED review whose body starts with `APPROVE`. Usage:
//   approval.mjs <head-sha> < reviews.json   (reviews = REST `pulls/N/reviews` array, possibly
//                                             paginated/slurped). Exit 0 = approved.
//   approval.mjs --prs <owner/repo> < pulls.json   (pulls = REST `pulls?state=open` array, possibly
//                                                   slurped). Prints sweepable PR numbers, one per line.
import { Buffer } from 'node:buffer';
export const APPROVER = 'the-intern-bot[bot]';

/** Only the GitHub App itself: exact `[bot]` login AND user.type Bot, so a same-named human never matches. */
const isApprover = (user, approver) => user?.type === 'Bot' && user?.login === approver;

export function isApproved(reviews, headSha, approver = APPROVER) {
  const mine = reviews
    .flat()
    .filter((r) => isApprover(r?.user, approver) && r.submitted_at)
    .sort((a, b) => Date.parse(a.submitted_at) - Date.parse(b.submitted_at));
  const latest = mine.at(-1);
  return !!latest && /^\s*APPROVE\b/.test(latest.body ?? '') && latest.commit_id === headSha;
}

/**
 * PR numbers merge-sweep may consider: open, head branch `specage/*`, head in `repo` itself
 * (never a fork) and authored by the bot. Input is the REST `pulls` list (possibly slurped).
 */
export function sweepable(prs, repo, approver = APPROVER) {
  return prs
    .flat()
    .filter(
      (p) =>
        p?.state === 'open' &&
        p.head?.ref?.startsWith('specage/') &&
        p.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase() &&
        isApprover(p.user, approver),
    )
    .map((p) => p.number)
    .sort((a, b) => a - b);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString());
  if (process.argv[2] === '--prs') {
    const repo = process.argv[3];
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) {
      console.error('usage: approval.mjs --prs <owner/repo> < pulls.json');
      process.exit(2);
    }
    for (const n of sweepable(input, repo)) console.log(n);
    process.exit(0);
  }
  process.exit(isApproved(input, process.argv[2]) ? 0 : 1);
}
