// A fence, after any list markers: `1. ```js` opens a block inside the item.
const FENCE = /^([ \t]*)((?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/;
// Fences with one of these, or with no language, may quote template headings.
// In any other language a `#` line is a comment.
const PROSE_LANGUAGES = new Set(['markdown', 'md', 'mdx', 'text', 'txt', 'plain', 'plaintext']);

interface Delimiter {
  char: '`' | '~';
  length: number;
  indent: number;
  /** Width of the list markers before the fence; its block is indented by as much. */
  markers: number;
  /** Without an info string: it can close a block as well as open one. */
  isBare: boolean;
  isCode: boolean;
  /** Equal for fences that open the same kind of block. */
  key: string;
}

const width = (space: string) => space.replace(/\t/g, '    ').length;

function delimiterOf(line: string): Delimiter | undefined {
  if (!line.includes('```') && !line.includes('~~~')) return undefined;
  const match = FENCE.exec(line.trimEnd());
  if (!match) return undefined;
  const fence = match[3]!;
  const info = match[4]!.trim();
  const indent = width(match[1]!);
  const markers = width(match[2]!);
  if (fence[0] === '`' && info.includes('`')) return undefined;
  // Four columns of indentation make a list marker indented code.
  if (markers > 0 && indent > 3) return undefined;
  const language = info.split(/\s/, 1)[0]!.toLowerCase();
  return {
    char: fence[0] as '`' | '~',
    length: fence.length,
    indent,
    markers,
    isBare: info === '',
    isCode: info !== '' && !PROSE_LANGUAGES.has(language),
    key: `${fence[0]}${fence.length},${indent + markers}`,
  };
}

/** True for a line that opens a code block when no other is open. */
export function isFence(line: string): boolean {
  const delimiter = delimiterOf(line);
  return delimiter !== undefined && delimiter.indent <= 3;
}

const closes = (delimiter: Delimiter, open: Delimiter) =>
  delimiter.isBare && delimiter.char === open.char && delimiter.length >= open.length;

/** Where a reading of the fences stands after some line, and what is odd about it so far. */
interface State {
  open?: Delimiter | undefined;
  /** A fence quoted in the open block that no quoted fence closes. */
  inner?: Delimiter | undefined;
  /** Fences that cannot be right: never closed, or opening a block inside one of their kind. */
  wrong: number;
  /** Closed blocks with an unclosed quoted fence or a longer closing one: valid, but rarer. */
  odd: number;
}

function after(state: State, delimiter: Delimiter): State {
  const { open, inner } = state;
  if (!open) return delimiter.indent > 3 ? state : { ...state, open: delimiter, inner: undefined };
  if (delimiter.markers > 0) {
    // A list item cannot close the block, but may be the real start of another.
    const isSuspect = delimiter.char === open.char && delimiter.length >= open.length;
    return isSuspect ? { ...state, inner: inner ?? delimiter } : state;
  }
  if (delimiter.indent > open.indent + open.markers + 3) return state;
  // An indented line of the other character is an underline, as compilers print.
  const isUnderline =
    delimiter.char !== open.char &&
    delimiter.isBare &&
    delimiter.indent > open.indent + open.markers &&
    !inner;
  if (isUnderline) return state;
  if (closes(delimiter, open)) {
    const odd = state.odd + (inner ? 1 : 0) + (delimiter.length > open.length ? 1 : 0);
    return { ...state, open: undefined, inner: undefined, odd };
  }
  if (delimiter.char === open.char && delimiter.length >= open.length)
    return { ...state, wrong: state.wrong + 1 };
  return {
    ...state,
    inner: !inner ? delimiter : closes(delimiter, inner) ? undefined : inner,
  };
}

/** The state after the last line: an open block is never closed. */
const atEnd = (state: State): State =>
  state.open ? { ...state, wrong: state.wrong + 1, odd: state.odd + (state.inner ? 1 : 0) } : state;

export interface Block {
  /** Opening line. */
  from: number;
  /** Closing line, or undefined when the block runs to the end of the file. */
  to: number | undefined;
  char: '`' | '~';
  length: number;
  isBare: boolean;
  isCode: boolean;
  /** Line of a fence in it that would open another block of the same kind. */
  nested?: number;
  /** Closed, but with an unclosed quoted fence or a longer closing one. */
  isOdd: boolean;
}

/** Per line, 0 outside a code block, or the number (from 1) of the line that opens its block. */
export type Blocks = number[];

export interface Fences {
  blocks: Blocks;
  /** Every fence, quoted ones included, by its line. */
  delimiters: Map<number, Delimiter>;
  /** The blocks by their number. */
  byNumber: Map<number, Block>;
  /** The block that is never closed; it is the last one. */
  unclosed: Block | undefined;
  /** True when some fence cannot be right. */
  isWrong: boolean;
  /** True when some block is odd. */
  hasOdd: boolean;
}

/** Pairs the code fences as Markdown does; an unclosed block runs to the end. */
export function pairFences(lines: string[]): Fences {
  const blocks = new Array<number>(lines.length).fill(0);
  const byNumber = new Map<number, Block>();
  const delimiters = new Map<number, Delimiter>();
  let state: State = { wrong: 0, odd: 0 };
  let block: Block | undefined;
  for (const [at, line] of lines.entries()) {
    if (block) blocks[at] = block.from + 1;
    const delimiter = delimiterOf(line);
    if (!delimiter) continue;
    delimiters.set(at, delimiter);
    const next = after(state, delimiter);
    if (!block && next.open) {
      const { char, length, isBare, isCode } = delimiter;
      block = { from: at, to: undefined, char, length, isBare, isCode, isOdd: false };
      byNumber.set(at + 1, block);
      blocks[at] = at + 1;
    } else if (block && !next.open) {
      block.to = at;
      block.isOdd = next.odd > state.odd;
      block = undefined;
    } else if (block && next.wrong > state.wrong) {
      block.nested ??= at;
    }
    state = next;
  }
  return {
    blocks,
    delimiters,
    byNumber,
    unclosed: block,
    isWrong: atEnd(state).wrong > 0,
    hasOdd: state.odd > 0,
  };
}

export interface Doubt {
  /** The fence that may be stray. */
  fence: number;
  /** A line that is quoted with that fence but not without it, or the reverse. */
  line: number;
  /** True when the fences pair up just as well with that fence as without it. */
  isTie: boolean;
  /** True when the block that would quote the line starts indented, as a compiler's underline does. */
  isIndented: boolean;
  /** 2 for the most important lines, as given by `importance`. */
  importance: number;
}

const isSameState = (a: State, b: State) =>
  a.open?.key === b.open?.key && a.inner?.key === b.inner?.key;

type Reading = State & { fence: number; doubt?: Omit<Doubt, 'isTie'> };

// Readings only multiply with the number of fence lengths in use.
const MAX_READINGS = 64;

/**
 * Looks for one fence without which the others pair up better, or no worse when
 * some fence is wrong anyway, and which changes whether an important line is
 * quoted. A reading that puts a line of importance 2 in a ``` block is no
 * candidate, since that is an error itself. All the readings are followed in
 * one pass; those in the same state have the same future, so the best is kept.
 * Fences that all pair up normally have no such reading.
 */
export function findDoubt(
  lines: string[],
  { delimiters, isWrong, hasOdd }: Fences,
  importance: (index: number) => 0 | 1 | 2
): Doubt | undefined {
  if (!isWrong && !hasOdd) return undefined;
  let base: State = { wrong: 0, odd: 0 };
  let readings: Reading[] = [];
  const isBetter = (a: State, b: State) =>
    a.wrong < b.wrong || (a.wrong === b.wrong && a.odd < b.odd);
  for (const line of lines.keys()) {
    const delimiter = delimiters.get(line);
    if (!delimiter) {
      const level = readings.length > 0 ? importance(line) : 0;
      if (level === 0) continue;
      if (level === 2) readings = readings.filter(({ open }) => open?.char !== '`');
      for (const reading of readings) {
        if (!reading.open === !base.open || level <= (reading.doubt?.importance ?? 0)) continue;
        const isIndented = (reading.open?.indent ?? 0) > 0;
        reading.doubt = { fence: reading.fence, line, importance: level, isIndented };
      }
      continue;
    }
    const removed: Reading = { ...base, fence: line };
    base = after(base, delimiter);
    const best = new Map<string, Reading>();
    const keep = (state: State, { fence, doubt }: Reading) => {
      const level = doubt?.importance ?? 0;
      if (level === 0 && isSameState(state, base)) return;
      const id = `${state.open?.key}|${state.inner?.key}|${level}`;
      const other = best.get(id);
      if (other ? !isBetter(state, other) : best.size >= MAX_READINGS) return;
      const { open, inner, wrong, odd } = state;
      best.set(id, { open, inner, wrong, odd, fence, ...(doubt && { doubt }) });
    };
    for (const reading of readings) keep(after(reading, delimiter), reading);
    keep(removed, removed);
    readings = [...best.values()];
  }
  base = atEnd(base);
  let found: Reading | undefined;
  for (const reading of readings.map((r) => ({ ...r, ...atEnd(r) }))) {
    if (!reading.doubt) continue;
    if (isBetter(base, reading)) continue;
    const rank = ({ doubt, ...state }: Reading) =>
      (isBetter(state, base) ? 4 : 0) + (doubt?.importance ?? 0);
    if (!found || rank(reading) > rank(found)) found = reading;
  }
  return found?.doubt && { ...found.doubt, isTie: !isBetter(found, base) };
}
