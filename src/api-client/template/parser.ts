import { splitFrontmatter } from './frontmatter.js';
import {
  fencedLines,
  looksLikeTimeline,
  parseTimeline,
  sectionTitle,
  splitsEntry,
  startsAnyEntry,
  startsEntry,
  startsTimedEntry,
  type Fences,
  type TimelineEntry,
} from './timeline.js';

export const TIMELINE_SECTION = 'Timeline';
// Not a possible title, so a custom section named Timeline is kept next to it.
const IGNORED_TIMELINE = `## ${TIMELINE_SECTION}`;
// Sections the parser or the generated template always uses. Import warns when
// a timeline note holds one of these headings (see timelineSectionWarnings).
export const KNOWN_BODY_SECTIONS = [
  'Variants',
  'Audience',
  'Description',
  'Basic Info',
  'Runtime',
  'Traffic',
  'Unit & Application',
  'Metrics',
  'Custom Fields',
];
const isKnownSection = (line: string) => KNOWN_BODY_SECTIONS.includes(sectionTitle(line) ?? '');
const isTimelineHeading = (line: string) => sectionTitle(line) === TIMELINE_SECTION;
// Losing one of these silently would send the default variants or audience.
const CRITICAL_SECTIONS = new Set(['Variants', 'Audience']);

// Titles this parser knows may be indented, as in Markdown; a custom title must
// start the line, so indented `## ` text in a field value stays there. Headings
// in code fences count too: a stray fence must not hide a real section.
const isKnownHeading = (line: string) => isKnownSection(line) || isTimelineHeading(line);
const isHeading = (line: string) => line.startsWith('## ') || isKnownHeading(line);
const isSubheading = (line: string) => /^ {0,3}###/.test(line);

/** Index of the next line at or after `from` that matches (or lines.length). */
function nextLine(lines: string[], from: number, matches: (line: string) => boolean): number {
  let index = from;
  while (index < lines.length && !matches(lines[index]!)) index++;
  return index;
}

/** Reports a problem caused by a stray fence at the given line: throws or warns. */
type Report = (line: number, message: string) => void;

/**
 * End of the Variants section starting at `from`: the next `## ` line that is
 * not in a variant's code block (a YAML comment, or a quoted example with more
 * variants after it). When a stray fence makes that unclear and ending there
 * would lose part of a variant, it is an error.
 */
function variantsEnd(lines: string[], from: number, file: Fences, report: Report): number {
  let localEnd = nextLine(lines, from, isKnownHeading);
  while (file.clear[localEnd]) localEnd = nextLine(lines, localEnd + 1, isKnownHeading);
  const local = fencedLines(lines.slice(from, localEnd));
  let index = nextLine(lines, from, isHeading);
  while (index < lines.length) {
    const known = isKnownHeading(lines[index]!);
    const quoted = file.clear[index]! > 0 || (!known && local.clear[index - from]! > 0);
    const unclear = known ? file.unclear[index] : local.unclear[index - from];
    if (!quoted && !unclear) return index;

    let next = nextLine(lines, index + 1, isHeading);
    while (file.clear[next]) next = nextLine(lines, next + 1, isHeading);
    const rest = lines.slice(index + 1, next);
    const cutsVariants = rest.some(
      (line, i) => /^### variant_\d+\s*$/.test(line) && !file.clear[index + 1 + i]
    );
    // An unknown title with no fields under it is a comment, not a section.
    const losesText = cutsVariants || (!known && !rest.some(isSubheading));
    if (unclear && losesText) {
      report(
        index,
        `"${lines[index]!.trim()}" in ## Variants is in an unclear code block; ` +
          'close the stray fence, or remove the heading'
      );
    }
    if (unclear || (known && !cutsVariants)) return index;
    index = next;
  }
  return index;
}

/**
 * End of the Audience section starting at `from`, past any quoted example. A
 * heading that a stray fence makes unclear must not cut it off from its JSON.
 */
function audienceEnd(lines: string[], from: number, file: Fences, report: Report): number {
  let end = nextLine(lines, from, isHeading);
  while (file.clear[end]) end = nextLine(lines, end + 1, isHeading);
  if (file.unclear[end] && !findJsonFenceBody(lines.slice(from, end).join('\n'))) {
    report(
      end,
      `"${lines[end]!.trim()}" after ## Audience is in an unclear code block, and no JSON block ` +
        'comes before it; close the stray fence'
    );
  }
  return end;
}

/** A stray fence in or before the Audience block must not end up in the audience. */
function checkAudience(audience: string | undefined, isUnclear: boolean): string | undefined {
  if (!audience) return undefined;
  if (audience.split('\n').some((line) => /^\s*(?:```|~~~)/.test(line))) {
    return 'The ## Audience JSON block holds another code fence; remove the stray fence';
  }
  if (!isUnclear) return undefined;
  try {
    JSON.parse(audience);
    return undefined;
  } catch {
    return 'The ## Audience block is not valid JSON, and a stray code fence makes it unclear; close the stray fence';
  }
}

import {
  findJsonFenceBody,
  matchCustomFields,
  matchListItem,
  matchVariantKeyValue,
} from './scan.js';

export interface VariantTemplate {
  variant?: number;
  name: string;
  config?: string;
  screenshot?: string;
  screenshot_id?: number;
  screenshot_label?: string;
}

export interface ExperimentTemplate {
  name?: string;
  display_name?: string;
  type?: string;
  state?: string;
  percentage_of_traffic?: number;
  percentages?: string;
  unit_type?: string;
  application?: string;
  primary_metric?: string;
  secondary_metrics?: string[];
  guardrail_metrics?: string[];
  exploratory_metrics?: string[];
  owners?: string[];
  owner_id?: number;
  teams?: string[];
  tags?: string[];
  audience?: string;
  variants?: VariantTemplate[];
  custom_fields?: Record<string, string>;
  analysis_type?: string;
  required_alpha?: string;
  required_power?: string;
  baseline_participants?: string;
  minimum_detectable_effect?: string;
  baseline_primary_metric_mean?: string;
  baseline_primary_metric_stdev?: string;
  group_sequential_futility_type?: string;
  group_sequential_analysis_count?: string;
  group_sequential_min_analysis_interval?: string;
  group_sequential_first_analysis_interval?: string;
  group_sequential_max_duration_interval?: string;
  secondary_metric_analysis_type?: string;
  fully_sequential_max_duration_interval?: string;
  randomization_type?: string;
  switchback_cluster?: string;
  switchback_cluster_values?: string[] | string;
  switchback_period?: string;
  switchback_duration?: string;
  switchback_burn_in?: string;
  switchback_burn_out?: string;
  switchback_carryover?: string;
  switchback_estimand?: string;
  holdout_type?: string;
  holdout_percentage?: number;
  holdout_duration_months?: number | null;
  holdout_restart_automatically?: boolean;
  holdout_inclusion?: string;
  holdout_participation?: string[] | string;
  /** Only set when parsing for an import. */
  timeline?: TimelineEntry[];
  /** Parser metadata: warnings to show with those of the payload. */
  parse_warnings?: string[];
  iteration?: number;
  source?: string;
  seed?: string;
  traffic_seed?: string;
  datasource?: string;
  note?: string;
}

/**
 * Largest template accepted, in UTF-16 code units. Real templates are a few
 * KB; inline data: screenshots can add a few MB. Every stage below is linear,
 * so this only caps the memory a single untrusted template can claim.
 */
export const MAX_TEMPLATE_LENGTH = 10 * 1024 * 1024;

export interface ParseTemplateOptions {
  /**
   * Parsing for experiments import, the only command that reads `## Timeline`:
   * a malformed one is an error. Otherwise a timeline is ignored with a
   * warning and never causes an error.
   */
  forImport?: boolean;
  ignoreTimeline?: boolean;
  /** Leave out the default percentages, e.g. for a file of overrides. */
  omitDefaults?: boolean;
  /** An explicit type (e.g. --type); it wins over the file's own type. */
  type?: string | undefined;
  /** Type used when neither `type` nor the file sets one (default test). */
  defaultType?: string | undefined;
  /**
   * Collects warnings: `type` overriding a different type in the file, and
   * sections lost with an ignored timeline.
   */
  warnings?: string[] | undefined;
}

/** Line of the first `## Timeline` holding an entry with a recognisable time, or -1. */
function findTimeline(lines: string[], file: Fences): number {
  for (let index = nextLine(lines, 0, isTimelineHeading); index < lines.length; ) {
    const end = nextLine(lines, index + 1, isHeading);
    if (!file.clear[index]) {
      for (let i = index + 1; i < end; i++) if (startsTimedEntry(lines, i)) return index;
    }
    index = nextLine(lines, end, isTimelineHeading);
  }
  return -1;
}

export function parseExperimentMarkdown(
  content: string,
  options: ParseTemplateOptions = {}
): ExperimentTemplate {
  if (content.length > MAX_TEMPLATE_LENGTH) {
    throw new Error(
      `Template content is ${content.length} characters; the limit is ${MAX_TEMPLATE_LENGTH}`
    );
  }
  let data: Record<string, unknown>;
  let markdownContent: string;
  try {
    const parsed = splitFrontmatter(content);
    data = parsed.data;
    markdownContent = parsed.content;
  } catch (error) {
    throw new Error(
      `Invalid YAML frontmatter in template content\n` +
        `${error instanceof Error ? error.message : error}`
    );
  }

  const template: ExperimentTemplate = {
    ...(!options.omitDefaults && { percentages: '50/50' }),
    variants: [],
    custom_fields: {},
  };

  const sections = new Map<string, { from: number; to: number }>();
  const lines = markdownContent.split('\n');
  let file = fencedLines(lines);
  const ignoredTimeline = options.forImport ? -1 : findTimeline(lines, file);
  const parseWarnings: string[] = [];
  if (ignoredTimeline !== -1) {
    parseWarnings.push(`## ${TIMELINE_SECTION} is only used by experiments import and is ignored`);
    // Fences in the timeline must not put the sections before it in doubt.
    const before = fencedLines(lines.slice(0, ignoredTimeline));
    const after = fencedLines(lines.slice(ignoredTimeline));
    file = {
      clear: before.clear.concat(after.clear),
      unclear: before.unclear.concat(after.unclear),
      doubt: before.doubt,
    };
  }
  const report: Report = (line, message) => {
    if (ignoredTimeline === -1 || line < ignoredTimeline) throw new Error(message);
    parseWarnings.push(message);
  };
  let timeline: { from: number; fences: Fences } | undefined;

  for (let index = nextLine(lines, 0, isHeading); index < lines.length; ) {
    const from = index + 1;
    const title = lines[index]!.replace('## ', '').trim();
    // Only a real section reaches past quoted headings; those stay linear to scan.
    const quoted = file.clear[index]! > 0;
    const end =
      title === 'Variants' && !quoted
        ? variantsEnd(lines, from, file, report)
        : nextLine(lines, from, isHeading);
    // Notes may hold their own `##` headings, so a timeline runs to the end.
    if (
      options.forImport &&
      isTimelineHeading(lines[index]!) &&
      !quoted &&
      looksLikeTimeline(lines, from, end)
    ) {
      timeline = { from, fences: fencedLines(lines.slice(from)) };
      checkTimelineHeadings(lines.slice(from), timeline.fences, options);
      break;
    }
    const earlier = CRITICAL_SECTIONS.has(title) ? sections.get(title) : undefined;
    const earlierAt = (earlier?.from ?? 0) - 1;
    if (earlier && (file.unclear[index] || file.unclear[earlierAt])) {
      report(
        index,
        `The template has more than one ## ${title}, and a stray code fence makes it unclear ` +
          'which one is an example; close the stray fence'
      );
    }
    // A quoted example does not replace the real section.
    const isExample =
      earlier &&
      // Nor does an indented heading, which may be text.
      (/^\s/.test(lines[index]!) ||
        (quoted && !file.clear[earlierAt]) ||
        (file.unclear[index] && !file.unclear[earlierAt]));
    const to = title === 'Audience' && !quoted ? audienceEnd(lines, from, file, report) : end;
    const key = index === ignoredTimeline ? IGNORED_TIMELINE : title;
    if (key && !isExample) sections.set(key, { from, to });
    index = end;
  }

  for (const [key, value] of Object.entries(data)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    (template as Record<string, unknown>)[key] = value;
  }

  template.custom_fields = { ...template.custom_fields };

  for (const [sectionName, { from, to }] of sections) {
    const section = sectionText(lines.slice(from, to));
    if (sectionName === 'Audience') {
      const problem = checkAudience(
        findJsonFenceBody(section.content),
        file.unclear.slice(from, to).includes(true)
      );
      if (problem) report(from, problem);
    }
    // Entries of an ignored timeline, or in a note after it, are not custom
    // fields. Anything doubtful is kept as one, so no custom section is lost.
    const isEntry =
      sectionName === IGNORED_TIMELINE
        ? startsAnyEntry
        : ignoredTimeline !== -1 && from > ignoredTimeline
          ? startsTimedEntry
          : undefined;
    applySection(template, sectionName, section, isEntry);
  }

  const fileType = template.type;
  if (options.type !== undefined && fileType !== undefined && fileType !== options.type) {
    options.warnings?.push(
      `The template sets type "${fileType}"; using "${options.type}" from --type instead`
    );
  }
  template.type = options.type ?? fileType ?? options.defaultType ?? 'test';

  if (timeline && !options.ignoreTimeline) {
    template.timeline = parseTimeline(lines.slice(timeline.from).join('\n'), timeline.fences.clear);
  }

  delete template.parse_warnings;
  if (parseWarnings.length > 0) template.parse_warnings = parseWarnings;

  if (template.percentage_of_traffic !== undefined) {
    template.percentage_of_traffic = parseTrafficPercentage(template.percentage_of_traffic);
  }

  return template;
}

/**
 * Checks the headings in a timeline's lines. Variants and Audience must not
 * follow it, and an unclear code block must not hold them or an entry. Sections
 * lost with an ignored timeline get a warning.
 */
function checkTimelineHeadings(
  lines: string[],
  { clear, doubt }: Fences,
  options: ParseTemplateOptions
): void {
  for (const [index, line] of lines.entries()) {
    if (clear[index]) continue;
    if (!options.ignoreTimeline && splitsEntry(lines, index)) {
      throw new Error(
        `A code fence in ## ${TIMELINE_SECTION} cuts off the metadata after it; close or remove the stray fence`
      );
    }
    const title = sectionTitle(line);
    const isCritical = title !== undefined && CRITICAL_SECTIONS.has(title);
    const isDoubtful = doubt !== undefined && index >= doubt.from && index <= doubt.to;
    if (isDoubtful && (isCritical || (!options.ignoreTimeline && startsEntry(lines, index)))) {
      throw new Error(
        `"${line.trim()}" after ## ${TIMELINE_SECTION} is in an unclear code block; close the stray fence, ` +
          (isCritical ? `move the section above ## ${TIMELINE_SECTION}, ` : '') +
          'or quote it with a longer or ~~~ fence'
      );
    }
    if (isCritical) {
      throw new Error(
        `## ${TIMELINE_SECTION} must be the last section; move ## ${title} above it, ` +
          'or put it in a code block if it is part of a note'
      );
    }
    if (title && options.ignoreTimeline) {
      options.warnings?.push(
        `"## ${title}" after ## ${TIMELINE_SECTION} is ignored; if it is a template section, move it above`
      );
    }
  }
}

/** A section's text and copies with parts blanked out; offsets are the same in all. */
interface SectionText {
  content: string;
  /** Without fenced code. */
  unfenced: string;
  /** Without the fences that hold template headings: those are quoted examples, not fields. */
  withoutExamples: string;
}

function sectionText(lines: string[]): SectionText {
  const { clear } = fencedLines(lines);
  const examples = new Set(
    clear.filter((_, i) => isSubheading(lines[i]!) || isKnownSection(lines[i]!))
  );
  const text = (isBlanked: (block: number) => boolean) =>
    lines.map((line, i) => (isBlanked(clear[i]!) ? ' '.repeat(line.length) : line)).join('\n') +
    '\n';
  return {
    content: text(() => false),
    unfenced: text((block) => block > 0),
    withoutExamples: text((block) => block > 0 && examples.has(block)),
  };
}

type IsEntry = (lines: string[], index: number) => boolean;

/** Applies one `## ` body section to the template, leaving out fields that `isEntry` matches. */
function applySection(
  template: ExperimentTemplate,
  sectionName: string,
  section: SectionText,
  isEntry?: IsEntry
): void {
  if (sectionName === 'Variants' && section.unfenced.includes('###')) {
    template.variants = parseVariants(section);
    return;
  }

  if (sectionName === 'Audience') {
    const audience = findJsonFenceBody(section.content);
    if (audience) template.audience = audience.trim();
    return;
  }

  if (CRITICAL_SECTIONS.has(sectionName)) return;

  if (section.unfenced.includes('###')) {
    // Merge in place: spreading into a new object per section is quadratic
    // in the number of sections.
    Object.assign(template.custom_fields!, parseCustomFields(section, isEntry));
    return;
  }

  // Keys in a fence count, but the ones outside win.
  applyKeyValues(template, section.withoutExamples);
  applyKeyValues(template, section.unfenced);
}

/** Sets a template field from each `key: value` line. */
function applyKeyValues(template: ExperimentTemplate, sectionContent: string): void {
  // `\w` already includes `_`; the old `(\w+(?:_\w+)*)` matched the same
  // keys but backtracked exponentially on `a_a_a_..._a` lines with no colon.
  const keyValuePattern = /^(\w+):[^\S\n]*(.*)$/gm;
  let match;
  while ((match = keyValuePattern.exec(sectionContent)) !== null) {
    const matchedKey = match[1];
    const matchedValue = match[2];
    if (matchedKey) {
      const key = matchedKey.toLowerCase();
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const value = matchedValue ? matchedValue.trim() : '';
      if (value) {
        (template as Record<string, unknown>)[key] = value;
      } else {
        const listItems = parseInlineList(sectionContent, match.index + match[0].length);
        if (listItems.length > 0) {
          (template as Record<string, unknown>)[key] = listItems;
        }
      }
    }
  }
}

// Section values are plain text, unlike YAML frontmatter. The API types
// percentage_of_traffic as an integer and returns HTTP 500 for a string, so it
// is converted here and anything that is not a whole number is rejected.
function parseTrafficPercentage(value: unknown): number {
  const text = String(value).trim();
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || parsed > 100) {
    throw new Error(`percentage_of_traffic must be a whole number from 0 to 100, got "${text}"`);
  }
  return parsed;
}

function parseInlineList(content: string, startOffset: number): string[] {
  const items: string[] = [];
  let lineStart = startOffset;
  while (lineStart <= content.length) {
    const newline = content.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const line = content.slice(lineStart, lineEnd);
    const item = matchListItem(line);
    if (item) {
      items.push(item.trim());
    } else if (line.trim() !== '') {
      break;
    }
    lineStart = lineEnd + 1;
  }
  return items;
}

function parseVariants({ content, unfenced, withoutExamples }: SectionText): VariantTemplate[] {
  const variants: VariantTemplate[] = [];
  const variantPattern = /### variant_(\d+)\s*\n([\s\S]*?)(?=###|$)/g;
  let match;

  while ((match = variantPattern.exec(unfenced)) !== null) {
    const variantNumStr = match[1];
    const variantContent = match[2] ?? '';
    const bodyStart = content.indexOf('\n', match.index) + 1;
    const bodyEnd = match.index + match[0].length;
    if (!variantNumStr || (!variantContent && !content.slice(bodyStart, bodyEnd).trim())) {
      continue;
    }

    const variantNum = parseInt(variantNumStr, 10);
    const variant: VariantTemplate = {
      variant: variantNum,
      name: `variant_${variantNum}`,
    };

    // Fenced lines are read as in applySection.
    applyVariantLines(variant, withoutExamples.slice(bodyStart, bodyEnd));
    applyVariantLines(variant, variantContent);

    variants.push(variant);
  }

  return variants;
}

/** Reads a variant's fields from its body. */
function applyVariantLines(variant: VariantTemplate, body: string): void {
  for (const line of body.split('\n')) {
    const imageMatch = /^!\[([^\]]*)\]\((.+)\)$/.exec(line.trim());
    if (imageMatch) {
      const alt = imageMatch[1] ?? '';
      const path = imageMatch[2] ?? '';
      if (path) {
        variant.screenshot = path;
        if (alt) variant.screenshot_label = alt;
      }
      continue;
    }

    const keyValueMatch = matchVariantKeyValue(line);
    if (keyValueMatch) {
      const [matchedKey, matchedValue] = keyValueMatch;
      if (matchedValue) {
        const key = matchedKey.toLowerCase();
        const value = matchedValue.trim();
        if (key === 'name') variant.name = value;
        else if (key === 'config') variant.config = value;
        else if (key === 'screenshot') variant.screenshot = value;
        else if (key === 'screenshot_id') {
          const parsed = parseInt(value, 10);
          if (!isNaN(parsed)) variant.screenshot_id = parsed;
        }
      }
    }
  }
}

function parseCustomFields(
  { content, unfenced }: SectionText,
  isEntry?: IsEntry
): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [matchedName, matchedValue] of matchCustomFields(content, unfenced)) {
    if (isEntry?.([`### ${matchedName}`, ...matchedValue.split('\n')], 0)) continue;
    if (matchedName && matchedValue) {
      const fieldName = matchedName.trim();
      const fieldValue = matchedValue.trim();
      fields[fieldName] = fieldValue;
    }
  }

  return fields;
}
