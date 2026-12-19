import { splitFrontmatter } from './frontmatter.js';
import {
  fencedLines,
  looksLikeTimeline,
  parseTimeline,
  timelineEntryBetween,
  type TimelineEntry,
} from './timeline.js';

export const TIMELINE_SECTION = 'Timeline';
// Sections the parser or the generated template always uses. A timeline ends
// at the first of them that no further timeline entry follows (before the next
// of them); other `## ` lines, and known ones with entries after them, stay
// inside comment notes. Custom section titles come from the API, so
// experiments import checks those (see timelineSectionWarnings).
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
const TIMELINE_TERMINATORS = new Set(KNOWN_BODY_SECTIONS.map((title) => `## ${title}`));
const isKnownSection = (line: string) => TIMELINE_TERMINATORS.has(line.trim());
// A standalone ```json opener after ## Audience belongs to that section.
// This is stronger evidence of structure than a bare heading. In ambiguous
// input prefer the Audience block; use an outer tilde fence to quote it.
const isAudienceFence = (line: string, previousNonblank: string) =>
  previousNonblank === '## Audience' && /^ {0,3}```json$/.test(line);

// `fenced` (from fencedLines) marks lines in fenced code, whose headings are
// note or section text rather than structure.
const isTerminator = (lines: string[], fenced: boolean[], i: number) =>
  !fenced[i] && isKnownSection(lines[i]!);

const isHeading = (lines: string[], fenced: boolean[], i: number) =>
  !fenced[i] && lines[i]!.startsWith('## ');

/** Index of the next known section heading at or after `from` (or lines.length). */
function nextTerminator(lines: string[], fenced: boolean[], from: number): number {
  let index = from;
  while (index < lines.length && !isTerminator(lines, fenced, index)) index++;
  return index;
}

/** Index of the next `## ` heading at or after `from` (or lines.length). */
function nextHeading(lines: string[], fenced: boolean[], from: number): number {
  let index = from;
  while (index < lines.length && !isHeading(lines, fenced, index)) index++;
  return index;
}

/** Index of the line that ends a timeline starting at `from` (or lines.length). */
function timelineEnd(lines: string[], fenced: boolean[], from: number): number {
  for (let index = nextTerminator(lines, fenced, from); index < lines.length; ) {
    const next = nextTerminator(lines, fenced, index + 1);
    if (!timelineEntryBetween(lines, index + 1, next, fenced)) return index;
    index = next;
  }
  return lines.length;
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
  /**
   * Parser metadata: a known section that ended the timeline but sets no
   * template field, so its text is ignored.
   */
  timeline_end_section?: string;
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
  ignoreTimeline?: boolean;
  /** An explicit type (e.g. --type); it wins over the file's own type. */
  type?: string | undefined;
  /** Type used when neither `type` nor the file sets one (default test). */
  defaultType?: string | undefined;
  /** Collects a warning when `type` overrides a different type in the file. */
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
    percentages: '50/50',
    variants: [],
    custom_fields: {},
  };

  const sections: Record<string, string> = {};
  let currentSection = '';
  const lines = markdownContent.split('\n');
  const fenced = fencedLines(lines, isAudienceFence);
  let timelineRange: { from: number; to: number } | undefined;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    // A `## Timeline` whose body starts with an action heading is the import
    // timeline (a custom section titled Timeline holds `### <field>` instead).
    // Comment notes may hold their own `##` headings, so it runs until a
    // known section (KNOWN_BODY_SECTIONS) with no timeline entry after it.
    if (
      !fenced[index] &&
      line.trim() === `## ${TIMELINE_SECTION}` &&
      looksLikeTimeline(lines.slice(index + 1))
    ) {
      let stop = timelineEnd(lines, fenced, index + 1);
      // A known heading that would leave the last comment empty (its text then
      // lost) and that sets no template field is that comment's text instead.
      // It runs only to the next `## ` heading of any kind, so a custom section
      // after it stays a custom section.
      if (
        stop < lines.length &&
        !sectionIsUsed(lines, fenced, stop) &&
        lastCommentIsEmpty(lines, fenced, index + 1, stop)
      ) {
        stop = nextHeading(lines, fenced, stop + 1);
      }
      if (stop < lines.length && !sectionIsUsed(lines, fenced, stop)) {
        template.timeline_end_section = lines[stop]!.trim().slice(3);
      }
      timelineRange = { from: index + 1, to: stop };
      currentSection = '';
      index = stop - 1;
      continue;
    }
    if (isHeading(lines, fenced, index)) {
      currentSection = line.replace('## ', '').trim();
      sections[currentSection] = '';
      continue;
    }

    if (currentSection) {
      sections[currentSection] += line + '\n';
    }
  }

  for (const [key, value] of Object.entries(data)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    (template as Record<string, unknown>)[key] = value;
  }

  template.custom_fields = { ...template.custom_fields };

  for (const [sectionName, sectionContent] of Object.entries(sections)) {
    applySection(template, sectionName, sectionContent);
  }

  const fileType = template.type;
  if (options.type !== undefined && fileType !== undefined && fileType !== options.type) {
    options.warnings?.push(
      `The template sets type "${fileType}"; using "${options.type}" from --type instead`
    );
  }
  template.type = options.type ?? fileType ?? options.defaultType ?? 'test';

  if (timelineRange && !options.ignoreTimeline) {
    const { from, to } = timelineRange;
    template.timeline = parseTimeline(lines.slice(from, to).join('\n'), fenced.slice(from, to));
  }

  if (template.percentage_of_traffic !== undefined) {
    template.percentage_of_traffic = parseTrafficPercentage(template.percentage_of_traffic);
  }

  return template;
}

const KNOWN_BODY_SECTION_NAMES = new Set(['Variants', 'Audience']);

/**
 * Applies one `## ` body section to the template. Returns whether it set
 * anything; a section that sets nothing has its text ignored.
 */
function applySection(
  template: ExperimentTemplate,
  sectionName: string,
  sectionContent: string
): boolean {
  if (sectionName === 'Variants' && sectionContent.includes('###')) {
    template.variants = parseVariants(sectionContent);
    return template.variants.length > 0;
  }

  if (sectionName === 'Audience') {
    const audience = findJsonFenceBody(sectionContent);
    if (audience) template.audience = audience.trim();
    return Boolean(audience);
  }

  if (KNOWN_BODY_SECTION_NAMES.has(sectionName)) return false;

  if (sectionContent.includes('###')) {
    // Merge in place: spreading into a new object per section is quadratic
    // in the number of sections.
    const fields = parseCustomFields(sectionContent);
    Object.assign(template.custom_fields!, fields);
    return Object.keys(fields).length > 0;
  }

  let applied = false;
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
        applied = true;
      } else {
        const listItems = parseInlineList(sectionContent, match.index + match[0].length);
        if (listItems.length > 0) {
          (template as Record<string, unknown>)[key] = listItems;
          applied = true;
        }
      }
    }
  }
  return applied;
}

/** True when the `## ` section starting at `lines[start]` would set any template field. */
function sectionIsUsed(lines: string[], fenced: boolean[], start: number): boolean {
  const end = nextHeading(lines, fenced, start + 1);
  const scratch: ExperimentTemplate = { custom_fields: {} };
  const content = lines.slice(start + 1, end).join('\n') + '\n';
  return applySection(scratch, lines[start]!.replace('## ', '').trim(), content);
}

/** True when the last entry of the timeline in `lines[from, to)` is a comment with no text. */
function lastCommentIsEmpty(lines: string[], fenced: boolean[], from: number, to: number): boolean {
  try {
    const last = parseTimeline(lines.slice(from, to).join('\n'), fenced.slice(from, to)).at(-1);
    return last?.action === 'comment' && !last.note?.trim();
  } catch {
    // Invalid entries are reported when the timeline is parsed for real.
    return false;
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

function parseVariants(content: string): VariantTemplate[] {
  const variants: VariantTemplate[] = [];
  const variantPattern = /### variant_(\d+)\s*\n([\s\S]*?)(?=###|$)/g;
  let match;

  while ((match = variantPattern.exec(content)) !== null) {
    const variantNumStr = match[1];
    const variantContent = match[2];
    if (!variantNumStr || !variantContent) {
      continue;
    }

    const variantNum = parseInt(variantNumStr, 10);
    const variant: VariantTemplate = {
      variant: variantNum,
      name: `variant_${variantNum}`,
    };

    const lines = variantContent.split('\n');
    for (const line of lines) {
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

    variants.push(variant);
  }

  return variants;
}

function parseCustomFields(content: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [matchedName, matchedValue] of matchCustomFields(content)) {
    if (matchedName && matchedValue) {
      const fieldName = matchedName.trim();
      const fieldValue = matchedValue.trim();
      fields[fieldName] = fieldValue;
    }
  }

  return fields;
}
