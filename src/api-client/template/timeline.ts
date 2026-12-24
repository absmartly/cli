export const TIMELINE_ACTIONS = [
  'create',
  'ready',
  'development',
  'start',
  'full_on',
  'stop',
  'archive',
  'unarchive',
  'comment',
] as const;
export type TimelineAction = (typeof TIMELINE_ACTIONS)[number];

export interface TimelineEntry {
  action: TimelineAction;
  /** ISO 8601 date-time with an offset, as written in the template. */
  time: string;
  user?: string;
  id?: string;
  reply_to?: string;
  full_on_variant?: number;
  reason?: string;
  note?: string;
}

const METADATA_KEYS = new Set([
  'time',
  'user',
  'id',
  'reply_to',
  'full_on_variant',
  'reason',
  'note',
]);
// The import endpoint's own check: a full calendar date, hours and minutes,
// optional seconds and fraction, and a mandatory Z or offset.
const FULL_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const ACTION_HEADING = /^ {0,3}###[^\S\n]+(\w+)[^\S\n]*$/;
const METADATA_LINE = /^(\w+):[^\S\n]*(.*)$/;

// Four columns of indentation make a line Markdown code, never a heading.
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/;

/** Title of a `## ` heading, or undefined for any other line (indented code included). */
export function sectionTitle(line: string): string | undefined {
  const text = line.trim();
  return text.startsWith('## ') && !INDENTED_CODE.test(line) ? text.slice(3).trim() : undefined;
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
// Fences with one of these, or with no language, may quote template headings.
// In any other language a `#` line is a comment.
const PROSE_LANGUAGES = new Set(['markdown', 'md', 'mdx', 'text', 'txt', 'plain', 'plaintext']);

interface Delimiter {
  char: '`' | '~';
  length: number;
  /** Without an info string: it can close a block as well as open one. */
  isBare: boolean;
  isCode: boolean;
}

function delimiterOf(line: string): Delimiter | undefined {
  const match = FENCE_OPEN.exec(line.trimEnd());
  if (!match) return undefined;
  const fence = match[1]!;
  const info = match[2]!.trim();
  if (fence[0] === '`' && info.includes('`')) return undefined;
  const language = info.split(/\s/, 1)[0]!.toLowerCase();
  return {
    char: fence[0] as '`' | '~',
    length: fence.length,
    isBare: info === '',
    isCode: info !== '' && !PROSE_LANGUAGES.has(language),
  };
}

/** The fence character of a code fence line, or undefined for any other line. */
export function fenceChar(line: string): '`' | '~' | undefined {
  return delimiterOf(line)?.char;
}

/** True when a fenced block that starts at this line holds code, not quoted Markdown. */
export function opensCode(line: string): boolean {
  return delimiterOf(line)?.isCode ?? false;
}

const closes = (delimiter: Delimiter, open: Delimiter) =>
  delimiter.isBare && delimiter.char === open.char && delimiter.length >= open.length;

/** The quoted fence that is still open after `delimiter`. */
const innerAfter = (inner: Delimiter | undefined, delimiter: Delimiter) =>
  !inner ? delimiter : closes(delimiter, inner) ? undefined : inner;

/** Per line, 0 outside a code block, or the number (from 1) of the line that opens its block. */
export type Blocks = number[];

export interface Fences {
  blocks: Blocks;
  /** Opening line of a block that is never closed. */
  unclosed: number | undefined;
  /**
   * Fences that suggest a stray one, such as one that is never closed, or that
   * opens a block inside another it could close.
   */
  misfits: Set<number>;
  /** Closing backtick fences longer than their opening one: valid, but rarely meant. */
  longClosers: Set<number>;
  /**
   * Blocks, by number, that quote a fence nothing in them closes. The start of
   * a ``` block is a normal thing to quote in a `~~~` one, so it does not count.
   */
  gapped: Set<number>;
}

/** Pairs the code fences as Markdown does; an unclosed block runs to the end. */
export function pairFences(lines: string[]): Fences {
  const blocks = new Array<number>(lines.length).fill(0);
  const misfits = new Set<number>();
  const longClosers = new Set<number>();
  const gapped = new Set<number>();
  let swallowing: number | undefined;
  // Blocks with an unclosed quoted fence or a longer closing one.
  let odd = 0;
  let open: (Delimiter & { at: number }) | undefined;
  // A fence quoted in the open block that no quoted fence closes.
  let inner: Delimiter | undefined;
  let innerTilde: Delimiter | undefined;
  for (const [at, line] of lines.entries()) {
    const delimiter = delimiterOf(line);
    if (delimiter && !open) {
      open = { ...delimiter, at };
      inner = innerTilde = undefined;
      blocks[at] = at + 1;
      continue;
    }
    if (!open) continue;
    blocks[at] = open.at + 1;
    if (!delimiter) continue;
    if (closes(delimiter, open)) {
      if (open.char === '`' ? inner : innerTilde || inner?.char === '~') gapped.add(open.at + 1);
      // The quoted fence could be the real opener, and this block the stray one.
      if (open.char === '~' ? innerTilde : inner?.isBare && inner.char === '`')
        misfits.add(open.at);
      if (open.char === '`' && innerTilde) swallowing ??= open.at;
      const isLonger = delimiter.length > open.length;
      if (isLonger) (delimiter.char === '~' ? misfits : longClosers).add(at);
      if (inner || isLonger) odd++;
      open = undefined;
    } else if (delimiter.char === open.char && delimiter.length >= open.length) {
      misfits.add(at);
    } else {
      inner = innerAfter(inner, delimiter);
      if (delimiter.char === '~') innerTilde = innerAfter(innerTilde, delimiter);
    }
  }
  if (open) misfits.add(open.at);
  // One ``` block that holds an unclosed `~~~` is an example. With another odd
  // block, a stray ``` may have swallowed the start of a `~~~` quote.
  if (swallowing !== undefined && odd > 1) misfits.add(swallowing);
  // Either sign alone is a normal example; both together may be shifted pairs.
  if (gapped.size > 0) for (const at of longClosers) misfits.add(at);
  return { blocks, unclosed: open?.at, misfits, longClosers, gapped };
}

/** True for a real calendar date-time in the import endpoint's strict format. */
export function isFullTimestamp(value: string): boolean {
  const match = FULL_TIMESTAMP.exec(value.trim());
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map((p) => Number(p ?? 0));
  const date = new Date(0);
  date.setUTCFullYear(year!, month! - 1, day!);
  return (
    Number.isFinite(Date.parse(value)) &&
    date.getUTCMonth() === month! - 1 &&
    date.getUTCDate() === day &&
    hour! < 24 &&
    minute! < 60 &&
    second! < 60
  );
}

function actionOf(line: string): TimelineAction | undefined {
  const match = ACTION_HEADING.exec(line);
  const name = match?.[1]?.toLowerCase();
  return (TIMELINE_ACTIONS as readonly string[]).includes(name ?? '')
    ? (name as TimelineAction)
    : undefined;
}

/** Key and value of an entry metadata line, or undefined for any other line. */
function metadataOf(line: string): { key: string; value: string } | undefined {
  if (INDENTED_CODE.test(line)) return undefined;
  const match = METADATA_LINE.exec(line.trim());
  const key = match?.[1]?.toLowerCase();
  return key && METADATA_KEYS.has(key) ? { key, value: match![2]!.trim() } : undefined;
}

function parseEntry(action: TimelineAction, lines: string[], position: number): TimelineEntry {
  const label = `timeline entry ${position} (${action})`;
  const meta: Record<string, string> = {};
  let index = 0;
  // Metadata is the run of known `key: value` lines right after the heading;
  // anything else, including later key: value lines, is note text.
  for (; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === '') {
      if (Object.keys(meta).length === 0) continue;
      break;
    }
    const metadata = metadataOf(line);
    if (!metadata) break;
    meta[metadata.key] = metadata.value;
  }
  while (index < lines.length && lines[index]!.trim() === '') index++;
  const text = lines.slice(index).join('\n');
  // Leading indentation is part of an indented code block.
  const body = INDENTED_CODE.test(text) ? text.trimEnd() : text.trim();

  const time = meta.time;
  if (!time) {
    throw new Error(
      `${label}: time is required (to quote the heading in a note, put it in a ~~~ block)`
    );
  }
  if (!isFullTimestamp(time)) {
    throw new Error(
      `${label}: time "${time}" must be an ISO 8601 date-time with Z or an explicit offset ` +
        '(e.g. 2024-03-01T09:00:00Z)'
    );
  }

  const entry: TimelineEntry = { action, time };
  if (meta.user) entry.user = meta.user;
  if (meta.id) entry.id = meta.id;
  if (meta.reply_to) entry.reply_to = meta.reply_to;
  if (meta.reason) entry.reason = meta.reason;
  if (meta.full_on_variant !== undefined) {
    const variant = Number(meta.full_on_variant);
    if (!Number.isInteger(variant) || variant < 1) {
      throw new Error(
        `${label}: full_on_variant must be an integer of at least 1, got "${meta.full_on_variant}"`
      );
    }
    entry.full_on_variant = variant;
  }
  const note = [meta.note, body].filter(Boolean).join('\n\n');
  if (note) entry.note = note;
  return entry;
}

/**
 * Parses the body of a `## Timeline` section: `### <action>` entries, each
 * with leading `key: value` metadata and free markdown note text.
 */
export function parseTimeline(
  content: string,
  fenced: Blocks = pairFences(content.split('\n')).blocks
): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let current: { action: TimelineAction; lines: string[] } | undefined;
  const flush = () => {
    if (current) entries.push(parseEntry(current.action, current.lines, entries.length + 1));
  };

  const lines = content.split('\n');
  for (const [index, line] of lines.entries()) {
    const action = fenced[index] ? undefined : actionOf(line);
    // Inside an entry, an action-named heading with no metadata is a heading
    // in the note text. With metadata it is an entry, so that a forgotten time
    // is an error rather than a lifecycle action lost in the previous note.
    if (action && (!current || metadataAt(lines, index + 1).size > 0)) {
      flush();
      current = { action, lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else if (line.trim() !== '') {
      throw new Error(
        `The Timeline section must start with an action heading (### ${TIMELINE_ACTIONS.join(', ')})`
      );
    }
  }
  flush();
  return entries;
}

/** The metadata block that starts at `from`, after any blank lines. */
function metadataAt(lines: string[], from: number): Map<string, string> {
  const found = new Map<string, string>();
  let index = from;
  while (index < lines.length && lines[index]!.trim() === '') index++;
  for (; index < lines.length; index++) {
    const metadata = metadataOf(lines[index]!);
    if (!metadata) break;
    found.set(metadata.key, metadata.value);
  }
  return found;
}

/**
 * True when a timeline entry starts at `lines[index]`: an action heading with
 * metadata, even if its `time:` is missing.
 */
export function startsEntry(lines: string[], index: number): boolean {
  return actionOf(lines[index]!) !== undefined && metadataAt(lines, index + 1).size > 0;
}

/**
 * True when the code fence at `lines[index]` separates an entry's heading or
 * metadata from (more) metadata, which would then be read as note text. When
 * all fences pair up, that is a quoted example instead.
 */
export function splitsEntry(
  lines: string[],
  { misfits, longClosers, gapped }: Fences,
  index: number
): boolean {
  if (misfits.size + longClosers.size + gapped.size === 0) return false;
  if (!FENCE_OPEN.test(lines[index]!) || metadataAt(lines, index + 1).size === 0) return false;
  if (index > 0 && metadataOf(lines[index - 1]!)) return true;
  let previous = index - 1;
  while (previous >= 0 && lines[previous]!.trim() === '') previous--;
  return previous >= 0 && actionOf(lines[previous]!) !== undefined;
}

/**
 * True when the `## Timeline` body in `lines[from, to)` is an import timeline
 * rather than a custom section of that name with a field called e.g. Start.
 * Any entry with metadata is enough, so that a malformed timeline is reported
 * instead of read as custom fields.
 */
export function looksLikeTimeline(
  lines: string[],
  fences: Fences,
  from: number,
  to: number
): boolean {
  let first = from;
  while (first < to && lines[first]!.trim() === '') first++;
  // A fence before the first entry is an error in parseTimeline.
  if (first === to || !(FENCE_OPEN.test(lines[first]!) || actionOf(lines[first]!))) return false;
  for (let i = first; i < to; i++) {
    if (!fences.blocks[i] && startsEntry(lines, i)) return true;
    if (splitsEntry(lines, fences, i)) return true;
  }
  return false;
}

// A date-time, or a time relative to the experiment's dates such as
// `start_date - 8d + 12h`, which other tools resolve.
const TIMELINE_TIME =
  /^(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}\S*|(?:[a-z]+(?:_[a-z]+)*_date|now)(?:\s*[+-]\s*\d+[a-z]+)*)$/i;

/** True for a timeline entry at `lines[index]` with a recognisable time. */
export function startsTimedEntry(lines: string[], index: number): boolean {
  return (
    actionOf(lines[index]!) !== undefined &&
    TIMELINE_TIME.test(metadataAt(lines, index + 1).get('time') ?? '')
  );
}

/** True when a recognisable timeline entry starts in `lines[from, to)`, outside code blocks. */
export function hasTimedEntry(
  lines: string[],
  { blocks }: Pick<Fences, 'blocks'>,
  from: number,
  to: number
): boolean {
  for (let i = from; i < to; i++) if (!blocks[i] && startsTimedEntry(lines, i)) return true;
  return false;
}

/**
 * Like looksLikeTimeline when `--timestamps` gives the history, so only custom
 * fields matter: without a recognisable time the section holds custom fields,
 * and an error when it may hold both.
 */
export function isReplacedTimeline(
  lines: string[],
  { blocks }: Fences,
  from: number,
  to: number
): boolean {
  const isTimeline = hasTimedEntry(lines, { blocks }, from, to);
  let isFirst = true;
  for (let i = from; i < to; i++) {
    if (blocks[i] || lines[i]!.trim() === '') continue;
    const isDoubtful = isTimeline
      ? (isFirst || startsEntry(lines, i)) && !startsTimedEntry(lines, i)
      : actionOf(lines[i]!) && /^\d{4}-/.test(metadataAt(lines, i + 1).get('time') ?? '');
    if (isDoubtful) {
      throw new Error(
        `"${lines[i]!.trim()}" in ## Timeline may be a custom field or a timeline entry; ` +
          'give every entry a full time:, or move custom fields to another section'
      );
    }
    isFirst = false;
  }
  return isTimeline;
}

/** True for a `### <action>` heading such as `### create`. */
export function isActionHeading(line: string): boolean {
  return actionOf(line) !== undefined;
}

/**
 * Warnings for `## <title>` lines inside timeline notes that match a known or
 * custom section title. A timeline runs to the end of the template, so such a
 * heading is note text, which is not what was meant if it was written as a
 * template section.
 */
export function timelineSectionWarnings(
  entries: TimelineEntry[],
  sectionTitles: string[]
): string[] {
  const titles = new Set(sectionTitles.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const warnings: string[] = [];
  for (const entry of entries) {
    const lines = (entry.note ?? '').split('\n');
    const { blocks, misfits } = pairFences(lines);
    for (const [index, line] of lines.entries()) {
      // With a stray fence, a section may only look quoted.
      if (blocks[index] && misfits.size === 0) continue;
      const title = sectionTitle(line);
      if (title && titles.has(title.toLowerCase())) {
        warnings.push(
          `"## ${title}" inside the timeline ${entry.action} at ${entry.time} is kept as comment text; ` +
            'if it is a template section, move it above ## Timeline'
        );
      }
    }
  }
  return warnings;
}
