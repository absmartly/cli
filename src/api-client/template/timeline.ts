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

export interface Fences {
  /** Per line, the number (from 1) of the code block it is in; 0 outside one. */
  clear: number[];
  /**
   * Lines of blocks that may start at a stray fence, so what they hold may be
   * real. They are 0 in `clear`.
   */
  unclear: boolean[];
}

/**
 * Finds closed fenced code blocks, delimiters included. A stray fence pairs
 * with the next block's opener or closer and so shifts every pair after it,
 * until a block holds another opener, closes with a longer fence, or is never
 * closed. Any of these puts all blocks before it in doubt.
 */
export function fencedLines(lines: string[]): Fences {
  const delimiters = lines.map((line) => {
    const match = FENCE_OPEN.exec(line.trimEnd());
    if (!match) return undefined;
    const fence = match[1]!;
    const info = match[2]!;
    if (fence[0] === '`' && info.includes('`')) return undefined;
    return { char: fence[0] as '`' | '~', length: fence.length, closes: info === '' };
  });

  const canClose = new Array<boolean>(lines.length).fill(false);
  const longestClose = { '`': 0, '~': 0 };
  for (let i = lines.length - 1; i >= 0; i--) {
    const delimiter = delimiters[i];
    if (!delimiter) continue;
    const { char, length, closes } = delimiter;
    canClose[i] = longestClose[char] >= length;
    if (closes) longestClose[char] = Math.max(longestClose[char], length);
  }

  const blocks: Array<{ from: number; to: number }> = [];
  let lastDoubt = -1;
  let open: { char: string; length: number; from: number } | undefined;
  for (const [i, delimiter] of delimiters.entries()) {
    if (!delimiter) continue;
    if (!open) {
      if (canClose[i]) open = { ...delimiter, from: i };
      else lastDoubt = i;
    } else if (delimiter.char === open.char && delimiter.length >= open.length) {
      if (!delimiter.closes || delimiter.length > open.length) lastDoubt = i;
      if (delimiter.closes) {
        blocks.push({ from: open.from, to: i });
        open = undefined;
      }
    }
  }

  const clear = new Array<number>(lines.length).fill(0);
  const unclear = new Array<boolean>(lines.length).fill(false);
  for (const [index, { from, to }] of blocks.entries()) {
    if (from < lastDoubt) unclear.fill(true, from, to + 1);
    else clear.fill(index + 1, from, to + 1);
  }
  return { clear, unclear };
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
      `${label}: time is required (to quote the heading in a note, put it in a fenced code block)`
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
export function parseTimeline(content: string, fenced?: number[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  let current: { action: TimelineAction; lines: string[] } | undefined;
  const flush = () => {
    if (current) entries.push(parseEntry(current.action, current.lines, entries.length + 1));
  };

  const lines = content.split('\n');
  fenced ??= fencedLines(lines).clear;
  for (const [index, line] of lines.entries()) {
    const action = fenced[index] ? undefined : actionOf(line);
    // Inside an entry, an action-named heading with no metadata is a heading
    // in the note text. With metadata it is an entry, so that a forgotten time
    // is an error rather than a lifecycle action lost in the previous note.
    if (action && (!current || metadataKeysAt(lines, index + 1).size > 0)) {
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

/** Keys of the metadata block that starts at `from`, after any blank lines. */
function metadataKeysAt(lines: string[], from: number): Set<string> {
  const keys = new Set<string>();
  let index = from;
  while (index < lines.length && lines[index]!.trim() === '') index++;
  for (; index < lines.length; index++) {
    const metadata = metadataOf(lines[index]!);
    if (!metadata) break;
    keys.add(metadata.key);
  }
  return keys;
}

/**
 * True when a timeline entry starts at `lines[index]`: an action heading with
 * metadata, even if its `time:` is missing.
 */
export function startsEntry(lines: string[], index: number): boolean {
  return actionOf(lines[index]!) !== undefined && metadataKeysAt(lines, index + 1).size > 0;
}

/**
 * True when the code fence at `lines[index]` separates an entry's heading or
 * metadata from (more) metadata, which would then be read as note text.
 */
export function splitsEntry(lines: string[], index: number): boolean {
  if (!FENCE_OPEN.test(lines[index]!) || metadataKeysAt(lines, index + 1).size === 0) return false;
  if (index > 0 && metadataOf(lines[index - 1]!)) return true;
  let previous = index - 1;
  while (previous >= 0 && lines[previous]!.trim() === '') previous--;
  return previous >= 0 && actionOf(lines[previous]!) !== undefined;
}

/**
 * True when the `## Timeline` body in `lines[from, to)` is a timeline rather
 * than a custom section of that name with a field called e.g. Start. Both
 * start with an action heading. Normally that entry must have a `time:` line;
 * for an import any entry with metadata is enough, so that a malformed
 * timeline is reported instead of read as custom fields.
 */
export function looksLikeTimeline(
  lines: string[],
  from: number,
  to: number,
  forImport: boolean
): boolean {
  let first = from;
  while (first < to && lines[first]!.trim() === '') first++;
  // For an import, a fence before the first entry is an error in parseTimeline.
  const isFence = first < to && forImport && FENCE_OPEN.test(lines[first]!);
  if (first === to || !(isFence || actionOf(lines[first]!))) return false;
  if (!forImport) return metadataKeysAt(lines, first + 1).has('time');
  const { clear } = fencedLines(lines.slice(first, to));
  return clear.some(
    (block, i) => (!block && startsEntry(lines, first + i)) || splitsEntry(lines, first + i)
  );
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
    const fenced = fencedLines(lines).clear;
    for (const [index, line] of lines.entries()) {
      if (fenced[index]) continue;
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
