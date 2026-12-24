import { splitFrontmatter } from './frontmatter.js';
import { dropBlankFields } from './blank-fields.js';
import {
  findJsonFenceBody,
  matchCustomFields,
  matchListItem,
  matchVariantKeyValue,
} from './scan.js';
import {
  fenceChar,
  fencedLines,
  hasTimedEntry,
  isActionHeading,
  isReplacedTimeline,
  looksLikeTimeline,
  opensCode,
  parseTimeline,
  possibleBlocks,
  sectionTitle,
  splitsEntry,
  startsEntry,
  startsTimedEntry,
  type Blocks,
  type Fences,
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
// Losing one of these silently would send the default variants or audience.
const CRITICAL_SECTIONS = new Set(['Variants', 'Audience']);

// Titles this parser knows may be indented, as in Markdown; a custom title must
// start the line, so indented `## ` text in a field value stays there.
const isHeading = (line: string) =>
  line.startsWith('## ') || isKnownSection(line) || sectionTitle(line) === TIMELINE_SECTION;
const isSubheading = (line: string) => /^ {0,3}###/.test(line);

interface Section {
  title: string;
  /** Line of the heading. */
  at: number;
  /** End of the body, which starts after the heading. */
  to: number;
}

/** The `## ` sections of the body. A heading in a code block is quoted text. */
function* bodySections(lines: string[], blocks: Blocks): Generator<Section> {
  const next = (from: number) => {
    let index = from;
    while (index < lines.length && (blocks[index] || !isHeading(lines[index]!))) index++;
    return index;
  };
  for (let at = next(0); at < lines.length; ) {
    const to = next(at + 1);
    yield { title: lines[at]!.replace('## ', '').trim(), at, to };
    at = to;
  }
}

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
   * warning.
   */
  forImport?: boolean;
  /** With forImport: --timestamps gives the history, so a timeline is ignored. */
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

function isTimeline(
  lines: string[],
  blocks: Blocks,
  { title, at, to }: Section,
  options: ParseTemplateOptions
): boolean {
  if (title !== TIMELINE_SECTION) return false;
  if (!options.forImport) return hasTimedEntry(lines, blocks, at + 1, to);
  return (options.ignoreTimeline ? isReplacedTimeline : looksLikeTimeline)(
    lines,
    blocks,
    at + 1,
    to
  );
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

  const base: ExperimentTemplate = {
    ...(!options.omitDefaults && { percentages: '50/50' }),
    variants: [],
    custom_fields: {},
  };
  for (const [key, value] of Object.entries(dropBlankFields(data))) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    (base as Record<string, unknown>)[key] = value;
  }

  // Errors give line numbers in the file, frontmatter included.
  const before = content.slice(0, content.length - markdownContent.length);
  const firstLine = before.split('\n').length;
  const { template, warnings } = readBody(base, markdownContent.split('\n'), firstLine, options);
  if (options.forImport) {
    options.warnings?.push(...warnings);
    if (options.ignoreTimeline) delete template.timeline;
  } else {
    delete template.timeline;
  }

  const fileType = template.type;
  if (options.type !== undefined && fileType !== undefined && fileType !== options.type) {
    options.warnings?.push(
      `The template sets type "${fileType}"; using "${options.type}" from --type instead`
    );
  }
  template.type = options.type ?? fileType ?? options.defaultType ?? 'test';

  delete template.parse_warnings;
  if (!options.forImport && warnings.length > 0) template.parse_warnings = warnings;

  if (template.percentage_of_traffic !== undefined) {
    template.percentage_of_traffic = parseTrafficPercentage(template.percentage_of_traffic);
  }

  return template;
}

interface Body {
  template: ExperimentTemplate;
  warnings: string[];
}

/**
 * Reads the body of the template. When a stray code fence leaves lines in
 * doubt, every way to read them must give the same variants, audience and
 * import timeline; otherwise the file is rejected.
 */
function readBody(
  base: ExperimentTemplate,
  lines: string[],
  firstLine: number,
  options: ParseTemplateOptions
): Body {
  let fences = fencedLines(lines);
  for (const section of bodySections(lines, fences.blocks)) {
    if (!isTimeline(lines, fences.blocks, section, options)) continue;
    fences = fencedLines(lines, section.at);
    break;
  }
  const { doubt } = fences;
  const [blocks, ...others] = possibleBlocks(lines, fences);
  if (others.length === 0) return readSections(base, lines, blocks!, options);
  const where = whereUnclear(lines, fences, firstLine);

  let body: Body | undefined;
  let problem: unknown;
  const important = (blocksToRead: Blocks) => {
    try {
      const reading = readSections(base, lines, blocksToRead, options);
      body ??= reading;
      const { variants, audience, timeline } = reading.template;
      return JSON.stringify([variants, audience, options.forImport && timeline]);
    } catch (error) {
      problem ??= error;
      return `error: ${error instanceof Error ? error.message : error}`;
    }
  };
  const expected = important(blocks!);
  if (!others.every((other) => important(other) === expected)) {
    throw (
      unclearError(lines, doubt, where, options) ?? problem ?? new Error(UNCLEAR_FENCES + where)
    );
  }
  if (!body) throw problem;

  const { template, warnings } = body;
  const isInAudience = [...bodySections(lines, blocks!)].some(
    ({ title, at, to }) => title === 'Audience' && doubt > at && doubt < to
  );
  if (isInAudience && template.audience !== base.audience && !isJson(template.audience)) {
    throw new Error(
      'The ## Audience block is not valid JSON, and a stray code fence makes it unclear' + where
    );
  }
  const quoted = readSections(base, lines, others[0]!, options).template;
  const settings = Object.keys(template).filter(
    (key) =>
      key !== 'custom_fields' &&
      JSON.stringify(template[key as keyof ExperimentTemplate]) !==
        JSON.stringify(quoted[key as keyof ExperimentTemplate])
  );
  if (settings.length > 0) {
    warnings.push(
      `A stray code fence makes it unclear whether ${settings.join(', ')} is part of an example; ` +
        'it is used. Close the stray fence'
    );
  }
  return { template, warnings };
}

const UNCLEAR_FENCES =
  'A stray code fence makes it unclear which variants, audience or timeline entries are examples';

/**
 * Where the fences stop pairing up clearly, as file line numbers, and how to
 * fix it, without suggesting a fence character the fences in doubt already use.
 */
function whereUnclear(
  lines: string[],
  { doubt, cause, partner }: Fences,
  firstLine: number
): string {
  const at = (index: number) => `line ${firstLine + index}`;
  const chars = new Set<string | undefined>();
  // An unclosed fence quotes the rest of the file.
  const last = cause === doubt ? lines.length - 1 : Math.max(cause, partner ?? doubt);
  for (let index = doubt; index <= last; index++) chars.add(fenceChar(lines[index]!));
  const quote = chars.has('~')
    ? chars.has('`')
      ? 'a longer fence than the ones inside it'
      : 'a ``` fence'
    : 'a ~~~ fence';
  const where =
    cause === doubt
      ? `the code fence at ${at(doubt)} is never closed`
      : partner === undefined
        ? `the code fences at ${at(doubt)} and ${at(cause)} do not pair up, so one of them is stray`
        : `the code fence at ${at(doubt)} pairs with ${at(partner)}, but the one at ${at(cause)} ` +
          'does not pair up, so one of them is stray';
  return `: ${where}. Close or remove the stray fence, or quote the example with ${quote}`;
}

function isJson(text: string | undefined): boolean {
  try {
    JSON.parse(text ?? '');
    return true;
  } catch {
    return false;
  }
}

/** The error for the first important heading in doubt, if there is one. */
function unclearError(
  lines: string[],
  doubt: number,
  where: string,
  options: ParseTemplateOptions
): Error | undefined {
  const timelineAt = options.forImport
    ? lines.findIndex((line) => sectionTitle(line) === TIMELINE_SECTION)
    : -1;
  for (let index = doubt; index < lines.length; index++) {
    const line = lines[index]!;
    const title = sectionTitle(line);
    const inTimeline = timelineAt !== -1 && index > timelineAt;
    const isSection = title !== undefined && (CRITICAL_SECTIONS.has(title) || index === timelineAt);
    const isEntry = inTimeline && !options.ignoreTimeline && startsEntry(lines, index);
    if (!isSection && !isEntry && !/^### variant_\d+\s*$/.test(line)) continue;
    return new Error(
      `"${line.trim()}" ${inTimeline ? `after ## ${TIMELINE_SECTION} ` : ''}is in an unclear code block` +
        where +
        (inTimeline && isSection ? `, or move the section above ## ${TIMELINE_SECTION}` : '')
    );
  }
  return undefined;
}

/** Reads the sections of the body over the settings in `base`, for one reading of its fences. */
function readSections(
  base: ExperimentTemplate,
  lines: string[],
  blocks: Blocks,
  options: ParseTemplateOptions
): Body {
  const template = { ...base, custom_fields: { ...base.custom_fields } };
  const warnings: string[] = [];
  const sections = new Map<string, Section>();
  let timelineAt = -1;
  for (const section of bodySections(lines, blocks)) {
    const { title, at } = section;
    const isCritical = CRITICAL_SECTIONS.has(title);
    let key = title;
    if (timelineAt !== -1) {
      // Notes of an ignored timeline never replace a section before it.
      if (!isCritical) key = `\nafter ${title}`;
    } else if (isTimeline(lines, blocks, section, options)) {
      timelineAt = at;
      if (options.forImport) break;
      warnings.push(`## ${TIMELINE_SECTION} is only used by experiments import and is ignored`);
      // A custom section named Timeline is kept next to it. No title has a line break.
      key = `\nignored ${title}`;
    }
    // An indented heading may be text; it does not replace the real section.
    if (isCritical && sections.has(title) && /^\s/.test(lines[at]!)) continue;
    if (title) sections.set(key, section);
  }

  for (const section of sections.values()) {
    applySection(template, section, sectionText(lines, blocks, section), timelineAt, warnings);
  }
  // Without this, a file with its real variants in a code block would silently
  // send the default ones.
  for (const [index, line] of lines
    .slice(0, timelineAt === -1 ? undefined : timelineAt)
    .entries()) {
    const title = blocks[index] ? sectionTitle(line) : undefined;
    if (!title || !CRITICAL_SECTIONS.has(title) || sections.has(title)) continue;
    if (title === 'Audience' ? template.audience : template.variants?.length) continue;
    const warning = `"## ${title}" is only in a code block, so it is read as an example and not used`;
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  if (options.forImport && timelineAt !== -1) {
    const from = timelineAt + 1;
    // Notes may hold their own `##` headings, so a timeline runs to the end.
    checkTimeline(lines, blocks, from, options, warnings);
    template.timeline = options.ignoreTimeline
      ? []
      : parseTimeline(lines.slice(from).join('\n'), blocks.slice(from));
  }
  return { template, warnings };
}

/**
 * Checks the lines of an import timeline, which starts at `from`: Variants and
 * Audience must not follow it. Sections lost with a replaced timeline get a
 * warning.
 */
function checkTimeline(
  lines: string[],
  blocks: Blocks,
  from: number,
  options: ParseTemplateOptions,
  warnings: string[]
): void {
  if (options.ignoreTimeline)
    warnings.push(`## ${TIMELINE_SECTION} is replaced by --timestamps and is ignored`);
  for (let index = from; index < lines.length; index++) {
    if (blocks[index]) continue;
    if (!options.ignoreTimeline && splitsEntry(lines, index)) {
      throw new Error(
        `A code fence in ## ${TIMELINE_SECTION} cuts off the metadata after it; close or remove the stray fence`
      );
    }
    const title = sectionTitle(lines[index]!);
    if (title && CRITICAL_SECTIONS.has(title)) {
      throw new Error(
        `## ${TIMELINE_SECTION} must be the last section; move ## ${title} above it, ` +
          'or put it in a code block if it is part of a note'
      );
    }
    if (title && options.ignoreTimeline) {
      warnings.push(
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
  /** Without the fences that hold headings: those are quoted examples, not fields. */
  withoutExamples: string;
}

function sectionText(lines: string[], blocks: Blocks, { at, to }: Section): SectionText {
  const examples = new Set<number>();
  let current = 0;
  let isCode = false;
  for (let i = at + 1; i < to; i++) {
    const block = blocks[i]!;
    if (block !== current) {
      current = block;
      isCode = block > 0 && opensCode(lines[block - 1]!);
    }
    if (block && !isCode && (isHeading(lines[i]!) || isSubheading(lines[i]!))) examples.add(block);
  }
  const text = (isBlanked: (block: number) => boolean) => {
    let result = '';
    for (let i = at + 1; i < to; i++) {
      result += (isBlanked(blocks[i]!) ? ' '.repeat(lines[i]!.length) : lines[i]!) + '\n';
    }
    return result;
  };
  return {
    content: text(() => false),
    unfenced: text((block) => block > 0),
    withoutExamples: text((block) => examples.has(block)),
  };
}

/**
 * Applies one `## ` body section to the template. Text after an ignored
 * timeline (at `timelineAt`, or -1) may be a note, so it sets no template
 * settings, and entries are not custom fields.
 */
function applySection(
  template: ExperimentTemplate,
  { title, at }: Section,
  text: SectionText,
  timelineAt: number,
  warnings: string[]
): void {
  if (title === 'Variants' && text.unfenced.includes('###')) {
    template.variants = parseVariants(text);
    return;
  }

  if (title === 'Audience') {
    const audience = findJsonFenceBody(text.withoutExamples);
    // A stray fence in or before the block must not end up in the audience.
    if (audience?.split('\n').some((line) => /^\s*(?:```|~~~)/.test(line))) {
      throw new Error(
        'The ## Audience JSON block holds another code fence; remove the stray fence'
      );
    }
    if (audience) template.audience = audience.trim();
    return;
  }

  if (CRITICAL_SECTIONS.has(title)) return;

  const isAfterTimeline = timelineAt !== -1 && at > timelineAt;
  if (text.unfenced.includes('###')) {
    const isSkipped = (name: string, value: string) => {
      const entry = [`### ${name}`, ...value.split('\n')];
      if (at === timelineAt) {
        // Every action is an entry here, whatever follows it (e.g. a stray fence).
        if (!isActionHeading(entry[0]!)) return false;
        if (!startsTimedEntry(entry, 0)) {
          warnings.push(
            `"### ${name}" in the ignored ## ${TIMELINE_SECTION} is read as a timeline entry, not a custom field`
          );
        }
        return true;
      }
      if (!isAfterTimeline || !startsTimedEntry(entry, 0)) return false;
      warnings.push(
        `"### ${name}" in "## ${title}" after ## ${TIMELINE_SECTION} looks like a timeline entry and is ignored`
      );
      return true;
    };
    // Merge in place: spreading into a new object per section is quadratic
    // in the number of sections.
    Object.assign(template.custom_fields!, parseCustomFields(text, isSkipped));
    return;
  }

  // Keys in a fence count, but the ones outside win.
  const settings = { ...parseKeyValues(text.withoutExamples), ...parseKeyValues(text.unfenced) };
  if (!isAfterTimeline) {
    Object.assign(template, settings);
  } else if (Object.keys(settings).length > 0) {
    warnings.push(
      `"## ${title}" after ## ${TIMELINE_SECTION} is ignored (${Object.keys(settings).join(', ')}); ` +
        'if it is a template section, move it above'
    );
  }
}

/** Template settings from the `key: value` lines. */
function parseKeyValues(sectionContent: string): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  // Keep the key a single `\w+`: nested quantifiers backtrack exponentially
  // on long `a_a_a_..._a` lines with no colon.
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
        settings[key] = value;
      } else {
        const listItems = parseInlineList(sectionContent, match.index + match[0].length);
        if (listItems.length > 0) {
          settings[key] = listItems;
        }
      }
    }
  }
  return settings;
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
  isSkipped: (name: string, value: string) => boolean
): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [matchedName, matchedValue] of matchCustomFields(content, unfenced)) {
    if (isSkipped(matchedName, matchedValue)) continue;
    if (matchedName && matchedValue) {
      const fieldName = matchedName.trim();
      const fieldValue = matchedValue.trim();
      fields[fieldName] = fieldValue;
    }
  }

  return fields;
}
