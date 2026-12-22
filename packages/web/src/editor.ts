import { scanBraces } from './braces.js';
import { vimExt } from './vimext.js';
import { rewrapCurrent } from './linewrap.js';
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  codeFolding,
  foldable,
  foldEffect,
  unfoldEffect,
  foldState,
  syntaxTree,
  foldService,
  foldKeymap,
  foldedRanges,
} from '@codemirror/language';
import { specTokens } from './highlight.js';
import { linter, lintGutter, type Diagnostic as CmDiag } from '@codemirror/lint';
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutter,
  hoverTooltip,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';
import { Vim, getCM } from '@replit/codemirror-vim';
import {
  diff as coreDiff,
  lint,
  parse,
  type ExampleArtifact,
  type SpecNode,
  type State,
  type Thread,
} from '@specage/core/browser';
import { api, ApiError, loadMe } from './api.js';
import {
  analyse,
  dotClass,
  dotPulse,
  dotStatus,
  diagRange,
  nodeAtLine,
  slug,
  statementLines,
  statementLastLines,
  type Analysis,
} from './analysis.js';
import { conflictDialog } from './conflict.js';
import { renderActivity } from './activity.js';
import { h, setupBadge, store, warningBanner, type SetupInfo } from './dom.js';
import grammarSrc from '../../../protocol/GRAMMAR.md?raw';
import { renderMarkdown } from './markdown.js';
import { openFor } from './questions.js';
import { loadChecker, misspellings, type Checker } from './spellcheck.js';
import { renderPane } from './tracepane.js';
import { badges } from './traces.js';
import { openImpModal, openPrfModal } from './tracemodal.js';
import { openCount } from './threads.js';
import { exampleBox } from './examples.js';
import { aggregateText } from './viewer.js';

const VIM_KEY = 'editor-vim';
const darkMq = matchMedia('(prefers-color-scheme: dark)');
// Tells CodeMirror which scheme it is in, so its own `&dark` rules (caret, selection, tooltips) apply.
const schemeTheme = (dark: boolean) => EditorView.theme({}, { dark });

const emptyState = (): State => ({
  trace: { retired_ids: [], consumed_lineage: [], nodes: {} },
  work: { items: [] },
  invocations: [],
  questions: [],
  thread_events: [],
});

export async function renderEditor(root: HTMLElement, repo: string) {
  const me = await loadMe();
  if (!me) {
    location.href = '/login';
    return;
  }
  let spec: { content: string; head_sha: string; path: string };
  let state: State = emptyState();
  let active = new Set<string>();
  let threads: Thread[] = [];
  let examples: ExampleArtifact[] = [];
  let warnings: string[] = [];
  try {
    [spec, state] = await Promise.all([
      api('GET', `/api/r/${repo}/spec`),
      api('GET', `/api/r/${repo}/state`).then((s: any) => {
        threads = s.threads ?? [];
        examples = s.examples ?? [];
        warnings = s.warnings ?? [];
        active = new Set<string>(s.active_nodes ?? []);
        return {
          trace: s.trace,
          work: s.work,
          invocations: s.invocations ?? [],
          questions: s.questions,
          thread_events: [],
        } as State;
      }),
    ]);
  } catch (e: any) {
    root.replaceChildren(h('p', { class: 'error' }, `Cannot open ${repo}: ${e.message}`));
    return;
  }
  // realtime: the server pushes an event when the trail branch gets a commit (dispatch check-in/out)
  if (typeof EventSource !== 'undefined') {
    const es = new EventSource(`/api/r/${repo}/events`);
    es.addEventListener('trail', () => {
      api('GET', `/api/r/${repo}/state`)
        .then((s: any) => {
          state = { ...state, work: s.work, invocations: s.invocations ?? [], trace: s.trace };
          active = new Set<string>(s.active_nodes ?? []);
          examples = s.examples ?? [];
          view.dispatch({ effects: setState.of(null) });
          paneUpdate();
          repaintActivity();
        })
        .catch(() => {});
    });
  }
  let repaintActivity = () => {};
  let baseSha = spec.head_sha;
  let baseText = spec.content;
  let pinned = false;
  let pinnedId: string | null = null;

  // ---- CodeMirror pieces ----
  const setState = StateEffect.define<null>();
  const analysisField = StateField.define<Analysis>({
    create: (s) => analyse(s.doc.toString()),
    update: (a, tr) => (tr.docChanged ? analyse(tr.newDoc.toString()) : a),
  });

  class Dot extends GutterMarker {
    constructor(
      readonly status: string,
      readonly pulse = false,
    ) {
      super();
    }
    eq(o: Dot) {
      return o.status === this.status && o.pulse === this.pulse;
    }
    toDOM() {
      const s = document.createElement('span');
      s.className = dotClass(this.status, this.pulse);
      s.title = this.status.replace('_', ' ');
      s.dataset.status = this.status;
      return s;
    }
  }
  const statusGutter = gutter({
    class: 'cm-status-gutter',
    lineMarker(view, line) {
      const a = view.state.field(analysisField);
      const n = a.byLine.get(view.state.doc.lineAt(line.from).number);
      return n && n.id ? new Dot(dotStatus(n, state), dotPulse(n, state, active)) : null;
    },
    lineMarkerChange: (u) => u.transactions.some((t) => t.effects.some((e) => e.is(setState))),
    initialSpacer: () => new Dot('unknown'),
  });

  class Bubble extends GutterMarker {
    constructor(readonly n: number) {
      super();
    }
    eq(o: Bubble) {
      return o.n === this.n;
    }
    toDOM() {
      const s = document.createElement('span');
      s.className = 'cmt-marker';
      s.dataset.count = String(this.n);
      s.title = `${this.n} open comment thread${this.n > 1 ? 's' : ''}`;
      s.textContent = String(this.n);
      return s;
    }
  }
  const commentGutter = gutter({
    class: 'cm-comment-gutter',
    lineMarker(view, line) {
      const a = view.state.field(analysisField);
      const n = a.byLine.get(view.state.doc.lineAt(line.from).number);
      const c = n && n.id ? openCount(threads, n.id) : 0;
      return c ? new Bubble(c) : null;
    },
    lineMarkerChange: (u) => u.transactions.some((t) => t.effects.some((e) => e.is(setState))),
  });

  class QBadge extends GutterMarker {
    constructor(readonly n: number) {
      super();
    }
    eq(o: QBadge) {
      return o.n === this.n;
    }
    toDOM() {
      const s = document.createElement('span');
      s.className = 'q-badge';
      s.dataset.count = String(this.n);
      s.title = `${this.n} open question${this.n > 1 ? 's' : ''}`;
      s.textContent = '?';
      return s;
    }
  }
  // orange `?` right of the status circle; clicking selects the node so the side panel opens its questions
  const questionGutter = gutter({
    class: 'cm-question-gutter',
    lineMarker(view, line) {
      const a = view.state.field(analysisField);
      const n = a.byLine.get(view.state.doc.lineAt(line.from).number);
      const c = n && n.id ? openFor(state.questions, n.id).length : 0;
      return c ? new QBadge(c) : null;
    },
    lineMarkerChange: (u) => u.transactions.some((t) => t.effects.some((e) => e.is(setState))),
    domEventHandlers: {
      click(view, line) {
        view.dispatch({ selection: { anchor: line.from } });
        paneUpdate();
        paneEl.querySelector('#node-questions')?.scrollIntoView({ block: 'nearest' });
        return true;
      },
    },
  });

  // small `imp` (orange) / `prf` (purple) badges at the end of a statement's first line; click opens the trace modal
  class TraceBadge extends WidgetType {
    constructor(
      readonly kind: 'imp' | 'prf',
      readonly id: string,
    ) {
      super();
    }
    eq(o: TraceBadge) {
      return o.kind === this.kind && o.id === this.id;
    }
    toDOM() {
      const s = document.createElement('span');
      s.className = `trace-badge ${this.kind}`;
      s.dataset.kind = this.kind;
      s.dataset.stmt = this.id;
      s.title = this.kind === 'imp' ? 'implementation trace' : 'proof trace';
      s.textContent = this.kind;
      // keep the editor selection / vim mode untouched
      s.addEventListener('mousedown', (e) => e.preventDefault());
      s.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const ev = state.trace.nodes[this.id]?.evidence ?? [];
        (this.kind === 'imp' ? openImpModal : openPrfModal)(repo, this.id, ev);
      });
      return s;
    }
    ignoreEvent() {
      return true;
    }
  }
  const traceBadges = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      hovered: string | null = null;
      constructor(readonly v: EditorView) {
        this.decorations = this.build(v);
        // badges are hidden unless the pointer or cursor is on any line of their statement
        v.dom.addEventListener('mousemove', this.onMove);
        v.dom.addEventListener('mouseleave', this.onLeave);
        this.schedule();
      }
      destroy() {
        this.v.dom.removeEventListener('mousemove', this.onMove);
        this.v.dom.removeEventListener('mouseleave', this.onLeave);
      }
      stmtAt(ln: number): string | null {
        return statementLines(this.v.state.field(analysisField)).get(ln)?.id ?? null;
      }
      onMove = (e: MouseEvent) => {
        // moving onto the badge itself keeps the statement active
        if ((e.target as HTMLElement).closest?.('.trace-badge')) return;
        const pos = this.v.posAtCoords({ x: e.clientX, y: e.clientY }, false);
        this.hovered = this.stmtAt(this.v.state.doc.lineAt(pos).number);
        this.refresh();
      };
      onLeave = () => {
        this.hovered = null;
        this.refresh();
      };
      refresh() {
        const sel = this.v.state;
        const cur = this.stmtAt(sel.doc.lineAt(sel.selection.main.head).number);
        for (const el of this.v.dom.querySelectorAll<HTMLElement>('.trace-badge'))
          el.classList.toggle('on', el.dataset.stmt === this.hovered || el.dataset.stmt === cur);
      }
      schedule() {
        this.v.requestMeasure({ read: () => null, write: () => this.refresh() });
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.transactions.some((t) => t.effects.some((e) => e.is(setState))))
          this.decorations = this.build(u.view);
        this.schedule();
      }
      build(v: EditorView): DecorationSet {
        const doc = v.state.doc;
        const out: Range<Decoration>[] = [];
        const an = v.state.field(analysisField);
        const last = statementLastLines(an);
        for (const [ln, n] of statementLines(an)) {
          if (ln > doc.lines || !n.id) continue;
          const b = badges(state.trace.nodes[n.id]?.evidence ?? []);
          for (const kind of ['imp', 'prf'] as const)
            // imp: only on the statement's last line; prf keeps its per-line behavior
            if (b[kind] && (kind === 'prf' || last.get(n) === ln))
              out.push(
                Decoration.widget({ widget: new TraceBadge(kind, n.id), side: 1 }).range(
                  doc.line(ln).to,
                ),
              );
        }
        return Decoration.set(out, true);
      }
    },
    { decorations: (p) => p.decorations },
  );

  // state-tinted background on every line of a statement (scope statements: header..`{` and `}` only)
  const lineTint = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(v: EditorView) {
        this.decorations = this.build(v);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.transactions.some((t) => t.effects.some((e) => e.is(setState))))
          this.decorations = this.build(u.view);
      }
      build(v: EditorView): DecorationSet {
        const doc = v.state.doc;
        const out: Range<Decoration>[] = [];
        for (const [ln, n] of statementLines(v.state.field(analysisField)))
          if (ln <= doc.lines)
            out.push(
              Decoration.line({ class: `cm-stmt st-line-${dotStatus(n, state)}` }).range(
                doc.line(ln).from,
              ),
            );
        return Decoration.set(out, true);
      }
    },
    { decorations: (p) => p.decorations },
  );

  // `!example` fold: icon in the fold gutter on the statement's first line, closed by default;
  // opening shows the submitted artifact in a block under the statement
  const toggleExample = StateEffect.define<string>();
  const openExamples = StateField.define<ReadonlySet<string>>({
    create: () => new Set(),
    update(set, tr) {
      for (const e of tr.effects)
        if (e.is(toggleExample)) {
          const next = new Set(set);
          if (!next.delete(e.value)) next.add(e.value);
          set = next;
        }
      return set;
    },
  });
  class ExampleWidget extends WidgetType {
    constructor(
      readonly art: ExampleArtifact | undefined,
      readonly hash: string,
    ) {
      super();
    }
    eq(o: ExampleWidget) {
      return JSON.stringify(o.art) === JSON.stringify(this.art) && o.hash === this.hash;
    }
    toDOM() {
      return exampleBox(this.art, this.hash);
    }
    ignoreEvent() {
      return true;
    }
  }
  const exampleNodes = (st: EditorState) => {
    const an = st.field(analysisField);
    const first = new Map<SpecNode, number>();
    for (const [ln, n] of statementLines(an)) first.set(n, Math.min(first.get(n) ?? Infinity, ln));
    const last = statementLastLines(an);
    const out: { id: string; hash: string; first: number; last: number }[] = [];
    for (const [n, f] of first) {
      const l = last.get(n) ?? f;
      if (n.marker?.name === 'example' && n.id && l <= st.doc.lines)
        out.push({ id: n.id, hash: n.hash, first: f, last: l });
    }
    return out;
  };
  const buildExamples = (st: EditorState): DecorationSet => {
    const open = st.field(openExamples);
    const out: Range<Decoration>[] = [];
    for (const x of exampleNodes(st)) {
      if (!open.has(x.id)) continue;
      out.push(
        Decoration.widget({
          widget: new ExampleWidget(
            examples.find((e) => e.id === x.id),
            x.hash,
          ),
          block: true,
          side: 1,
        }).range(st.doc.line(x.last).to),
      );
    }
    return Decoration.set(out, true);
  };
  const exampleField = StateField.define<DecorationSet>({
    create: buildExamples,
    update: (deco, tr) =>
      tr.docChanged || tr.effects.some((e) => e.is(setState) || e.is(toggleExample))
        ? buildExamples(tr.state)
        : deco,
    provide: (f) => EditorView.decorations.from(f),
  });
  class ExampleFold extends GutterMarker {
    constructor(
      readonly id: string,
      readonly open: boolean,
    ) {
      super();
    }
    eq(o: ExampleFold) {
      return o.id === this.id && o.open === this.open;
    }
    toDOM() {
      const s = document.createElement('span');
      s.className = 'cm-example-fold';
      s.dataset.example = this.id;
      s.title = this.open ? 'Hide example artifact' : 'Show example artifact';
      s.textContent = this.open ? '⌄' : '›';
      return s;
    }
  }
  // One fold column: scope fold markers take precedence; a line that only
  // starts an example gets the example toggle in the same column.
  class ScopeFold extends GutterMarker {
    constructor(readonly open: boolean) {
      super();
    }
    eq(o: ScopeFold) {
      return o.open === this.open;
    }
    toDOM() {
      const s = document.createElement('span');
      s.title = this.open ? 'Fold line' : 'Unfold line';
      s.textContent = this.open ? '⌄' : '›';
      return s;
    }
  }
  const scopeFoldAt = (st: EditorState, line: { from: number; to: number }) => {
    let folded: { from: number; to: number } | null = null;
    // Gutter `line` is a block: when folded it spans the whole folded range,
    // so `line.to` is the fold's end. Match a fold starting within the block.
    foldedRanges(st).between(line.from, line.to, (f, t) => {
      if (f >= line.from && f <= line.to && !folded) folded = { from: f, to: t };
    });
    if (folded) return { folded: true, range: folded as { from: number; to: number } };
    const r = foldable(st, line.from, line.to);
    return r ? { folded: false, range: r } : null;
  };
  const exampleAt = (view: EditorView, from: number) => {
    const ln = view.state.doc.lineAt(from).number;
    return exampleNodes(view.state).find((e) => e.first === ln);
  };
  const exampleGutter = gutter({
    class: 'cm-foldGutter',
    lineMarker(view, line) {
      const sf = scopeFoldAt(view.state, line);
      if (sf) return new ScopeFold(!sf.folded);
      const x = exampleAt(view, line.from);
      return x ? new ExampleFold(x.id, view.state.field(openExamples).has(x.id)) : null;
    },
    lineMarkerChange: (u) =>
      u.docChanged ||
      u.startState.field(foldState, false) !== u.state.field(foldState, false) ||
      syntaxTree(u.startState) !== syntaxTree(u.state) ||
      u.transactions.some((t) => t.effects.some((e) => e.is(setState) || e.is(toggleExample))),
    initialSpacer: () => new ScopeFold(true),
    domEventHandlers: {
      mousedown(view, line) {
        const sf = scopeFoldAt(view.state, line);
        if (sf) {
          view.dispatch({
            effects: sf.folded ? unfoldEffect.of(sf.range) : foldEffect.of(sf.range),
          });
          return true;
        }
        const x = exampleAt(view, line.from);
        if (!x) return false;
        view.dispatch({ effects: toggleExample.of(x.id) });
        return true;
      },
    },
  });

  const foldBySpec = foldService.of((st, from, to) => {
    const a = st.field(analysisField);
    const b = a.blocks.find((r) => r.open >= from && r.open <= to);
    return b && b.close > b.open + 1 ? { from: b.open + 1, to: b.close } : null;
  });
  const folding = codeFolding({
    preparePlaceholder: (st, range) => {
      const a = st.field(analysisField);
      const i = a.blocks.findIndex((r) => r.open + 1 === range.from);
      const n = i >= 0 && a.blockNodes ? a.blockNodes[i] : null;
      if (!n) return '';
      const agg: Record<string, number> = {};
      const walk = (x: typeof n) =>
        x.type === 'leaf'
          ? (agg[dotStatus(x, state)] = (agg[dotStatus(x, state)] ?? 0) + 1)
          : x.children.forEach(walk);
      walk(n);
      return aggregateText(agg);
    },
    placeholderDOM: (_v, onclick, prepared) =>
      h('span', { class: 'cm-foldPlaceholder', onclick }, `… ${prepared || ''}`),
  });

  const highlight = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(v: EditorView) {
        this.decorations = this.build(v);
      }
      update(u: ViewUpdate) {
        if (u.docChanged) this.decorations = this.build(u.view);
      }
      build(v: EditorView): DecorationSet {
        const out: Range<Decoration>[] = specTokens(v.state.doc.toString()).map((t) =>
          Decoration.mark({ class: t.cls }).range(t.from, t.to),
        );
        // brace pairs coloured by nesting depth
        for (const { at, depth } of scanBraces(v.state.doc.toString()))
          out.push(
            Decoration.mark({ class: depth < 0 ? 'cm-brace-bad' : `cm-brace-d${depth}` }).range(
              at,
              at + 1,
            ),
          );
        return Decoration.set(out, true);
      }
    },
    { decorations: (p) => p.decorations },
  );

  // Spellcheck prose (ids, $refs, markers, escapes excluded) on load and, debounced, on edit.
  const spell = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      checker: Checker | null = null;
      timer = 0;
      destroyed = false;
      constructor(readonly v: EditorView) {
        void loadChecker().then((c) => {
          if (this.destroyed) return;
          this.checker = c;
          this.run();
        });
      }
      update(u: ViewUpdate) {
        if (!u.docChanged) {
          this.decorations = this.decorations.map(u.changes);
          return;
        }
        this.decorations = this.decorations.map(u.changes);
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.run(), 300);
      }
      run() {
        if (!this.checker) return;
        const marks = misspellings(this.v.state.doc.toString(), this.checker).map((w) =>
          Decoration.mark({ class: 'cm-spell-error' }).range(w.from, w.to),
        );
        this.decorations = Decoration.set(marks, true);
        this.v.dispatch({}); // redraw with the new decorations
      }
      destroy() {
        this.destroyed = true;
        window.clearTimeout(this.timer);
      }
    },
    { decorations: (p) => p.decorations },
  );

  // vertical ruler at column 100; lives in the scroller so it scrolls with the content
  const RULER_COL = 100;
  const ruler = ViewPlugin.fromClass(
    class {
      dom: HTMLElement;
      constructor(readonly v: EditorView) {
        this.dom = document.createElement('div');
        this.dom.className = 'cm-ruler';
        this.dom.setAttribute('aria-hidden', 'true');
        v.scrollDOM.appendChild(this.dom);
        this.place();
      }
      update(u: ViewUpdate) {
        if (u.geometryChanged || u.docChanged || u.viewportChanged) this.place();
      }
      place() {
        const v = this.v;
        const line = v.contentDOM.querySelector('.cm-line');
        const pad = line ? parseFloat(getComputedStyle(line).paddingLeft) || 0 : 0;
        this.dom.style.left = `${v.contentDOM.offsetLeft + pad + RULER_COL * v.defaultCharacterWidth}px`;
        this.dom.style.height = `${v.contentHeight}px`;
      }
      destroy() {
        this.dom.remove();
      }
    },
  );

  const enclosingBlockId = (a: Analysis, pos: number): string => {
    let k = -1;
    a.blocks.forEach((b, i) => {
      if (b.open < pos && pos <= b.close) k = i;
    });
    return k >= 0 && a.blockNodes ? a.blockNodes[k].id : '';
  };

  const lintSource = linter(
    (view): CmDiag[] => {
      const text = view.state.doc.toString();
      const a = view.state.field(analysisField);
      return lint(a.spec, {
        retiredIds: state.trace.retired_ids,
        consumedLineage: state.trace.consumed_lineage,
        source: text,
      }).map((d) => {
        const { from, to } = diagRange(text, d);
        const diag: CmDiag = {
          from,
          to,
          severity: d.level === 'error' ? 'error' : 'warning',
          message: `${d.code}: ${d.message}`,
          source: 'specage',
        };
        return diag;
      });
    },
    { delay: 150 },
  );

  // statement markers valid at the start of a statement
  const markerOptions = [
    { label: '!invariant:', detail: 'invariant', apply: '!invariant: ' },
    { label: '!constraint:', detail: 'constraint', apply: '!constraint: ' },
    { label: '!impl:', detail: 'implementation note', apply: '!impl: ' },
    { label: '!proof', detail: 'proof (e.g. !proof video:)', apply: '!proof ' },
    { label: '!example', detail: 'artifact the agent must provide', apply: '!example ' },
    { label: '!!proof', detail: 'meta: proof format for the whole spec', apply: '!!proof ' },
    { label: '!todo', detail: 'planned, never dispatched', apply: '!todo ' },
    { label: '?', detail: 'open question' },
    { label: '>later:', detail: 'deferred item' },
  ].map((o) => ({ type: 'keyword', ...o }));
  const markerCompletion = (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/(?<=(?:^|[;{}])\s*)[!?>][\w:]*/m);
    if (!m) return null;
    return { from: m.from, options: markerOptions, validFor: /^[!?>][\w:]*$/ };
  };

  const idCompletion = (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/(?<!\\)@[a-z0-9_.-]*/);
    if (!m && !ctx.explicit) return null;
    const a = ctx.state.field(analysisField);
    const parent = enclosingBlockId(a, ctx.pos);
    const prefix = parent ? `${parent}.` : '';
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = ctx.state.doc.sliceString(line.from, m ? m.from : ctx.pos);
    const taken = new Set(a.nodes.map((n) => n.id));
    const guess = `${prefix}${slug(before)}`;
    const opts = [
      { label: `@${guess}`, type: 'text' },
      { label: `@${prefix}`, type: 'text', boost: -1 },
    ]
      .concat(
        [...taken]
          .filter((id) => id.startsWith(prefix) && !id.slice(prefix.length).includes('.'))
          .slice(0, 20)
          .map((id) => ({ label: `@${id}`, type: 'variable', boost: -2 })),
      )
      .filter((o) => o.label !== `@${prefix}` || !!prefix);
    return { from: m ? m.from : ctx.pos, options: opts, validFor: /^@[a-z0-9_.-]*$/ };
  };

  // `$id` references: autocomplete, hover preview, Ctrl/Cmd-click to jump
  const refCompletion = (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/(?<![\w$\\])\$[a-z0-9_.-]*/);
    if (!m) return null;
    const a = ctx.state.field(analysisField);
    const options = a.nodes
      .filter((n) => !n.derived)
      .map((n) => ({ label: `$${n.id}`, detail: n.text.slice(0, 50), type: 'variable' }));
    return { from: m.from, options, validFor: /^\$[a-z0-9_.-]*$/ };
  };
  const refAt = (st: EditorState, pos: number): { id: string; from: number; to: number } | null => {
    const line = st.doc.lineAt(pos);
    for (const m of line.text.matchAll(
      /(?<![\w$\\])\$([a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*)/g,
    )) {
      const from = line.from + m.index!;
      if (pos >= from && pos <= from + m[0].length)
        return { id: m[1], from, to: from + m[0].length };
    }
    return null;
  };
  const refTooltip = hoverTooltip((view, pos) => {
    const r = refAt(view.state, pos);
    if (!r) return null;
    const n = view.state.field(analysisField).nodes.find((x) => !x.derived && x.id === r.id);
    return {
      pos: r.from,
      end: r.to,
      above: true,
      create: () => ({
        dom: h('div', { class: 'cm-ref-tip' }, n ? `${n.id}: ${n.text}` : `unresolved: ${r.id}`),
      }),
    };
  });
  const refJump = EditorView.domEventHandlers({
    mousedown(e, view) {
      if (!(e.ctrlKey || e.metaKey)) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      const r = pos === null ? null : refAt(view.state, pos);
      const n = r && view.state.field(analysisField).nodes.find((x) => !x.derived && x.id === r.id);
      if (!n) return false;
      const target = view.state.doc.line(Math.min(Math.max(n.line, 1), view.state.doc.lines));
      view.dispatch({ selection: { anchor: target.from }, scrollIntoView: true });
      view.focus();
      return true;
    },
  });

  // ---- layout ----
  const status = h('span', { id: 'status', class: 'status', role: 'status' });
  const saveBtn = h('button', { id: 'save', disabled: true }, 'Save') as HTMLButtonElement;
  const vimBox = h('input', { type: 'checkbox', id: 'vim' }) as HTMLInputElement;
  const vimMode = h('span', { id: 'vim-mode', class: 'vim-mode', role: 'status', hidden: true });
  const diagBox = h('ul', { id: 'diagnostics', class: 'diags' });
  const paneEl = h('aside', { id: 'pane', class: 'pane' });
  const editorEl = h('div', { id: 'editor', class: 'editor-host' });
  // Tabs: the CodeMirror view stays mounted (just hidden) so edits/cursor survive switching.
  const grammarEl = h('article', {
    id: 'grammar',
    class: 'grammar-host',
    role: 'tabpanel',
    'aria-labelledby': 'tab-grammar',
    hidden: true,
  });
  grammarEl.append(renderMarkdown(grammarSrc));
  const specTab = h(
    'button',
    {
      id: 'tab-spec',
      role: 'tab',
      'aria-selected': 'true',
      'aria-controls': 'editor',
    },
    'Spec',
  );
  const grammarTab = h(
    'button',
    {
      id: 'tab-grammar',
      role: 'tab',
      'aria-selected': 'false',
      'aria-controls': 'grammar',
    },
    'GRAMMAR.md',
  );
  const activityEl = h('div', {
    id: 'activity',
    class: 'activity-host',
    role: 'tabpanel',
    'aria-labelledby': 'tab-activity',
    hidden: true,
  });
  const activityTab = h(
    'button',
    { id: 'tab-activity', role: 'tab', 'aria-selected': 'false', 'aria-controls': 'activity' },
    'Activity',
  );
  let activityAll = false;
  const paintActivity = () => {
    activityEl.replaceChildren(
      renderActivity(state.invocations, activityAll, () => {
        activityAll = true;
        paintActivity();
      }),
    );
  };
  repaintActivity = paintActivity;
  const selectTab = (which: 'spec' | 'grammar' | 'activity') => {
    const spec = which === 'spec';
    specTab.setAttribute('aria-selected', String(spec));
    grammarTab.setAttribute('aria-selected', String(which === 'grammar'));
    activityTab.setAttribute('aria-selected', String(which === 'activity'));
    editorEl.hidden = !spec;
    grammarEl.hidden = which !== 'grammar';
    activityEl.hidden = which !== 'activity';
    if (which === 'activity') paintActivity();
    if (spec) view.focus();
  };
  specTab.addEventListener('click', () => selectTab('spec'));
  grammarTab.addEventListener('click', () => selectTab('grammar'));
  activityTab.addEventListener('click', () => selectTab('activity'));
  const editorCol = h(
    'div',
    { class: 'editor-col' },
    h('div', { class: 'tabs', role: 'tablist' }, specTab, grammarTab, activityTab),
    editorEl,
    grammarEl,
    activityEl,
  );
  const setupSlot = h('span', { class: 'setup-slot' });
  // non-blocking: the badge appears only when auto-merge isn't fully set up (clears on next load once fixed)
  api('GET', `/api/r/${repo}/setup`)
    .then((s: SetupInfo) => {
      const b = setupBadge(s);
      setupSlot.replaceChildren(...(b ? [b] : []));
      fitTop();
    })
    .catch(() => {});
  root.replaceChildren(
    h(
      'header',
      { class: 'top' },
      h('h1', {}, repo),
      h('a', { href: '/' }, 'repos'),
      setupSlot,
      status,
      h('label', { class: 'toggle', title: 'Vim keybindings' }, vimBox, 'Vim'),
      vimMode,
      saveBtn,
    ),
    ...(warnings.length ? [warningBanner(warnings)] : []),
    diagBox,
    h('div', { class: 'split' }, editorCol, paneEl),
  );

  // the split fills the viewport below the (possibly wrapped) header
  const topEl = root.querySelector('header.top') as HTMLElement;
  const bannerEl = root.querySelector('.banner-warn') as HTMLElement | null;
  const fitTop = () =>
    root.style.setProperty('--top-h', `${topEl.offsetHeight + (bannerEl?.offsetHeight ?? 0)}px`);
  fitTop();
  addEventListener('resize', fitTop);

  const dirty = () => view.state.doc.toString() !== baseText;
  const refreshButtons = () => {
    saveBtn.disabled = !dirty();
  };

  let paneTimer: number | undefined;
  const paneUpdate = () => {
    const a = view.state.field(analysisField);
    let n = null as ReturnType<typeof nodeAtLine>;
    if (pinned && pinnedId) n = a.byId.get(pinnedId) ?? null;
    else n = nodeAtLine(a, view.state.doc.lineAt(view.state.selection.main.head).number);
    renderPane(
      paneEl,
      a,
      n,
      {
        repo,
        state,
        threads,
        onThreads(t) {
          threads = t;
          view.dispatch({ effects: setState.of(null) });
          paneUpdate();
        },
        onQuestions(q) {
          state = { ...state, questions: q };
          view.dispatch({ effects: setState.of(null) });
          paneUpdate();
        },
        goto(t) {
          const line = view.state.doc.line(Math.min(t.line, view.state.doc.lines));
          view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
          view.focus();
        },
      },
      pinned,
      (p) => {
        pinned = p;
        pinnedId = p ? (n?.id ?? null) : null;
      },
    );
  };

  // ---- vim (opt-in, persisted) ----
  const vimConf = new Compartment();
  const scheme = new Compartment();
  const showMode = (mode: string, sub?: string) => {
    vimMode.textContent =
      `${mode}${sub === 'linewise' ? ' line' : sub === 'blockwise' ? ' block' : ''}`
        .toUpperCase()
        .trim();
  };
  const setVim = (on: boolean) => {
    view.dispatch({ effects: vimConf.reconfigure(on ? vimExt() : []) });
    vimBox.checked = on;
    vimMode.hidden = !on;
    if (on) {
      showMode('normal');
      // the plugin signals the initial mode before we can listen, so seed it above
      getCM(view)?.on('vim-mode-change', (e: { mode: string; subMode?: string }) =>
        showMode(e.mode, e.subMode),
      );
    }
  };
  vimBox.addEventListener('change', () => {
    setVim(vimBox.checked);
    store.set(VIM_KEY, vimBox.checked ? '1' : '0');
    view.focus();
  });
  // `:w` (and `:write`) saves through the same path as Mod-s / the Save button
  Vim.defineEx('write', 'w', () => void save());
  // `qq` in insert mode leaves it (only active while the vim extension is on)
  Vim.map('qq', '<Esc>', 'insert');
  // `qqq` in normal mode re-wraps the statement under the cursor (shadows macro recording)
  Vim.defineEx('rewrap', 'rewrap', (cm: { cm6: EditorView }) => void rewrapCurrent(cm.cm6));
  // A plain `Vim.map('qqq', ...)` never fires: the built-in `q<register>` full-matches on `qq`
  // first. So `q` itself is an action that counts consecutive presses; any other key resets it.
  let qRun = 0;
  editorEl.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'q' && e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Alt') qRun = 0;
    },
    true,
  );
  Vim.defineAction('rewrapOnThirdQ', (cm: { cm6: EditorView }) => {
    if (++qRun < 3) return;
    qRun = 0;
    rewrapCurrent(cm.cm6);
  });
  Vim.mapCommand('q', 'action', 'rewrapOnThirdQ', {}, { context: 'normal' });

  let tabEscape = false;
  const view: EditorView = new EditorView({
    parent: editorEl,
    state: EditorState.create({
      doc: spec.content,
      extensions: [
        // vim must come before every other keymap so it sees keys first (passes through in insert mode)
        vimConf.of([]),
        scheme.of(schemeTheme(darkMq.matches)),
        analysisField,
        lineNumbers(),
        lineTint,
        openExamples,
        exampleField,
        traceBadges,
        statusGutter,
        questionGutter,
        commentGutter,
        exampleGutter,
        foldBySpec,
        folding,
        history(),
        closeBrackets(),
        // only `{` auto-closes; ( [ ' " ` stay literal in spec prose
        EditorState.languageData.of(() => [{ closeBrackets: { brackets: ['{'] } }]),
        highlight,
        spell,
        ruler,
        lintSource,
        lintGutter(),
        refTooltip,
        refJump,
        autocompletion({
          override: [idCompletion, refCompletion, markerCompletion],
          defaultKeymap: true,
        }),
        EditorView.lineWrapping,
        // highest precedence: the completion keymap swallows Escape while its popup is open
        Prec.highest(
          EditorView.domEventHandlers({
            // a11y escape hatch: Esc then Tab lets focus leave the editor
            keydown(e) {
              if (e.key === 'Escape') tabEscape = true;
              else if (e.key !== 'Tab' && !e.key.startsWith('Shift')) tabEscape = false;
              return false;
            },
          }),
        ),
        keymap.of([
          { key: 'Tab', run: acceptCompletion },
          {
            key: 'Tab',
            run: (v) => (tabEscape ? false : indentWithTab.run!(v)),
            shift: (v) => (tabEscape ? false : indentWithTab.shift!(v)),
          },
          {
            key: 'Mod-s',
            run: () => {
              void save();
              return true;
            },
          },
          ...foldKeymap,
          ...completionKeymap,
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged || u.selectionSet) {
            window.clearTimeout(paneTimer);
            paneTimer = window.setTimeout(paneUpdate, 150);
          }
          if (u.docChanged) refreshButtons();
        }),
        // in-editor spellcheck (see `spell`); native spellcheck only fires on focus/edit, so it is off
        EditorView.contentAttributes.of({ 'aria-label': 'Spec editor', spellcheck: 'false' }),
      ],
    }),
  });
  void foldedRanges;
  if (store.get(VIM_KEY) === '1') setVim(true);
  darkMq.addEventListener('change', (e) =>
    view.dispatch({ effects: scheme.reconfigure(schemeTheme(e.matches)) }),
  );
  paneUpdate();
  addEventListener('beforeunload', (e) => {
    if (dirty()) e.preventDefault();
  });

  // ---- save ----
  const showDiags = (ds: { code: string; level: string; message: string; line: number }[]) =>
    diagBox.replaceChildren(
      ...ds.map((d) => h('li', { class: d.level }, `${d.line}: ${d.code} ${d.message}`)),
    );
  const say = (m: string, err = false) => {
    status.textContent = m;
    status.className = err ? 'status error' : 'status';
  };
  async function save(): Promise<boolean> {
    if (!dirty()) return true;
    const content = view.state.doc.toString();
    say('Saving…');
    try {
      const r = await api('PUT', `/api/r/${repo}/spec`, { content, base_sha: baseSha });
      baseSha = r.head_sha;
      baseText = content;
      diagBox.replaceChildren();
      say(`Saved ${baseSha.slice(0, 7)}`);
      refreshButtons();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        showDiags(e.body.diagnostics);
        say('Not saved: fix the errors above', true);
        return false;
      }
      if (e instanceof ApiError && e.status === 409) {
        const choice = await conflictDialog(baseText, e.body.content, content);
        if (choice === 'cancel') {
          say('Save cancelled: spec changed on GitHub', true);
          return false;
        }
        baseSha = e.body.head_sha;
        baseText = e.body.content;
        if (choice === 'remote') {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: e.body.content },
          });
          say(`Loaded remote ${baseSha.slice(0, 7)}`);
          refreshButtons();
          return true;
        }
        return save();
      }
      say(`Save failed: ${(e as Error).message}`, true);
      return false;
    }
  }
  saveBtn.addEventListener('click', () => void save());

  store.set('last-repo', repo);
  // keep the unused import honest for tree shaking
  void coreDiff;
  void parse;
  // expose for refreshing gutter after state changes
  (window as any).__specageRefreshState = () => view.dispatch({ effects: setState.of(null) });
}
