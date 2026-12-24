import { GROUP_SEQUENTIAL_FIELDS } from '../payload/analysis.js';
import { numericRef } from '../payload/resolver.js';
import { TIMELINE_SECTION, isTemplateHeading, parseExperimentMarkdown } from './parser.js';
import { fenceChar, pairFences, sectionTitle } from './timeline.js';
import yaml from 'js-yaml';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Experiment, Variant } from '../types.js';
import { stripApiVersionPath } from '../../lib/utils/url.js';

export interface SerializerOptions {
  embedScreenshots?: boolean;
  screenshotsDir?: string;
  apiEndpoint?: string;
  apiKey?: string;
}

async function fetchScreenshotBuffer(
  url: string,
  apiKey?: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers['Authorization'] = `Api-Key ${apiKey}`;
    const response = await fetch(url, { headers });
    if (!response.ok) {
      console.error(`Warning: Screenshot fetch failed (${response.status}): ${url}`);
      return null;
    }
    const contentType = response.headers.get('content-type') || 'image/png';
    const buffer = Buffer.from(await response.arrayBuffer());
    return { buffer, contentType };
  } catch (error) {
    console.error(
      `Warning: Screenshot fetch error: ${error instanceof Error ? error.message : url}`
    );
    return null;
  }
}

function escapeYamlScalar(value: unknown): string {
  const str = String(value);
  if (/[:"'\n\r\\#\[\]{}&*!|>%`]/.test(str) || str.trim() !== str || str === '') {
    return (
      '"' +
      str.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r') +
      '"'
    );
  }
  return str;
}

/** A name that YAML reads back as the same text, e.g. 007 or null in quotes. */
function nameScalar(name: string): string {
  const scalar = escapeYamlScalar(name);
  try {
    if (yaml.load(scalar) === name) return scalar;
  } catch {
    // Not a valid plain scalar.
  }
  return JSON.stringify(name);
}

/**
 * Exports a record by name, or by ID when its name would be read as an ID.
 * Without a name it is the ID.
 */
function reference(kind: string, name: unknown, id: unknown): string {
  if (!name) return String(id);
  const text = String(name);
  if (numericRef(text) === undefined) return nameScalar(text);
  if (id == null) {
    throw new Error(
      `Cannot export ${kind} "${text}": its ID is unknown and the name would be read as an ID`
    );
  }
  return String(id);
}

/**
 * Field text with the code blocks the parser would reject written in another
 * way that Markdown reads the same: a block that quotes template headings gets
 * `~~~` fences, and one that holds or misses fences of its own kind gets a
 * longer, closed pair.
 */
function parseableText(text: string, hasTimeline: boolean): string {
  const lines = text.split('\n');
  const { blocks, unclosed, misfits, gapped } = pairFences(lines);
  const result = [...lines];
  for (let from = 0; from < lines.length; ) {
    const block = blocks[from]!;
    let to = from + 1;
    // Two blocks may touch, so compare the opening line.
    while (to < lines.length && blocks[to] === block) to++;
    if (block) {
      const body = lines.slice(from, to);
      const isQuote = body.some((line) => isTemplateHeading(line, hasTimeline));
      const isBroken = body.some((_, index) => misfits.has(from + index));
      // The parser may reject a heading or a fence next to an unclosed quoted fence.
      const isUnclear =
        gapped.has(block) &&
        (misfits.has(from) ||
          body.slice(1).some((line) => /^ {0,3}##/.test(line) || fenceChar(line) === '~'));
      const char = isQuote || isUnclear ? '~' : fenceChar(lines[from]!)!;
      if (isBroken || char !== fenceChar(lines[from]!)) {
        const isUnclosed = unclosed === from;
        const inner = body.slice(1, isUnclosed ? undefined : -1);
        const runs = inner.map((line) => (fenceChar(line) === char ? fenceLength(line) : 0));
        const fence = char.repeat(runs.reduce((a, b) => Math.max(a, b + 1), 3));
        const refence = (line: string) => line.replace(/`{3,}|~{3,}/, fence);
        result[from] = refence(lines[from]!);
        if (isUnclosed) result[to - 1] += `\n${fence}`;
        else result[to - 1] = refence(lines[to - 1]!);
      }
    }
    from = to;
  }
  return result.join('\n');
}

const fenceLength = (line: string) => /`{3,}|~{3,}/.exec(line)![0].length;

export async function experimentToMarkdown(
  experiment: Experiment,
  options: SerializerOptions = {}
): Promise<string> {
  const exp = experiment as Record<string, unknown>;
  const parts: string[] = [];
  const switchback = exp.randomization_type === 'switchback';
  const scalar = (key: string, value: unknown) => {
    if (value != null) parts.push(`${key}: ${escapeYamlScalar(value)}\n`);
  };

  parts.push('---\n');
  parts.push(`name: ${escapeYamlScalar(experiment.name)}\n`);
  if (experiment.display_name) {
    parts.push(`display_name: ${escapeYamlScalar(experiment.display_name)}\n`);
  }
  parts.push(`type: ${exp.type || 'test'}\n`);
  if (exp.state) parts.push(`state: ${exp.state}\n`);
  if (exp.percentage_of_traffic !== undefined)
    parts.push(`percentage_of_traffic: ${exp.percentage_of_traffic}\n`);
  if (!switchback && exp.percentages) parts.push(`percentages: ${exp.percentages}\n`);

  const unitType = experiment.unit_type as Record<string, unknown> | undefined;
  if (!switchback && unitType)
    parts.push(
      `unit_type: ${reference('unit type', unitType.name, unitType.unit_type_id ?? unitType.id)}\n`
    );

  const applications = experiment.applications as Array<Record<string, unknown>> | undefined;
  if (applications && applications.length > 0) {
    const appRefs = applications.map((a) => {
      const nested = a.application as Record<string, unknown> | undefined;
      const id = a.application_id ?? nested?.application_id ?? nested?.id;
      return { name: nested?.name ?? a.name, id };
    });
    // The parser takes one application; a list is kept readable as before.
    parts.push(
      appRefs.length === 1
        ? `application: ${reference('application', appRefs[0]!.name, appRefs[0]!.id)}\n`
        : `application: ${nameScalar(appRefs.map(({ name, id }) => name ?? id).join(', '))}\n`
    );
  }

  const primaryMetric = experiment.primary_metric as Record<string, unknown> | undefined;
  if (primaryMetric) {
    parts.push(
      `primary_metric: ${reference('metric', primaryMetric.name, primaryMetric.metric_id ?? primaryMetric.id)}\n`
    );
  }

  const allMetrics = experiment.secondary_metrics as Array<Record<string, unknown>> | undefined;
  if (allMetrics && allMetrics.length > 0) {
    const secondaryGroup: Array<Record<string, unknown>> = [];
    const guardrailGroup: Array<Record<string, unknown>> = [];
    const exploratoryGroup: Array<Record<string, unknown>> = [];
    for (const m of allMetrics) {
      const type = m.type as string;
      if (type === 'guardrail') guardrailGroup.push(m);
      else if (type === 'exploratory') exploratoryGroup.push(m);
      else secondaryGroup.push(m);
    }
    const groups: Array<[string, Array<Record<string, unknown>>]> = [
      ['secondary_metrics', secondaryGroup],
      ['guardrail_metrics', guardrailGroup],
      ['exploratory_metrics', exploratoryGroup],
    ];
    for (const [key, metrics] of groups) {
      if (metrics.length === 0) continue;
      parts.push(`${key}:\n`);
      for (const m of metrics) {
        const metric = m.metric as Record<string, unknown> | undefined;
        const id = m.metric_id ?? metric?.metric_id ?? metric?.id;
        parts.push(`  - ${reference('metric', metric?.name || m.name, id)}\n`);
      }
    }
  }

  const owners = exp.owners as Array<Record<string, unknown>> | undefined;
  if (owners && owners.length > 0) {
    parts.push(`owners:\n`);
    for (const o of owners) {
      const user = o.user as Record<string, unknown> | undefined;
      if (user?.first_name && user?.email) {
        parts.push(
          `  - ${escapeYamlScalar(`${user.first_name} ${user.last_name ?? ''} <${user.email}>`.trim())}\n`
        );
      } else {
        parts.push(`  - ${escapeYamlScalar(user?.email ?? o.user_id)}\n`);
      }
    }
  }

  const teams = exp.teams as Array<Record<string, unknown>> | undefined;
  if (teams && teams.length > 0) {
    const teamRefs = teams
      .map((t) => {
        const nested = t.team as Record<string, unknown> | undefined;
        return {
          name: nested?.name ?? t.name,
          id: t.team_id ?? nested?.team_id ?? nested?.id,
        };
      })
      .filter(({ name }) => Boolean(name));
    if (teamRefs.length > 0) {
      parts.push(`teams:\n`);
      for (const { name, id } of teamRefs) parts.push(`  - ${reference('team', name, id)}\n`);
    }
  }

  const tags = exp.experiment_tags as Array<Record<string, unknown>> | undefined;
  if (tags && tags.length > 0) {
    const tagNames = tags
      .map((t) => {
        const nested = t.experiment_tag as Record<string, unknown> | undefined;
        return (nested?.tag as string) ?? (t.tag as Record<string, unknown>)?.name ?? t.tag;
      })
      .filter(Boolean);
    if (tagNames.length > 0) {
      parts.push(`tags:\n`);
      // Tags are only ever matched by name.
      for (const name of tagNames) parts.push(`  - ${nameScalar(String(name))}\n`);
    }
  }

  if (exp.analysis_type) parts.push(`analysis_type: ${exp.analysis_type}\n`);
  if (exp.required_alpha) parts.push(`required_alpha: ${exp.required_alpha}\n`);
  if (exp.required_power) parts.push(`required_power: ${exp.required_power}\n`);
  if (exp.baseline_participants_per_day)
    parts.push(`baseline_participants: ${exp.baseline_participants_per_day}\n`);

  if (exp.analysis_type !== 'fully_sequential')
    scalar('minimum_detectable_effect', exp.minimum_detectable_effect);
  if (exp.analysis_type === 'group_sequential') {
    for (const key of GROUP_SEQUENTIAL_FIELDS) scalar(key, exp[key]);
  }
  scalar('secondary_metric_analysis_type', exp.secondary_metric_analysis_type);
  if (exp.analysis_type === 'fully_sequential')
    scalar('fully_sequential_max_duration_interval', exp.fully_sequential_max_duration_interval);
  if (switchback) {
    const cluster = exp.switchback_cluster as
      | { name?: string; switchback_cluster_id?: number; id?: number }
      | undefined;
    scalar('randomization_type', 'switchback');
    const clusterId = exp.switchback_cluster_id ?? cluster?.switchback_cluster_id ?? cluster?.id;
    if (clusterId != null) scalar('switchback_cluster', clusterId);
    else if (cluster?.name) {
      parts.push(
        `switchback_cluster: ${reference('switchback cluster', cluster.name, undefined)}\n`
      );
    }
    if (Array.isArray(exp.switchback_cluster_values)) {
      parts.push(
        `switchback_cluster_values: ${JSON.stringify(exp.switchback_cluster_values.map((value) => String(value)))}\n`
      );
    }
    scalar('switchback_period', exp.switchback_period_interval);
    scalar('switchback_duration', exp.switchback_duration_interval);
    for (const key of [
      'switchback_burn_in',
      'switchback_burn_out',
      'switchback_carryover',
      'switchback_estimand',
    ])
      scalar(key, exp[key]);
  }
  if (exp.type === 'holdout') {
    scalar('holdout_type', exp.holdout_type);
    scalar('holdout_duration_months', exp.holdout_duration_months ?? 'none');
    scalar('holdout_restart_automatically', exp.holdout_restart_automatically);
    scalar('holdout_inclusion', exp.holdout_inclusion);
  }
  if (Array.isArray(exp.holdout_participation) && exp.holdout_participation.length) {
    parts.push(
      `holdout_participation: ${JSON.stringify(exp.holdout_participation.map((row) => `${row.holdout_experiment_id}:${row.mode}`))}\n`
    );
  }

  parts.push('---\n');

  if (!switchback && exp.audience) {
    let audienceObj: unknown;
    try {
      audienceObj =
        typeof exp.audience === 'string' ? JSON.parse(exp.audience as string) : exp.audience;
    } catch {
      audienceObj = exp.audience;
    }
    parts.push('\n## Audience\n\n');
    parts.push('```json\n');
    parts.push(JSON.stringify(audienceObj, null, 2));
    parts.push('\n```\n');
  }

  const variants = experiment.variants as Variant[] | undefined;
  const variantScreenshots = exp.variant_screenshots as Array<Record<string, unknown>> | undefined;
  if (variants && variants.length > 0) {
    parts.push('\n## Variants\n');
    for (const v of variants) {
      const idx = v.variant ?? variants.indexOf(v);
      parts.push(`\n### variant_${idx}\n\n`);
      parts.push(`name: ${v.name || ''}\n`);
      if (v.config) {
        const configStr = typeof v.config === 'object' ? JSON.stringify(v.config) : v.config;
        parts.push(`config: ${configStr}\n`);
      }

      const screenshot = variantScreenshots?.find((s) => s.variant === idx);
      if (screenshot) {
        const uploadId = screenshot.screenshot_file_upload_id as number | undefined;
        const label = (screenshot.label as string) || '';
        const fileUpload = screenshot.file_upload as Record<string, unknown> | undefined;
        if (fileUpload) {
          const fileName = fileUpload.file_name as string;
          const relativePath = `${fileUpload.base_url}/${fileName}`;
          const needsFetch =
            (options.embedScreenshots || options.screenshotsDir) && options.apiEndpoint;

          if (needsFetch) {
            const baseUrl = stripApiVersionPath(options.apiEndpoint!);
            const result = await fetchScreenshotBuffer(`${baseUrl}${relativePath}`, options.apiKey);

            if (result && options.screenshotsDir) {
              mkdirSync(options.screenshotsDir, { recursive: true });
              const localPath = join(options.screenshotsDir, fileName);
              writeFileSync(localPath, result.buffer);
              parts.push(`![${label}](${localPath})\n`);
            } else if (result && options.embedScreenshots) {
              const dataUri = `data:${result.contentType};base64,${result.buffer.toString('base64')}`;
              parts.push(`![${label}](${dataUri})\n`);
            } else {
              parts.push(`![${label}](${relativePath})\n`);
            }
          } else {
            parts.push(`![${label}](${relativePath})\n`);
          }
        }
        if (uploadId) parts.push(`screenshot_id: ${uploadId}\n`);
      }
    }
  }

  const userLookup = new Map<number, string>();
  const allOwners = exp.owners as Array<Record<string, unknown>> | undefined;
  if (allOwners) {
    for (const o of allOwners) {
      const user = o.user as Record<string, unknown> | undefined;
      const userId = (o.user_id ?? user?.user_id ?? user?.id) as number | undefined;
      const email = user?.email as string | undefined;
      if (userId && email) userLookup.set(userId, email);
    }
  }
  const createdBy = exp.created_by as Record<string, unknown> | undefined;
  if (createdBy?.email) {
    const cbId = (createdBy.user_id ?? createdBy.id) as number | undefined;
    if (cbId) userLookup.set(cbId, createdBy.email as string);
  }
  const updatedBy = exp.updated_by as Record<string, unknown> | undefined;
  if (updatedBy?.email) {
    const ubId = (updatedBy.user_id ?? updatedBy.id) as number | undefined;
    if (ubId) userLookup.set(ubId, updatedBy.email as string);
  }

  const fencedFields: string[] = [];
  const customFieldValues = exp.custom_section_field_values as
    | Array<Record<string, unknown>>
    | undefined;
  if (customFieldValues && customFieldValues.length > 0) {
    const nonEmpty = customFieldValues
      .filter((entry) => {
        const field = entry.custom_section_field as Record<string, unknown> | undefined;
        return field?.title;
      })
      .sort((a, b) => {
        const fa = a.custom_section_field as Record<string, unknown>;
        const fb = b.custom_section_field as Record<string, unknown>;
        const sa = fa.custom_section as Record<string, unknown> | undefined;
        const sb = fb.custom_section as Record<string, unknown> | undefined;
        const sectionDiff = ((sa?.order_index as number) ?? 0) - ((sb?.order_index as number) ?? 0);
        if (sectionDiff !== 0) return sectionDiff;
        return ((fa.order_index as number) ?? 0) - ((fb.order_index as number) ?? 0);
      });
    if (nonEmpty.length > 0) {
      const titleOf = (entry: Record<string, unknown>) => {
        const field = entry.custom_section_field as Record<string, unknown>;
        return (field.custom_section as Record<string, unknown> | undefined)?.title;
      };
      const hasTimeline = nonEmpty.some(
        (entry) =>
          titleOf(entry) === TIMELINE_SECTION ||
          String(entry.value ?? '')
            .split('\n')
            .some((line) => sectionTitle(line) === TIMELINE_SECTION)
      );
      let currentSection = '';
      for (const entry of nonEmpty) {
        const field = entry.custom_section_field as Record<string, unknown>;
        const section = field.custom_section as Record<string, unknown> | undefined;
        const sectionTitle = (section?.title as string) || 'Custom Fields';
        const title = field.title as string;
        let value = entry.value == null ? '' : String(entry.value);
        const fieldType = (entry.type ?? field.type) as string | undefined;

        if (fieldType === 'user' && value) {
          try {
            const parsed = JSON.parse(value);
            const userIds =
              (parsed.selected as Array<{ userId: number }>)?.map((s) => s.userId) ?? [];
            const resolved = userIds.map((id) => userLookup.get(id) ?? `user:${id}`);
            value = resolved.join(', ');
          } catch {
            console.error(
              `Warning: Custom field "${title}" has non-JSON user value, keeping raw value`
            );
          }
        }

        if (sectionTitle !== currentSection) {
          currentSection = sectionTitle;
          parts.push(`\n## ${sectionTitle}\n`);
        }

        parts.push(`\n### ${title}\n\n`);
        if (value.split('\n').some(fenceChar)) fencedFields.push(title);
        parts.push(`${parseableText(value, hasTimeline)}\n`);
      }
    }
  }

  const markdown = parts.join('');
  if (fencedFields.length > 0) {
    try {
      parseExperimentMarkdown(markdown);
    } catch (error) {
      throw new Error(
        `Cannot export the code blocks in custom field ${fencedFields.map((title) => `"${title}"`).join(', ')} ` +
          `to a template: ${error instanceof Error ? error.message : error}`
      );
    }
  }
  return markdown;
}
