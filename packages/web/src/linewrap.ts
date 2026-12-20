import { EditorView } from '@codemirror/view';
import type { EditorState } from '@codemirror/state';
import { getCM } from '@replit/codemirror-vim';

/** Maximum line width in vim mode. */
export const WRAP_COLUMN = 100;

/** Positions (indexes of spaces) where a break is allowed: not inside quotes or after an escape. */
function breakable(text: string): boolean[] {
  const ok: boolean[] = [];
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    ok[i] = false;
    if (c === '\\') {
      i++;
      ok[i] = false;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"') quote = c;
    else if (c === ' ') ok[i] = true;
  }
  return ok;
}

const isComment = (line: string) => line.trimStart().startsWith('#');
const indentOf = (line: string) => /^\s*/.exec(line)![0];

/**
 * Wrap one logical line (a statement/directive or a `#` comment) to `max` columns. Statements
 * break at a space and end with ` \`; continuations are indented two more spaces. Comments wrap
 * with a `#` prefix instead. `contIndent` overrides the continuation indent (used when `line` is
 * itself a continuation, so repeated wraps don't keep growing the indent). Lines that fit, and single over-long tokens, are left as is.
 */
export function wrapLine(line: string, max = WRAP_COLUMN, contIndent?: string): string[] {
  if (line.length <= max) return [line];
  const comment = isComment(line);
  const base = indentOf(line);
  const out: string[] = [];
  let rest = line;
  let first = true;
  while (rest.length > max) {
    const room = comment ? max : max - 2; // reserve ` \`
    const ok = comment ? undefined : breakable(rest);
    let at = -1;
    const lead = rest.length - rest.trimStart().length;
    const start = comment && !first ? lead + 2 : lead + 1;
    for (let i = Math.min(room, rest.length - 1); i >= start; i--) {
      if (rest[i] === ' ' && (!ok || ok[i]) && rest.slice(0, i).trim() !== '') {
        at = i;
        break;
      }
    }
    if (at < 0) {
      // overlong token: break at the first allowed space after it, else leave the rest
      for (let i = start; i < rest.length; i++) {
        if (rest[i] === ' ' && (!ok || ok[i])) {
          at = i;
          break;
        }
      }
      if (at < 0) break;
    }
    const head = rest.slice(0, at).replace(/\s+$/, '');
    const tail = rest.slice(at).replace(/^\s+/, '');
    if (!tail) break;
    out.push(comment ? head : `${head} \\`);
    rest =
      (comment ? `${base}# ` : (contIndent ?? `${base}  `)) +
      (comment ? tail.replace(/^#\s*/, '') : tail);
    first = false;
  }
  out.push(rest);
  return out;
}

/**
 * Re-wrap the statement containing `lineNo` (1-based): joins `\`-continued lines, then wraps. On a
 * comment line, re-wraps the whole block of consecutive same-indent comment lines (stopping at
 * blank, non-comment or `#`-only lines).
 * Returns the replaced range and text, or null when nothing changes.
 */
export function rewrap(
  state: EditorState,
  lineNo: number,
  max = WRAP_COLUMN,
): { from: number; to: number; insert: string } | null {
  const doc = state.doc;
  const cont = (n: number) => / \\$/.test(doc.line(n).text) && !/\\\\$/.test(doc.line(n).text);
  let a = lineNo;
  let b = lineNo;
  const commentBlock = isComment(doc.line(lineNo).text);
  if (commentBlock) {
    // a bare `#` line deliberately separates comments; it is never merged
    const ind = indentOf(doc.line(lineNo).text);
    const member = (n: number) => {
      const t = doc.line(n).text;
      return isComment(t) && !/^\s*#\s*$/.test(t) && indentOf(t) === ind;
    };
    if (!member(lineNo)) return null;
    while (a > 1 && member(a - 1)) a--;
    while (b < doc.lines && member(b + 1)) b++;
  } else {
    while (a > 1 && cont(a - 1)) a--;
    while (b < doc.lines && cont(b)) b++;
  }
  const lines: string[] = [];
  for (let n = a; n <= b; n++) lines.push(doc.line(n).text);
  let joined = lines[0]!;
  for (let i = 1; i < lines.length; i++) {
    joined = commentBlock
      ? joined.trimEnd() + ' ' + lines[i]!.trim().replace(/^#\s*/, '')
      : joined.replace(/\s*\\$/, '') + ' ' + lines[i]!.trim();
  }
  const insert = wrapLine(joined, max).join('\n');
  const from = doc.line(a).from;
  const to = doc.line(b).to;
  return insert === doc.sliceString(from, to) ? null : { from, to, insert };
}

/** Typing past the wrap column at the end of a line wraps it (vim insert mode only). */
export const vimAutoWrap = EditorView.inputHandler.of((view, from, to, text) => {
  if (text.length !== 1) return false;
  if (!getCM(view)?.state.vim?.insertMode) return false;
  const line = view.state.doc.lineAt(from);
  if (from !== to || from !== line.to) return false;
  const full = line.text + text;
  if (full.length <= WRAP_COLUMN) return false;
  const isCont = line.number > 1 && / \\$/.test(view.state.doc.line(line.number - 1).text);
  const lines = wrapLine(full, WRAP_COLUMN, isCont ? indentOf(line.text) : undefined);
  if (lines.length < 2) return false;
  const insert = lines.join('\n');
  view.dispatch({
    changes: { from: line.from, to: line.to, insert },
    selection: { anchor: line.from + insert.length },
    userEvent: 'input.type',
  });
  return true;
});

/** `qqq` in normal mode: wrap the statement under the cursor. */
export function rewrapCurrent(view: EditorView, max = WRAP_COLUMN): boolean {
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const r = rewrap(view.state, line.number, max);
  if (!r) return false;
  view.dispatch({ changes: r, userEvent: 'input' });
  return true;
}
