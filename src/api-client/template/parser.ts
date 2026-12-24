import { splitFrontmatter } from './frontmatter.js';
import { dropBlankFields } from './blank-fields.js';
import {
  findJsonFenceBody,
  matchCustomFields,
  matchListItem,
  matchVariantKeyValue,
} from './scan.js';
import { findDoubt, pairFences, type Block, type Blocks, type Fences } from './fences.js';
import {
  hasTimedEntry,
  isActionHeading,
  isReplacedTimeline,
  looksLikeTimeline,
  parseTimeline,
  sectionTitle,
  splitsEntry,
  startsTimedEntry,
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
export const CRITICAL_SECTIONS = new Set(['Variants', 'Audience']);

// Titles this parser knows may be indented, as in Markdown; a custom title must
// start the line, so indented `## ` text in a field value stays there.
const isHeading = (line: string) =>
  line.startsWith('## ') || isKnownSection(line) || sectionTitle(line) === TIMELINE_SECTION;
const isSubheading = (line: string) => /^ {0,3}###/.test(line);
/** A heading of the template itself; quoted, it must be in a `~~~` block. */
export const isTemplateHeading = (line: string, hasTimeline: boolean) =>
  isKnownSection(line) ||
  sectionTitle(line) === TIMELINE_SECTION ||
  /^ {0,3}### variant_\d+\s*$/.test(line) ||
  (hasTimeline && isActionHeading(line));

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
  fences: Fences,
  { title, at, to }: Section,
  options: ParseTemplateOptions
): boolean {
  if (title !== TIMELINE_SECTION) return false;
  if (!options.forImport) return hasTimedEntry(lines, fences, at + 1, to);
  return (options.ignoreTimeline ? isReplacedTimeline : looksLikeTimeline)(
    lines,
    fences,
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

/** Checks the fences of the body, then reads its sections. */
function readBody(
  base: ExperimentTemplate,
  lines: string[],
  firstLine: number,
  options: ParseTemplateOptions
): Body {
  const fences = pairFences(lines);
  const { blocks, byNumber, unclosed } = fences;
  const hasTimeline = lines.some(
    (line, index) => !blocks[index] && sectionTitle(line) === TIMELINE_SECTION
  );
  const at = (index: number) => `line ${firstLine + index}`;
  checkRepeatedSections(lines, blocks, at);
  checkQuotedHeadings(lines, fences, hasTimeline, at);
  // Import notes run to the end, and only template headings matter in them.
  let notesFrom = lines.length;
  let timelineAt = lines.length;
  for (const section of bodySections(lines, blocks)) {
    if (!isTimeline(lines, fences, section, options)) continue;
    timelineAt = section.at;
    if (options.forImport) notesFrom = section.at;
    break;
  }
  const importance = (index: number) => {
    const line = lines[index]!;
    if (isTemplateHeading(line, hasTimeline)) return 2;
    return index < notesFrom && (isHeading(line) || isSubheading(line)) ? 1 : 0;
  };
  const doubt = checkStrayFences(lines, fences, importance, at);
  if (
    unclosed?.isBare &&
    unclosed.char === '~' &&
    unclosed.from > notesFrom &&
    !options.ignoreTimeline
  )
    checkExposedEntry(lines, blocks, unclosed.from, at);
  const missing = checkMissingOpeners(base, lines, fences, timelineAt, at);

  const examples = exampleBlocks(lines, blocks, byNumber, hasTimeline);
  const body = readSections(base, lines, fences, examples, options);
  checkAudienceFences(body.template, lines, fences, at);
  if (doubt) body.warnings.push(doubt);
  body.warnings.push(...missing);
  for (const block of byNumber.values())
    if (block.nested !== undefined) body.warnings.push(problemOf(block, at));
  if (unclosed) {
    body.warnings.push(
      `The code fence at ${at(unclosed.from)} is never closed. Close it, or remove it if it is stray`
    );
  }
  // An odd block is a valid example, but also what a stray fence can leave
  // behind when it hides a custom section or field.
  for (const [index, line] of lines.slice(0, notesFrom).entries()) {
    const block = blocks[index]!;
    if (!byNumber.get(block)?.isOdd || examples.get(block) === 'template') continue;
    if (!isHeading(line) && !isSubheading(line)) continue;
    body.warnings.push(
      `"${line.trim()}" at ${at(index)} is in a code block, so it is not read as a section or field`
    );
  }
  return body;
}

type LineName = (index: number) => string;

const problemOf = (block: Block, at: LineName) =>
  block.nested !== undefined
    ? `The code fence at ${at(block.nested)} cannot open a block inside the one opened at ${at(block.from)}`
    : `The code fence at ${at(block.from)} is never closed`;

/** A wrong fence in the Audience section must not cut or lose the filter. */
function checkAudienceFences(
  template: ExperimentTemplate,
  lines: string[],
  { blocks, byNumber, isWrong }: Fences,
  at: LineName
): void {
  if (!isWrong) return;
  for (const { title, at: from, to } of bodySections(lines, blocks)) {
    if (title !== 'Audience') continue;
    const wrong = [...byNumber.values()].find(
      (block) =>
        block.from > from &&
        block.from < to &&
        (block.to === undefined || block.nested !== undefined)
    );
    if (wrong && !isJson(template.audience))
      throw new Error(
        `${problemOf(wrong, at)}, and the ## Audience JSON is not complete without it`
      );
  }
}

function isJson(text: string | undefined): boolean {
  try {
    JSON.parse(text ?? '');
    return true;
  } catch {
    return false;
  }
}

/** A second Variants or Audience would replace the first; it is often a quote that lost its fence. */
function checkRepeatedSections(lines: string[], blocks: Blocks, at: LineName): void {
  const first = new Map<string, number>();
  for (const [index, line] of lines.entries()) {
    const title = blocks[index] ? undefined : sectionTitle(line);
    if (!title || !CRITICAL_SECTIONS.has(title)) continue;
    const earlier = first.get(title);
    if (earlier !== undefined) {
      throw new Error(
        `"## ${title}" at ${at(index)} repeats the section at ${at(earlier)}. ` +
          'Remove one of them, or put it in a ~~~ block if it is an example'
      );
    }
    first.set(title, index);
  }
}

/**
 * Rejects a template heading in a ``` block. A stray ``` shifts the pairs after
 * it, so a real heading would otherwise be lost as quoted text.
 */
function checkQuotedHeadings(
  lines: string[],
  { blocks, byNumber }: Fences,
  hasTimeline: boolean,
  at: LineName
): void {
  for (const [index, line] of lines.entries()) {
    const block = blocks[index] ? byNumber.get(blocks[index]!) : undefined;
    if (block?.char !== '`' || !isTemplateHeading(line, hasTimeline)) continue;
    // A closed block with a longer fence is meant to hold other fences.
    const isStray = block.to === undefined || block.length === 3;
    throw new Error(
      `"${line.trim()}" at ${at(index)} is inside the \`\`\` code block opened at ${at(block.from)}. ` +
        `Put the example in a ~~~ block${isStray ? ' or, if the ``` is stray, remove it' : ''}`
    );
  }
}

/**
 * Rejects a fence that cannot be right around a heading, and one that may be
 * stray when it changes whether a heading is quoted. If the fences pair up as
 * they are, a custom heading only gets the warning that is returned.
 */
function checkStrayFences(
  lines: string[],
  fences: Fences,
  importance: (index: number) => 0 | 1 | 2,
  at: LineName
): string | undefined {
  const { blocks, byNumber, unclosed, isWrong } = fences;
  const unclear = (index: number) =>
    `so it is unclear whether "${lines[index]!.trim()}" at ${at(index)} is quoted. `;
  const adviceOf = (block: Block) =>
    block.nested !== undefined
      ? 'Close the first block before it, or use a longer fence for the outer block'
      : 'Close it, or remove it if it is stray';

  // With a fence missing somewhere, any pair may be shifted. A `#` line in code is a comment.
  const firstQuoted = () => {
    const line = lines.findIndex((_, index) => {
      const block = byNumber.get(blocks[index]!);
      return block && importance(index) > (block.isCode ? 1 : 0);
    });
    return line === -1
      ? undefined
      : { line, fence: line, isTie: false, isIndented: false, importance: 2 };
  };

  if (isWrong) {
    for (const index of lines.keys()) {
      const block = byNumber.get(blocks[index]!);
      const level = block ? importance(index) : 0;
      if (!block || level === 0) continue;
      const isWrongBlock = block.to === undefined || block.nested !== undefined;
      if (isWrongBlock)
        throw new Error(`${problemOf(block, at)}, ${unclear(index)}${adviceOf(block)}`);
    }
  }
  const wrong = unclosed ?? [...byNumber.values()].find(({ nested }) => nested !== undefined);
  const doubt = findDoubt(lines, fences, importance) ?? (wrong && firstQuoted());
  if (!doubt) return undefined;
  if (!wrong && (doubt.isTie || doubt.isIndented || doubt.importance < 2)) {
    return (
      `The code fences pair up as well without the one at ${at(doubt.fence)}, but then ` +
      `"${lines[doubt.line]!.trim()}" at ${at(doubt.line)} would ${blocks[doubt.line] ? 'not be' : 'be'} quoted. ` +
      'Check that the code blocks around it are the ones you meant'
    );
  }
  const message = wrong
    ? `${problemOf(wrong, at)}, ${unclear(doubt.line)}${adviceOf(wrong)}`
    : `The code fence at ${at(doubt.fence)} may be stray, ` +
      unclear(doubt.line) +
      'Remove it, or make the fences of each block the same length and different from those in it';
  throw new Error(message);
}

/**
 * Only a `~~~` block may quote a timeline entry, so a lone `~~~` after an entry
 * may be all that is left of a quote. The entry must not join the history.
 */
function checkExposedEntry(lines: string[], blocks: Blocks, fence: number, at: LineName): void {
  for (let index = fence - 1; index > 0 && !blocks[index]; index--) {
    if (!isActionHeading(lines[index]!)) continue;
    throw new Error(
      `The code fence at ${at(fence)} is never closed, so it is unclear whether ` +
        `"${lines[index]!.trim()}" at ${at(index)} is quoted: an opening fence may be missing before it. ` +
        `Add it, or remove the one at ${at(fence)}`
    );
  }
}

/**
 * The closing fence of a quote that lost its opening one starts a block itself,
 * and the quote before it looks like template text. That is an error when the
 * block is wrong and the text replaces a section, field or setting, or is not
 * used at all. When the fences still pair up, a replacement gets a warning.
 */
function checkMissingOpeners(
  base: ExperimentTemplate,
  lines: string[],
  { blocks, byNumber, isWrong, hasOdd }: Fences,
  timelineAt: number,
  at: LineName
): string[] {
  if (!isWrong && !hasOdd) return [];
  const warnings: string[] = [];
  const seen = new Map<string, number>();
  let section: string | undefined;
  let isField = false;
  // The first of each since the last block:
  let replaced: { index: number; by: string } | undefined;
  let unused: number | undefined;
  const add = (key: string, index: number) => {
    const earlier = seen.get(key);
    if (earlier !== undefined) replaced ??= { index, by: `the one at ${at(earlier)}` };
    seen.set(key, index);
  };
  for (const [index, line] of lines.slice(0, timelineAt).entries()) {
    if (blocks[index]) {
      const block = blocks[index] === index + 1 ? byNumber.get(index + 1) : undefined;
      if (block?.isBare) {
        const isWrongBlock = block.to === undefined || block.nested !== undefined;
        const describe = (text: number, problem: string) =>
          `The code fence at ${at(index)} may be a closing one without its opening one: ` +
          `"${lines[text]!.trim()}" at ${at(text)} ${problem}. ` +
          'Add the opening fence before it, or remove the stray one';
        const problem = replaced
          ? describe(replaced.index, `replaces ${replaced.by}`)
          : unused !== undefined && isWrongBlock
            ? describe(unused, 'is not used')
            : undefined;
        if (problem && isWrongBlock) throw new Error(problem);
        if (problem && block.isOdd) warnings.push(problem);
      }
      replaced = unused = undefined;
      continue;
    }
    if (isHeading(line)) {
      section = line.replace('## ', '').trim();
      isField = false;
      add(`## ${section}`, index);
    } else if (section !== undefined && /^### /.test(line)) {
      isField = true;
      add(line.trim(), index);
    } else if (section !== undefined && !isField && section !== 'Variants' && line.trim() !== '') {
      const [, key, value] = /^(\w+):[^\S\n]*(.*)$/.exec(line) ?? [];
      if (section !== 'Audience' && key) {
        const name = key.toLowerCase();
        const given = (base as Record<string, unknown>)[name];
        const isDefault = name === 'percentages' && given === '50/50';
        if (given !== undefined && !isDefault && String(given) !== value!.trim())
          replaced ??= { index, by: 'a setting of the frontmatter' };
        add(`${name}:`, index);
        // Only variants have these.
        if (['config', 'screenshot', 'screenshot_id'].includes(name)) unused ??= index;
      } else if (!/^\s*(?:-\s|---|<!--)/.test(line)) {
        unused ??= index;
      }
    }
  }
  return warnings;
}

/**
 * The blocks that quote headings, by the line that opens them: with a template
 * heading, or with others in a block that does not hold code.
 */
function exampleBlocks(
  lines: string[],
  blocks: Blocks,
  byNumber: Map<number, Block>,
  hasTimeline: boolean
): Map<number, 'template' | 'other'> {
  const examples = new Map<number, 'template' | 'other'>();
  for (const [index, line] of lines.entries()) {
    const block = blocks[index]!;
    if (!block || examples.get(block) === 'template') continue;
    if (isTemplateHeading(line, hasTimeline)) examples.set(block, 'template');
    else if (!byNumber.get(block)!.isCode && (isHeading(line) || isSubheading(line)))
      examples.set(block, 'other');
  }
  return examples;
}

/** Reads the sections of the body over the settings in `base`. */
function readSections(
  base: ExperimentTemplate,
  lines: string[],
  fences: Fences,
  examples: ReadonlyMap<number, unknown>,
  options: ParseTemplateOptions
): Body {
  const { blocks } = fences;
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
    } else if (isTimeline(lines, fences, section, options)) {
      timelineAt = at;
      if (options.forImport) break;
      warnings.push(`## ${TIMELINE_SECTION} is only used by experiments import and is ignored`);
      // A custom section named Timeline is kept next to it. No title has a line break.
      key = `\nignored ${title}`;
    }
    if (title) sections.set(key, section);
  }

  for (const section of sections.values()) {
    applySection(
      template,
      section,
      sectionText(lines, blocks, examples, section),
      timelineAt,
      warnings
    );
  }
  // Without this, a file with its real variants in a ~~~ block would silently
  // send the default ones.
  for (const [index, line] of lines
    .slice(0, timelineAt === -1 ? undefined : timelineAt)
    .entries()) {
    const title = blocks[index] ? sectionTitle(line) : undefined;
    const isLost = title === TIMELINE_SECTION && options.forImport && !options.ignoreTimeline;
    if (!title || !(CRITICAL_SECTIONS.has(title) || isLost) || sections.has(title)) continue;
    if (
      title === 'Audience' ? template.audience : title === 'Variants' && template.variants?.length
    )
      continue;
    const warning = `"## ${title}" is only in a code block, so it is read as an example and not used`;
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  if (options.forImport && timelineAt !== -1) {
    const from = timelineAt + 1;
    // Notes may hold their own `##` headings, so a timeline runs to the end.
    checkTimeline(lines, fences, from, options, warnings);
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
  fences: Fences,
  from: number,
  options: ParseTemplateOptions,
  warnings: string[]
): void {
  if (options.ignoreTimeline)
    warnings.push(`## ${TIMELINE_SECTION} is replaced by --timestamps and is ignored`);
  for (let index = from; index < lines.length; index++) {
    if (!options.ignoreTimeline && splitsEntry(lines, fences, index)) {
      throw new Error(
        `A code fence in ## ${TIMELINE_SECTION} cuts off the metadata after it; close it, or remove it if it is stray`
      );
    }
    if (fences.blocks[index]) continue;
    const title = sectionTitle(lines[index]!);
    if (title && CRITICAL_SECTIONS.has(title)) {
      throw new Error(
        `## ${TIMELINE_SECTION} must be the last section; move ## ${title} above it, ` +
          'or put it in a ~~~ block if it is part of a note'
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

function sectionText(
  lines: string[],
  blocks: Blocks,
  examples: ReadonlyMap<number, unknown>,
  { at, to }: Section
): SectionText {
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
  if (title === 'Variants') {
    if (text.unfenced.includes('###')) template.variants = parseVariants(text);
    else if (text.content.includes('### variant_'))
      warnings.push('The variants in ## Variants are only in a code block, so they are not used');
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
