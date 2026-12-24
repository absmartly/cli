import {
  CRITICAL_SECTIONS,
  TIMELINE_SECTION,
  isTemplateHeading,
  parseExperimentMarkdown,
} from './parser.js';
import { pairFences, type Block } from './fences.js';

export interface StoredField {
  /** ID of the custom section field. */
  id: string | undefined;
  title: string;
  section: string;
  type: string | undefined;
  /** The value as stored. */
  value: unknown;
  /** The value as a template gives it: user fields hold emails. */
  text: string;
  /** The text in an exported template, when that is not `text`. */
  exported?: string;
}

type Row = Record<string, unknown>;

/** Emails by user ID, from the users the experiment names. */
function emailsOf(experiment: Row): Map<number, string> {
  const emails = new Map<number, string>();
  const add = (user: Row | undefined, rowId?: unknown) => {
    const id = (rowId ?? user?.user_id ?? user?.id) as number | undefined;
    if (id && user?.email) emails.set(id, user.email as string);
  };
  for (const owner of (experiment.owners as Row[] | undefined) ?? [])
    add(owner.user as Row | undefined, owner.user_id);
  add(experiment.created_by as Row | undefined);
  add(experiment.updated_by as Row | undefined);
  return emails;
}

/** The custom field values of an experiment, in the order of the UI. */
export function storedFields(experiment: Row, warnings: string[] = []): StoredField[] {
  const values = experiment.custom_section_field_values;
  if (!Array.isArray(values)) return [];
  const emails = emailsOf(experiment);
  const fieldOf = (entry: Row) => entry.custom_section_field as Row | undefined;
  const sectionOf = (entry: Row) => fieldOf(entry)?.custom_section as Row | undefined;
  const order = (row: Row | undefined) => (row?.order_index as number | undefined) ?? 0;
  return [...(values as Row[])]
    .sort(
      (a, b) => order(sectionOf(a)) - order(sectionOf(b)) || order(fieldOf(a)) - order(fieldOf(b))
    )
    .map((entry) => {
      const field = fieldOf(entry) ?? {};
      const title = (field.title as string | undefined) ?? '';
      const type = (entry.type ?? field.type) as string | undefined;
      const id = entry.experiment_custom_section_field_id ?? entry.field_id ?? field.id;
      let text = entry.value == null ? '' : String(entry.value);
      if (type === 'user' && text) {
        try {
          const selected = (JSON.parse(text).selected as Array<{ userId: number }>) ?? [];
          text = selected.map(({ userId }) => emails.get(userId) ?? `user:${userId}`).join(', ');
        } catch {
          warnings.push(`Custom field "${title}" has non-JSON user value, keeping raw value`);
        }
      }
      return {
        id: id === undefined ? undefined : String(id),
        title,
        section: (sectionOf(entry)?.title as string) || 'Custom Fields',
        type,
        value: entry.value,
        text,
      };
    });
}

/** The fields as `##` sections. A title that repeats would replace the earlier section. */
function sectionsMarkdown(fields: StoredField[], texts: string[], renamed: Set<string>): string {
  const sections = new Map<string, string>();
  fields.forEach(({ title, section }, index) => {
    // The parser goes by the title of a field, not by its section.
    const name = renamed.has(section) ? 'Custom Fields' : section;
    const field = `\n### ${title}\n\n${texts[index]!}\n`;
    sections.set(name, (sections.get(name) ?? '') + field);
  });
  return [...sections].map(([name, body]) => `\n## ${name}\n${body}`).join('');
}

const STUB = '---\nname: x\n---\n\n## Variants\n\n### variant_0\n\nname: x\n';

/** True when the parser reads exactly these texts; it never keeps outer whitespace. */
function readsBack(markdown: string, expected: Map<string, string>): boolean {
  try {
    const { name, variants, custom_fields } = parseExperimentMarkdown(STUB + markdown);
    return (
      name === 'x' &&
      variants?.length === 1 &&
      Object.keys(custom_fields!).every((title) => expected.has(title)) &&
      [...expected].every(([title, text]) => (custom_fields![title] ?? '') === text.trim())
    );
  } catch {
    return false;
  }
}

function readsBackAlone(text: string, isLast: boolean): boolean {
  const rest = isLast ? '' : '\n### C\n\nc\n\n## Other\n\n### D\n\nd\n';
  return readsBack(
    `\n## Fields\n\n### A\n\na\n\n### B\n\n${text}\n${rest}`,
    new Map([
      ['A', 'a'],
      ['B', text],
      ...(isLast
        ? []
        : ([
            ['C', 'c'],
            ['D', 'd'],
          ] as const)),
    ])
  );
}

const FENCE = /`{3,}|~{3,}/;
const fenceLength = (line: string) => FENCE.exec(line)?.[0].length ?? 0;

/**
 * Closes an open block, and gives the blocks that the parser may reject other
 * fences: `~~~` around template headings, and longer ones around their own kind.
 */
function refence(text: string): string {
  const lines = text.split('\n');
  const { byNumber } = pairFences(lines);
  const result = [...lines];
  for (const block of byNumber.values()) {
    const { from, to } = block;
    const inner = lines.slice(from + 1, to);
    const char = inner.some((line) => isTemplateHeading(line, false)) ? '~' : block.char;
    if (to !== undefined && !needsNewFences(block, fenceLength(lines[to]!)) && char === block.char)
      continue;
    const runs = inner.filter((line) => line.includes(char.repeat(3))).map(fenceLength);
    const fence = char.repeat(runs.reduce((longest, run) => Math.max(longest, run + 1), 3));
    result[from] = lines[from]!.replace(FENCE, fence);
    if (to !== undefined) result[to] = lines[to]!.replace(FENCE, fence);
    else result.push(' '.repeat(lines[from]!.search(FENCE)) + fence);
  }
  return result.join('\n');
}

const needsNewFences = ({ nested, length }: Block, closing: number) =>
  nested !== undefined || closing > length;

/** Headings outside code that the parser would split at. A tab keeps `##` a heading in Markdown. */
function escapeHeadings(text: string): string {
  const lines = text.split('\n');
  const { blocks } = pairFences(lines);
  return lines
    .map((line, index) =>
      blocks[index]
        ? line
        : line.replace(/^(\s*##) +/, '$1\t').replace(/#{3,}/g, (run) => run.replace(/#/g, '\\#'))
    )
    .join('\n');
}

/** Text without any fence or heading, which the parser always keeps. */
const plain = (text: string) =>
  escapeHeadings(
    text
      .split('\n')
      .map((line) => line.replace(/`{3,}|~{3,}/g, '\\$&'))
      .join('\n')
  );

/**
 * The text to export for each field: the stored one unless the parser would
 * read it differently. Never fails, so that one odd field does not block the rest.
 */
export function exportFields(all: StoredField[]): {
  texts: string[];
  markdown: string;
  warnings: string[];
} {
  const fields = all.filter(({ title }) => title);
  if (fields.length === 0) return { texts: [], markdown: '', warnings: [] };
  const stored = fields.map(({ text }) => text);
  const renamed = new Set(CRITICAL_SECTIONS);
  const texts = [...stored];
  const warnings: string[] = [];
  const isReadBack = (candidates = texts) =>
    readsBack(
      sectionsMarkdown(fields, candidates, renamed),
      new Map(fields.map(({ title }, index) => [title.trim(), candidates[index]!]))
    );
  const rewrite = (matches: (text: string) => boolean) =>
    texts.forEach((text, index) => {
      if (matches(text)) texts[index] = plain(stored[index]!);
    });

  if (fields.length > 0 && !isReadBack()) {
    // A timeline section may hold entries, which are not fields.
    renamed.add(TIMELINE_SECTION);
  }
  if (fields.length > 0 && !isReadBack()) {
    stored.forEach((text, index) => {
      const candidates = [text, refence(text), escapeHeadings(text), escapeHeadings(refence(text))];
      const isLast = index === stored.length - 1;
      texts[index] = candidates.find((c) => readsBackAlone(c, isLast)) ?? plain(text);
    });
    // Fences that are fine in one field can be unclear next to those of another.
    const hasOddBlock = (text: string) =>
      [...pairFences(text.split('\n')).byNumber.values()].some(({ isOdd }) => isOdd);
    // An odd title is not the fault of the texts.
    const canReadBack = isReadBack(texts.map(() => 'x'));
    if (canReadBack && !isReadBack()) rewrite(hasOddBlock);
    if (canReadBack && !isReadBack()) rewrite((text) => FENCE.test(text));
  }
  fields.forEach(({ title }, index) => {
    if (texts[index] !== stored[index]) {
      warnings.push(
        `Custom field "${title}" has code blocks or headings that a template cannot hold as they are; ` +
          'they are written differently in the export'
      );
    }
    if (fields.findIndex((other) => other.title.trim() === title.trim()) < index)
      warnings.push(
        `Custom field "${title}" exists more than once; a template keeps only the last`
      );
  });
  return { texts, markdown: sectionsMarkdown(fields, texts, renamed), warnings };
}

/** The fields with the text that an export has for them, to recognise it in a file. */
export function withExportedText(fields: StoredField[]): StoredField[] {
  const titled = fields.filter(({ title }) => title);
  const { texts } = exportFields(titled);
  return titled.map((field, index) => ({ ...field, exported: texts[index]! }));
}
