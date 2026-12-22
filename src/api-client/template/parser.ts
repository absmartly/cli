import { splitFrontmatter } from './frontmatter.js';
import {
  fencedLines,
  looksLikeTimeline,
  parseTimeline,
  sectionTitle,
  type TimelineEntry,
} from './timeline.js';

export const TIMELINE_SECTION = 'Timeline';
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
// Too costly to lose in a timeline note, so an error after the timeline.
const SECTIONS_REJECTED_AFTER_TIMELINE = ['Variants', 'Audience'];
// A standalone ```json opener after ## Audience belongs to that section.
// This is stronger evidence of structure than a bare heading. In ambiguous
// input prefer the Audience block; use a longer or tilde outer fence to quote it.
const isAudienceFence = (line: string, previousNonblank: string) =>
  sectionTitle(previousNonblank) === 'Audience' && /^ {0,3}```json$/.test(line);

// Lines marked in `fenced` (see fencedLines) are text, not headings. Titles this
// parser knows may be indented, as in Markdown; a custom title must start the
// line, so indented `## ` text in a field value stays there.
const isHeading = (lines: string[], fenced: number[], i: number) =>
  !fenced[i] &&
  (lines[i]!.startsWith('## ') || isKnownSection(lines[i]!) || isTimelineHeading(lines[i]!));

/** Index of the next `## ` heading at or after `from` (or lines.length). */
function nextHeading(lines: string[], fenced: number[], from: number): number {
  let index = from;
  while (index < lines.length && !isHeading(lines, fenced, index)) index++;
  return index;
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
  timeline?: TimelineEntry[];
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
   * Parsing for experiments import: a malformed `## Timeline` is an error.
   * Otherwise a Timeline section whose first entry has no `time:` line is read
   * as a custom section.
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
  const fenced = fencedLines(lines, isAudienceFence);
  let timelineStart: number | undefined;

  for (let index = 0; index < lines.length; index++) {
    if (!isHeading(lines, fenced, index)) continue;
    const end = nextHeading(lines, fenced, index + 1);
    // Notes may hold their own `##` headings, so a timeline runs to the end.
    if (
      isTimelineHeading(lines[index]!) &&
      looksLikeTimeline(lines, index + 1, end, fenced, options.forImport ?? false)
    ) {
      checkSectionsAfterTimeline(lines, fenced, index + 1, options);
      timelineStart = index + 1;
      break;
    }
    const title = lines[index]!.replace('## ', '').trim();
    if (title) sections.set(title, { from: index + 1, to: end });
    index = end - 1;
  }

  for (const [key, value] of Object.entries(data)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    (template as Record<string, unknown>)[key] = value;
  }

  template.custom_fields = { ...template.custom_fields };

  for (const [sectionName, { from, to }] of sections) {
    applySection(template, sectionName, sectionText(lines, fenced, from, to));
  }

  const fileType = template.type;
  if (options.type !== undefined && fileType !== undefined && fileType !== options.type) {
    options.warnings?.push(
      `The template sets type "${fileType}"; using "${options.type}" from --type instead`
    );
  }
  template.type = options.type ?? fileType ?? options.defaultType ?? 'test';

  if (timelineStart !== undefined && !options.ignoreTimeline) {
    template.timeline = parseTimeline(
      lines.slice(timelineStart).join('\n'),
      fenced.slice(timelineStart)
    );
  }

  if (template.percentage_of_traffic !== undefined) {
    template.percentage_of_traffic = parseTrafficPercentage(template.percentage_of_traffic);
  }

  return template;
}

/** Rejects or, when the notes are ignored, warns about template sections in timeline notes. */
function checkSectionsAfterTimeline(
  lines: string[],
  fenced: number[],
  from: number,
  options: ParseTemplateOptions
): void {
  for (let index = from; index < lines.length; index++) {
    if (fenced[index] || !isKnownSection(lines[index]!)) continue;
    const title = sectionTitle(lines[index]!)!;
    if (SECTIONS_REJECTED_AFTER_TIMELINE.includes(title)) {
      throw new Error(
        `## ${TIMELINE_SECTION} must be the last section; move ## ${title} above it, ` +
          'or put it in a code block if it is part of a note'
      );
    }
    if (options.ignoreTimeline) {
      options.warnings?.push(
        `"## ${title}" after ## ${TIMELINE_SECTION} is ignored; if it is a template section, move it above`
      );
    }
  }
}

const KNOWN_BODY_SECTION_NAMES = new Set(['Variants', 'Audience']);

const QUOTED_HEADING = /^ {0,3}##/;

/** A section's text and copies with parts blanked out; offsets are the same in all. */
interface SectionText {
  content: string;
  /** Without fenced code. */
  unfenced: string;
  /** Without the fences that hold headings: those are quoted examples, not fields. */
  withoutExamples: string;
}

function sectionText(lines: string[], fenced: number[], from: number, to: number): SectionText {
  const examples = new Set<number>();
  for (let i = from; i < to; i++) {
    if (fenced[i] && QUOTED_HEADING.test(lines[i]!)) examples.add(fenced[i]!);
  }
  const text = (isBlanked: (block: number) => boolean) =>
    lines
      .slice(from, to)
      .map((line, i) => (isBlanked(fenced[from + i]!) ? ' '.repeat(line.length) : line))
      .join('\n') + '\n';
  return {
    content: text(() => false),
    unfenced: text((block) => block > 0),
    withoutExamples: text((block) => examples.has(block)),
  };
}

/** Applies one `## ` body section to the template. */
function applySection(
  template: ExperimentTemplate,
  sectionName: string,
  section: SectionText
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

  if (KNOWN_BODY_SECTION_NAMES.has(sectionName)) return;

  if (section.unfenced.includes('###')) {
    // Merge in place: spreading into a new object per section is quadratic
    // in the number of sections.
    Object.assign(template.custom_fields!, parseCustomFields(section));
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

function parseCustomFields({ content, unfenced }: SectionText): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [matchedName, matchedValue] of matchCustomFields(content, unfenced)) {
    if (matchedName && matchedValue) {
      const fieldName = matchedName.trim();
      const fieldValue = matchedValue.trim();
      fields[fieldName] = fieldValue;
    }
  }

  return fields;
}
