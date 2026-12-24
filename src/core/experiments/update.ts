import type { APIClient } from '../../api-client/api-client.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';
import type { CommandResult } from '../types.js';
import type { ExperimentInput } from '../../api-client/index.js';
import { parseExperimentMarkdown } from '../../api-client/template/parser.js';
import { buildSecondaryMetrics } from '../../api-client/payload/metrics-builder.js';
import { parseCSV } from '../../api-client/payload/parse-csv.js';
import { parseScreenshotEntries } from '../../api-client/payload/screenshot-parser.js';
import { resolveCustomFieldValues } from './resolve-custom-fields.js';
import { withStoredFieldValues } from './from-stored.js';
import { buildTemplateChanges } from './template-changes.js';
import {
  analysisTypeResetFields,
  groupSequentialDefaultsFor,
  withAnalysisReset,
} from '../../api-client/payload/analysis.js';

export interface UpdateExperimentParams {
  experimentId: ExperimentId;
  name?: string;
  displayName?: string;
  state?: string;
  percentageOfTraffic?: number;
  percentages?: string;
  analysisType?: string;
  requiredAlpha?: string;
  requiredPower?: string;
  baselineParticipants?: string;
  audience?: string;
  primaryMetric?: number;
  unitType?: number;
  applicationId?: number;
  owner?: string[];
  variants?: string;
  variantConfig?: string[];
  secondaryMetrics?: string;
  guardrailMetrics?: string;
  exploratoryMetrics?: string;
  teams?: string;
  tags?: string;
  screenshot?: string[];
  screenshotId?: string[];
  customFieldValues?: Record<string, string>;
  templateContent?: string | undefined;
  defaultType: string;
  note?: string;
}

export async function buildUpdateChanges(
  client: APIClient,
  params: UpdateExperimentParams
): Promise<{ changes: Partial<ExperimentInput> & Record<string, unknown>; warnings: string[] }> {
  const changes: Partial<ExperimentInput> & Record<string, unknown> = {};
  const warnings: string[] = [];

  let filePayload: Record<string, unknown> = {};
  let fileSetsAnalysisType = false;
  let fileFields: string[] = [];
  if (params.templateContent) {
    const template = parseExperimentMarkdown(params.templateContent, {
      defaultType: params.defaultType,
    });
    const resolved = await buildTemplateChanges(
      client,
      params.experimentId,
      template,
      params.defaultType,
      params.analysisType
    );
    warnings.push(...resolved.warnings);
    fileFields = Object.keys(template.custom_fields ?? {}).map((title) => title.toLowerCase());
    filePayload = resolved.payload;
    fileSetsAnalysisType =
      Boolean(template.analysis_type) && filePayload.analysis_type !== undefined;
  }

  if (params.name !== undefined) changes.name = params.name;
  if (params.displayName !== undefined) changes.display_name = params.displayName;
  if (params.state !== undefined) changes.state = params.state;
  if (params.percentageOfTraffic !== undefined)
    changes.percentage_of_traffic = params.percentageOfTraffic;
  if (params.percentages)
    changes.percentages = params.percentages
      .split(',')
      .map((p: string) => parseInt(p.trim(), 10))
      .join('/');
  // Resets belong to the type that is sent, so skip them when the file sets it.
  if (params.analysisType && !fileSetsAnalysisType) {
    Object.assign(changes, analysisTypeResetFields(params.analysisType));
    changes.analysis_type = params.analysisType;
    if (params.analysisType === 'group_sequential') {
      const stored = await client.getExperiment(params.experimentId);
      if (stored.analysis_type !== 'group_sequential') {
        const defaults = groupSequentialDefaultsFor(stored as Record<string, unknown>, {
          ...changes,
          ...filePayload,
        });
        Object.assign(changes, defaults);
        // The backend rejects an MDE together with a max duration, so a
        // default max duration clears any MDE set since the read (as the
        // template path does in withAnalysisReset).
        if (defaults.group_sequential_max_duration_interval !== undefined) {
          changes.minimum_detectable_effect = null;
        }
      }
    }
  }
  if (params.requiredAlpha) changes.required_alpha = params.requiredAlpha;
  if (params.requiredPower) changes.required_power = params.requiredPower;
  if (params.baselineParticipants)
    changes.baseline_participants_per_day = params.baselineParticipants;
  if (params.audience) changes.audience = params.audience;

  if (params.primaryMetric) changes.primary_metric = { metric_id: params.primaryMetric };
  if (params.unitType) changes.unit_type = { unit_type_id: params.unitType };
  if (params.applicationId)
    changes.applications = [{ application_id: params.applicationId, application_version: '0' }];

  if (params.owner?.length)
    changes.owners = params.owner.map((uid: string) => ({ user_id: parseInt(uid, 10) }));

  if (params.variants) {
    const names = params.variants.split(',').map((n: string) => n.trim());
    const configs: string[] = params.variantConfig || [];
    changes.variants = names.map((name: string, i: number) => ({
      name,
      variant: i,
      config: configs[i] || '{}',
    }));
    changes.nr_variants = names.length;
  }

  if (params.secondaryMetrics || params.guardrailMetrics || params.exploratoryMetrics) {
    const allNames = [
      ...parseCSV(params.secondaryMetrics),
      ...parseCSV(params.guardrailMetrics),
      ...parseCSV(params.exploratoryMetrics),
    ];
    const resolved = await client.resolveMetrics(allNames);
    const byName = new Map(allNames.map((name, i) => [name, resolved[i]!]));

    changes.secondary_metrics = buildSecondaryMetrics({
      secondary: parseCSV(params.secondaryMetrics).map((n) => byName.get(n)!),
      guardrail: parseCSV(params.guardrailMetrics).map((n) => byName.get(n)!),
      exploratory: parseCSV(params.exploratoryMetrics).map((n) => byName.get(n)!),
    });
  }

  if (params.teams) {
    const resolved = await client.resolveTeams(parseCSV(params.teams));
    changes.teams = resolved.map((t) => ({ team_id: t.id }));
  }

  if (params.tags) {
    const resolved = await client.resolveTags(parseCSV(params.tags));
    changes.experiment_tags = resolved.map((t) => ({ experiment_tag_id: t.id }));
  }

  if (params.screenshot?.length || params.screenshotId?.length) {
    const screenshotEntries: Array<Record<string, unknown>> = [];

    if (params.screenshotId?.length) {
      for (const entry of params.screenshotId) {
        const colonIdx = entry.indexOf(':');
        if (colonIdx === -1)
          throw new Error(
            `Invalid --screenshot-id format: "${entry}". Expected: <variant_index>:<upload_id>`
          );
        const variantIdx = parseInt(entry.substring(0, colonIdx), 10);
        const uploadId = parseInt(entry.substring(colonIdx + 1), 10);
        if (isNaN(variantIdx) || isNaN(uploadId))
          throw new Error(`Invalid variant index or upload ID in --screenshot-id: "${entry}"`);
        screenshotEntries.push({ variant: variantIdx, screenshot_file_upload_id: uploadId });
      }
    }

    if (params.screenshot?.length) {
      const parsed = await parseScreenshotEntries(params.screenshot);
      screenshotEntries.push(...parsed);
    }

    changes.variant_screenshots = screenshotEntries as ExperimentInput['variant_screenshots'];
  }

  // A field in the file wins over its flag.
  const flagFields = Object.entries(params.customFieldValues ?? {}).filter(
    ([title]) => !fileFields.includes(title.toLowerCase())
  );
  if (flagFields.length > 0) {
    const fieldValues = await resolveCustomFieldValues(client, {
      customFieldValues: Object.fromEntries(flagFields),
      defaultType: params.defaultType,
    });
    if (Object.keys(fieldValues).length > 0) {
      const others =
        (filePayload.custom_section_field_values as Record<string, unknown> | undefined) ??
        withStoredFieldValues(
          await client.getExperiment(params.experimentId),
          {},
          params.defaultType
        );
      const values = { ...others, ...fieldValues };
      changes.custom_section_field_values =
        values as ExperimentInput['custom_section_field_values'];
      if (filePayload.custom_section_field_values) filePayload.custom_section_field_values = values;
    }
  }

  Object.assign(changes, withAnalysisReset(filePayload));

  return { changes, warnings };
}

export interface UpdateExperimentActionParams {
  experimentId: ExperimentId;
  changes: Partial<ExperimentInput> & Record<string, unknown>;
  note?: string | undefined;
}

export async function updateExperiment(
  client: APIClient,
  params: UpdateExperimentActionParams
): Promise<CommandResult<{ id: ExperimentId }>> {
  const options = params.note !== undefined ? { note: params.note } : undefined;
  await client.updateExperiment(params.experimentId, params.changes, options);
  return {
    data: { id: params.experimentId },
  };
}
