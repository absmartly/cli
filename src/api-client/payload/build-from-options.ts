import { buildSecondaryMetrics } from './metrics-builder.js';
import { parseCSV } from './parse-csv.js';
import { resolveBySearch } from './search-resolver.js';
import { parseScreenshotEntries } from './screenshot-parser.js';
import type { APIClient } from '../api-client.js';
import {
  DEFAULT_STATE,
  DEFAULT_TRAFFIC,
  DEFAULT_REQUIRED_ALPHA,
  DEFAULT_REQUIRED_POWER,
  DEFAULT_BASELINE_PARTICIPANTS,
  DEFAULT_AUDIENCE,
  DEFAULT_CONTROL_NAME,
  DEFAULT_TREATMENT_NAME,
} from './defaults.js';
import { applyAnalysisFields } from './analysis.js';
import {
  applySwitchbackFields,
  hasSwitchbackInput,
  isSwitchback,
  type SwitchbackInput,
} from './switchback.js';
import {
  applyHoldoutFields,
  applyHoldoutParticipation,
  hasHoldoutInput,
  holdoutArmNames,
  parseHoldoutParticipation,
  resolveHoldoutIds,
  type HoldoutInput,
} from './holdout.js';

export interface CreateFromOptionsInput {
  name: string;
  displayName?: string;
  type: string;
  state?: string;
  variants?: string;
  variantConfig?: string[];
  percentages?: string;
  percentageOfTraffic?: number;
  unitType?: number;
  applicationId?: number;
  primaryMetric?: number;
  screenshot?: string[];
  ownerIds?: number[];
  secondaryMetrics?: string;
  guardrailMetrics?: string;
  exploratoryMetrics?: string;
  teams?: string;
  tags?: string;
  audience?: string;
  analysisType?: string;
  requiredAlpha?: string;
  requiredPower?: string;
  baselineParticipants?: string;
  minimumDetectableEffect?: string;
  baselinePrimaryMetricMean?: string;
  baselinePrimaryMetricStdev?: string;
  groupSequentialFutilityType?: string;
  groupSequentialAnalysisCount?: string;
  groupSequentialMinAnalysisInterval?: string;
  groupSequentialFirstAnalysisInterval?: string;
  groupSequentialMaxDurationInterval?: string;
  secondaryMetricAnalysisType?: string;
  fullySequentialMaxDurationInterval?: string;
  randomizationType?: string;
  switchback?: SwitchbackInput;
  holdout?: HoldoutInput;
  holdoutParticipation?: string[];
  customFields?: Record<string, string>;
}

export async function buildPayloadFromOptions(
  input: CreateFromOptionsInput,
  client?: APIClient
): Promise<Record<string, unknown>> {
  const switchback = isSwitchback(input.randomizationType);
  if (!switchback && input.switchback && hasSwitchbackInput(input.switchback)) {
    throw new Error('Switchback options need --randomization-type switchback');
  }
  if (input.type !== 'holdout' && input.holdout && hasHoldoutInput(input.holdout)) {
    throw new Error('Holdout options need --type holdout');
  }
  if (switchback && (input.unitType || input.audience)) {
    throw new Error(
      '--unit-type and --audience do not apply to switchback experiments; the unit type comes from the switchback cluster'
    );
  }
  if (switchback && !client) {
    throw new Error('Switchback experiments need an API client to resolve the cluster');
  }

  // A holdout's arms are fixed by its type, so pick them before mapping
  // --variant-config: every config given by index is kept.
  const holdoutArms =
    input.type === 'holdout' ? holdoutArmNames(input.holdout?.holdoutType) : undefined;
  const variantNames = input.variants
    ? input.variants.split(',').map((n) => n.trim())
    : (holdoutArms ?? [DEFAULT_CONTROL_NAME, DEFAULT_TREATMENT_NAME]);
  const variantConfigs: string[] = input.variantConfig || [];
  const variants = variantNames.map((name, index) => ({
    name,
    variant: index,
    config: variantConfigs[index] || JSON.stringify({}),
  }));

  const percentages = input.percentages
    ? input.percentages.split(',').map((p) => parseInt(p.trim(), 10))
    : variantNames.map(() => Math.floor(100 / variantNames.length));

  const data: Record<string, unknown> = {
    name: input.name,
    display_name: input.displayName || input.name,
    type: input.type || 'test',
    state: input.state || DEFAULT_STATE,
    percentages: percentages.join('/'),
    percentage_of_traffic: input.percentageOfTraffic ?? DEFAULT_TRAFFIC,
    audience: input.audience || DEFAULT_AUDIENCE,
    audience_strict: false,
    required_alpha: input.requiredAlpha || DEFAULT_REQUIRED_ALPHA,
    required_power: input.requiredPower || DEFAULT_REQUIRED_POWER,
    baseline_participants_per_day: input.baselineParticipants || DEFAULT_BASELINE_PARTICIPANTS,
    nr_variants: variants.length,
    variants,
    variant_screenshots: [] as Array<Record<string, unknown>>,
    secondary_metrics: [] as Array<Record<string, unknown>>,
    teams: [] as Array<Record<string, unknown>>,
    experiment_tags: [] as Array<Record<string, unknown>>,
  };

  applyAnalysisFields(data, {
    analysisType: input.analysisType,
    secondaryMetricAnalysisType: input.secondaryMetricAnalysisType,
    minimumDetectableEffect: input.minimumDetectableEffect,
    groupSequentialFutilityType: input.groupSequentialFutilityType,
    groupSequentialAnalysisCount: input.groupSequentialAnalysisCount,
    groupSequentialMinAnalysisInterval: input.groupSequentialMinAnalysisInterval,
    groupSequentialFirstAnalysisInterval: input.groupSequentialFirstAnalysisInterval,
    groupSequentialMaxDurationInterval: input.groupSequentialMaxDurationInterval,
    fullySequentialMaxDurationInterval: input.fullySequentialMaxDurationInterval,
  });
  if (input.baselinePrimaryMetricMean)
    data.baseline_primary_metric_mean = input.baselinePrimaryMetricMean;
  if (input.baselinePrimaryMetricStdev)
    data.baseline_primary_metric_stdev = input.baselinePrimaryMetricStdev;

  if (input.unitType) {
    data.unit_type = { unit_type_id: input.unitType };
  }
  if (input.applicationId) {
    data.applications = [{ application_id: input.applicationId, application_version: '0' }];
  }
  if (input.primaryMetric) {
    data.primary_metric = { metric_id: input.primaryMetric };
  }
  if (input.screenshot && input.screenshot.length > 0) {
    data.variant_screenshots = await parseScreenshotEntries(input.screenshot, variants);
  }

  if (input.ownerIds && input.ownerIds.length > 0) {
    data.owners = input.ownerIds.map((id) => ({ user_id: id }));
  }

  if (input.type === 'holdout') {
    applyHoldoutFields(
      data,
      { ...input.holdout, percentages: input.holdout?.percentages ?? input.percentages },
      Boolean(input.variants)
    );
  }

  const participation = parseHoldoutParticipation(input.holdoutParticipation ?? []);
  const holdoutIds = await resolveHoldoutIds(participation, async (search) => {
    if (!client) {
      throw new Error(`Holdout "${search}" needs an API client to resolve its name; use its ID`);
    }
    return client.searchHoldouts(search);
  });

  if (client) {
    if (input.secondaryMetrics || input.guardrailMetrics || input.exploratoryMetrics) {
      const allNames = [
        ...parseCSV(input.secondaryMetrics),
        ...parseCSV(input.guardrailMetrics),
        ...parseCSV(input.exploratoryMetrics),
      ];
      const resolved = await client.resolveMetrics(allNames);
      const byName = new Map(allNames.map((name, i) => [name, resolved[i]!]));

      data.secondary_metrics = buildSecondaryMetrics({
        secondary: parseCSV(input.secondaryMetrics).map((n) => byName.get(n)!),
        guardrail: parseCSV(input.guardrailMetrics).map((n) => byName.get(n)!),
        exploratory: parseCSV(input.exploratoryMetrics).map((n) => byName.get(n)!),
      });
    }

    if (input.teams) {
      const resolved = await client.resolveTeams(parseCSV(input.teams));
      data.teams = resolved.map((t) => ({ team_id: t.id }));
    }

    if (input.tags) {
      const resolved = await client.resolveTags(parseCSV(input.tags));
      data.experiment_tags = resolved.map((t) => ({ experiment_tag_id: t.id }));
    }

    if (switchback) {
      const clusterRef = input.switchback?.cluster;
      const clusters = clusterRef
        ? await resolveBySearch([clusterRef], (search) => client.listSwitchbackClusters({ search }))
        : [];
      applySwitchbackFields(data, input.switchback ?? {}, clusters, {
        explicitAnalysisType: input.analysisType,
        explicitSecondaryAnalysisType: input.secondaryMetricAnalysisType,
      });
    }

    const customFields = await client.listCustomSectionFields();
    const expType = (input.type || 'test') as string;
    const relevantFields = customFields.filter(
      (f) => !f.archived && f.custom_section?.type === expType && !f.custom_section?.archived
    );
    if (relevantFields.length > 0) {
      const ownerId = input.ownerIds?.[0];
      const fieldValues: Record<string, { type: string; value: string }> = {};
      for (const field of relevantFields) {
        const title = (field as { title?: string }).title ?? field.name ?? '';
        let value = field.default_value ?? '';
        if (field.type === 'user' && ownerId) {
          value = JSON.stringify({ selected: [{ userId: ownerId }] });
        }
        if (input.customFields) {
          const cliValue = input.customFields[title];
          if (cliValue !== undefined) value = cliValue;
        }
        fieldValues[field.id] = { type: field.type, value };
      }
      data.custom_section_field_values = fieldValues;
    }
  }

  applyHoldoutParticipation(data, participation, holdoutIds);
  return data;
}
