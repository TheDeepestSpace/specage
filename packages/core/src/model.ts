export type Level = 'error' | 'warn';

export interface Diagnostic {
  code: string;
  level: Level;
  message: string;
  /** start (1-based; column counts code points) */
  line: number;
  column: number;
  /** end of range, 1-based, endColumn exclusive */
  endLine?: number;
  endColumn?: number;
  node?: string;
}

export interface Marker {
  /** constraint | impl | invariant | proof | example | todo | question | later */
  name: string;
  /** proof kind, only for `!proof <kind>:` */
  kind?: string;
  /** meta directive name, only for `!!<name>` (marker name is then `meta`) */
  meta?: string;
  /** true if the marker word is not one of the known set */
  unknown?: boolean;
}

export interface SpecNode {
  id: string;
  /** true when the statement has no explicit ID and `id` is a derived hash name */
  derived: boolean;
  type: 'leaf' | 'block';
  marker: Marker | null;
  /** normalized own text (marker + prose), the hash input */
  text: string;
  hash: string;
  subtreeHash: string;
  parent: string | null;
  children: SpecNode[];
  lineage: string[];
  /** IDs referenced as `$id` in the text (deduped, in order of appearance) */
  refs: string[];
  /** variable declared by this statement (`@name=<statement>`); scope is the enclosing block */
  variable?: string;
  /** names of variables in scope referenced as `$name` (resolved before `$id` refs; excluded from `refs`) */
  varRefs?: string[];
  line: number;
  column: number;
  endLine: number;
}

export interface Spec {
  roots: SpecNode[];
  diagnostics: Diagnostic[];
}

export interface FlatNode extends Omit<SpecNode, 'children'> {
  children: string[];
}
