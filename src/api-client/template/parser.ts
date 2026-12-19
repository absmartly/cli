import { splitFrontmatter } from './frontmatter.js';
import {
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

/** Index of the line that ends a timeline starting at `from` (or lines.length). */
function timelineEnd(lines: string[], from: number): number {
  const isTerminator = (i: number) => TIMELINE_TERMINATORS.has(lines[i]!.trim());
  for (let index = from; index < lines.length; index++) {
    if (!isTerminator(index)) continue;
    let next = index + 1;
    while (next < lines.length && !isTerminator(next)) next++;
    if (!timelineEntryBetween(lines, index + 1, next)) return index;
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
  /** The known section that ended the timeline, when one did. */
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

export function parseExperimentMarkdown(
  content: string,
  options: { ignoreTimeline?: boolean } = {}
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
    type: 'test',
    percentages: '50/50',
    variants: [],
    custom_fields: {},
  };

  const sections: Record<string, string> = {};
  let currentSection = '';
  const lines = markdownContent.split('\n');
  let timelineContent: string | undefined;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    // A `## Timeline` whose body starts with an action heading is the import
    // timeline (a custom section titled Timeline holds `### <field>` instead).
    // Comment notes may hold their own `##` headings, so it runs until a
    // known section (KNOWN_BODY_SECTIONS) with no timeline entry after it.
    if (line.trim() === `## ${TIMELINE_SECTION}` && looksLikeTimeline(lines.slice(index + 1))) {
      const stop = timelineEnd(lines, index + 1);
      if (stop < lines.length) template.timeline_end_section = lines[stop]!.trim().slice(3);
      timelineContent = lines.slice(index + 1, stop).join('\n');
      currentSection = '';
      index = stop - 1;
      continue;
    }
    if (line.startsWith('## ')) {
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

  const knownBodySections = new Set(['Variants', 'Audience']);

  for (const [sectionName, sectionContent] of Object.entries(sections)) {
    if (sectionName === 'Variants' && sectionContent.includes('###')) {
      template.variants = parseVariants(sectionContent);
      continue;
    }

    if (sectionName === 'Audience') {
      const audience = findJsonFenceBody(sectionContent);
      if (audience) {
        template.audience = audience.trim();
      }
      continue;
    }

    if (!knownBodySections.has(sectionName)) {
      if (sectionContent.includes('###')) {
        // Merge in place: spreading into a new object per section is quadratic
        // in the number of sections.
        Object.assign(template.custom_fields!, parseCustomFields(sectionContent));
      } else {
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
    }
  }

  if (timelineContent !== undefined && !options.ignoreTimeline) {
    template.timeline = parseTimeline(timelineContent);
  }

  if (template.percentage_of_traffic !== undefined) {
    template.percentage_of_traffic = parseTrafficPercentage(template.percentage_of_traffic);
  }

  return template;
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
