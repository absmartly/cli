import {
  KNOWN_BODY_SECTIONS,
  type ExperimentTemplate,
  type VariantTemplate,
} from '../template/parser.js';
import type { StoredField } from '../template/custom-fields.js';
import { dropBlankFields } from '../template/blank-fields.js';
import { timelineSectionWarnings } from '../template/timeline.js';
import { extractAngleBracketed } from '../../lib/utils/linear-match.js';
import { createNameResolver, numericRef, resolveByName, type ResolverContext } from './resolver.js';
import { buildSecondaryMetrics } from './metrics-builder.js';
import { resolveScreenshot } from '../template/screenshot.js';
import {
  DEFAULT_ANALYSIS_TYPE,
  DEFAULT_PERCENTAGES,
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
import { parseCSV } from './parse-csv.js';
import {
  applyHoldoutFields,
  applyHoldoutParticipation,
  hasHoldoutInput,
  parseHoldoutParticipation,
  type HoldoutInput,
} from './holdout.js';

const CONFIG_PREVIEW_LENGTH = 100;

function parseVariantConfig(variant: VariantTemplate, index: number): string {
  if (!variant.config) {
    return JSON.stringify({});
  }

  try {
    const parsed = JSON.parse(variant.config);
    return JSON.stringify(parsed);
  } catch (error) {
    const preview = variant.config.substring(0, CONFIG_PREVIEW_LENGTH);
    const suffix = variant.config.length > CONFIG_PREVIEW_LENGTH ? '...' : '';
    throw new Error(
      `Invalid JSON in variant "${variant.name}" (variant ${index}):\n` +
        `${error instanceof Error ? error.message : 'unknown error'}\n` +
        `Config: ${preview}${suffix}`
    );
  }
}

function buildVariants(template: ExperimentTemplate): Array<Record<string, unknown>> {
  if (template.variants && template.variants.length > 0) {
    return template.variants.map((v, index) => ({
      name: v.name,
      variant: v.variant ?? index,
      config: parseVariantConfig(v, index),
    }));
  }

  return [
    { name: DEFAULT_CONTROL_NAME, variant: 0, config: JSON.stringify({}) },
    { name: DEFAULT_TREATMENT_NAME, variant: 1, config: JSON.stringify({}) },
  ];
}

interface CustomFieldResult {
  values: Record<string, { type: string; value: string }> | undefined;
  warnings: string[];
}

type LookupUser = NonNullable<ResolverContext['users']>[number];

export interface UserLookup {
  /** First user, in input order, whose lowercased email equals `ref`. */
  byEmail(ref: string): LookupUser | undefined;
  /** Users whose lowercased email or "first last" equals `ref`, in input order. */
  matching(ref: string): LookupUser[];
}

/**
 * Users matching an email, "First Last" or "Name <email>" reference. Archived
 * users only count when no active user matches.
 */
export function matchUserRef(lookup: UserLookup, ref: string): LookupUser[] {
  const raw = ref.trim();
  const matches = lookup.matching((extractAngleBracketed(raw) ?? raw).toLowerCase());
  const active = matches.filter((user) => !user.archived);
  return active.length > 0 ? active : matches;
}

/**
 * Indexes users once so resolving each template reference is a map lookup
 * rather than a scan of every user (which was quadratic in owners x users).
 */
export function indexUsers(users: ResolverContext['users']): UserLookup {
  const byEmail = new Map<string, LookupUser>();
  const byEmailOrName = new Map<string, LookupUser[]>();
  for (const u of users ?? []) {
    // Search results include ID-only placeholders for numeric owner refs.
    if (typeof u.email !== 'string') continue;
    const email = u.email.toLowerCase();
    const name = `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim().toLowerCase();
    if (!byEmail.has(email)) byEmail.set(email, u);
    for (const key of email === name ? [email] : [email, name]) {
      const list = byEmailOrName.get(key);
      if (list) list.push(u);
      else byEmailOrName.set(key, [u]);
    }
  }
  return {
    byEmail: (ref) => byEmail.get(ref),
    matching: (ref) => byEmailOrName.get(ref) ?? [],
  };
}

function buildCustomSectionFieldValues(
  context: ResolverContext,
  experimentType: string,
  ownerId: number | undefined,
  templateCustomFields?: Record<string, string>,
  { storedFields = [], warnDroppedFields = false }: BuildPayloadOptions = {}
): CustomFieldResult {
  const warnings: string[] = [];
  const noMatch = (name: string) =>
    `Custom field "${name}" in template has no matching custom section field`;
  const isGiven = (title: string) =>
    Object.keys(templateCustomFields ?? {}).some(
      (name) => name.toLowerCase() === title.toLowerCase()
    );
  const warnDropped = (used: Set<StoredField>) => {
    if (!warnDroppedFields) return;
    for (const stored of storedFields)
      if (!used.has(stored) && stored.title && stored.text.trim() && !isGiven(stored.title))
        warnings.push(noMatch(stored.title));
  };

  if (!context.customSectionFields || context.customSectionFields.length === 0) {
    if (templateCustomFields && Object.keys(templateCustomFields).length > 0) {
      for (const name of Object.keys(templateCustomFields)) {
        warnings.push(noMatch(name));
      }
    }
    warnDropped(new Set());
    return { values: undefined, warnings };
  }

  const relevantFields = context.customSectionFields.filter(
    (f) => !f.archived && f.custom_section?.type === experimentType && !f.custom_section?.archived
  );

  // Build a case-insensitive map from template custom field keys to their values
  const templateFieldMap = new Map<string, string>();
  if (templateCustomFields) {
    for (const [key, val] of Object.entries(templateCustomFields)) {
      templateFieldMap.set(key.toLowerCase(), val);
    }
  }

  if (templateCustomFields) {
    const relevantKeys = new Set<string>();
    for (const f of relevantFields) {
      if (f.title) relevantKeys.add(String(f.title).toLowerCase());
      if (f.name) relevantKeys.add(String(f.name).toLowerCase());
    }
    for (const name of Object.keys(templateCustomFields)) {
      if (!relevantKeys.has(name.toLowerCase())) {
        warnings.push(noMatch(name));
      }
    }
  }

  if (relevantFields.length === 0) {
    warnDropped(new Set());
    return { values: undefined, warnings };
  }

  // A field of another type (test or feature) has its own ID, so its title counts.
  const storedById = new Map(storedFields.map((stored) => [stored.id, stored]));
  const storedByTitle = new Map(storedFields.map((stored) => [stored.title.toLowerCase(), stored]));
  const findStored = (field: { id: number; title?: string; type: string }) => {
    const stored =
      storedById.get(String(field.id)) ?? storedByTitle.get((field.title ?? '').toLowerCase());
    return stored?.value != null && (stored.type ?? field.type) === field.type ? stored : undefined;
  };

  const used = new Set<StoredField>();
  const userLookup = indexUsers(context.users);
  const fieldValues: Record<string, { type: string; value: string }> = {};
  for (const field of relevantFields) {
    let value = field.default_value ?? '';
    if (field.type === 'user' && ownerId) {
      value = JSON.stringify({ selected: [{ userId: ownerId }] });
    }
    if (templateCustomFields) {
      const titleKey = (field.title ?? '').toLowerCase();
      const nameKey = (field.name ?? '').toLowerCase();
      const templateValue = templateFieldMap.get(titleKey) ?? templateFieldMap.get(nameKey);
      if (templateValue !== undefined) {
        if (field.type === 'user' && templateValue && !templateValue.startsWith('{')) {
          const userIds = templateValue
            .split(',')
            .map((ref) => {
              const trimmed = ref.trim();
              if (trimmed.startsWith('user:')) return parseInt(trimmed.slice(5), 10);
              return userLookup.byEmail(trimmed.toLowerCase())?.id;
            })
            .filter((id): id is number => id !== undefined && !isNaN(id));
          value = JSON.stringify({ selected: userIds.map((userId) => ({ userId })) });
        } else {
          value = templateValue;
        }
      }
    }
    const stored = findStored(field);
    if (stored) {
      used.add(stored);
      const given = templateFieldMap.get((field.title ?? '').toLowerCase());
      const isKept =
        given === undefined ||
        given.trim() === stored.text.trim() ||
        given.trim() === stored.exported?.trim();
      if (isKept) value = stored.value as string;
    }
    fieldValues[field.id] = { type: field.type, value };
  }

  warnDropped(used);
  return { values: fieldValues, warnings };
}

async function buildVariantScreenshots(
  template: ExperimentTemplate,
  warnings: string[]
): Promise<Array<Record<string, unknown>>> {
  if (!template.variants) return [];

  const screenshots: Array<Record<string, unknown>> = [];
  for (const [index, v] of template.variants.entries()) {
    if (v.screenshot_id) {
      screenshots.push({
        variant: v.variant ?? index,
        screenshot_file_upload_id: v.screenshot_id,
        ...(v.screenshot_label ? { label: v.screenshot_label } : {}),
      });
      continue;
    }

    if (!v.screenshot) continue;

    let resolved;
    try {
      resolved = await resolveScreenshot(v.screenshot, v.name);
    } catch (error) {
      warnings.push(
        `Screenshot for variant "${v.name}" failed: ${error instanceof Error ? error.message : error}`
      );
      continue;
    }
    if (!resolved) continue;

    screenshots.push({
      variant: v.variant ?? index,
      file_upload: resolved,
      ...(v.screenshot_label ? { label: v.screenshot_label } : {}),
    });
  }

  return screenshots;
}

function templateSwitchbackInput(template: ExperimentTemplate): SwitchbackInput {
  const values = template.switchback_cluster_values;
  const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
  return {
    cluster: str(template.switchback_cluster),
    clusterValues: Array.isArray(values) ? values.map(String) : parseCSV(str(values)),
    period: str(template.switchback_period),
    duration: str(template.switchback_duration),
    burnIn: str(template.switchback_burn_in),
    burnOut: str(template.switchback_burn_out),
    carryover: str(template.switchback_carryover),
    estimand: str(template.switchback_estimand),
  };
}

function applyTemplateSwitchback(
  payload: Record<string, unknown>,
  template: ExperimentTemplate,
  context: ResolverContext
): void {
  const input = templateSwitchbackInput(template);
  if (!isSwitchback(template.randomization_type)) {
    if (hasSwitchbackInput(input)) {
      throw new Error('Switchback fields need randomization_type: switchback in the template');
    }
    return;
  }
  applySwitchbackFields(payload, input, context.switchbackClusters ?? [], {
    explicitAnalysisType: template.analysis_type,
    explicitSecondaryAnalysisType: template.secondary_metric_analysis_type,
  });
}

// Body-section values arrive as strings; frontmatter values keep YAML types.
function optionalNumber(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number, got "${value}"`);
  return parsed;
}

function optionalBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (text === 'true') return true;
  if (text === 'false') return false;
  throw new Error(`${name} must be true or false, got "${value}"`);
}

function templateHoldoutInput(template: ExperimentTemplate): HoldoutInput {
  const months = template.holdout_duration_months as unknown;
  const runsUntilStopped =
    months === null || ['none', 'null'].includes(String(months).trim().toLowerCase());
  return {
    holdoutType: template.holdout_type,
    holdoutPercentage: optionalNumber(template.holdout_percentage, 'holdout_percentage'),
    percentages: template.percentages,
    durationMonths: runsUntilStopped ? null : optionalNumber(months, 'holdout_duration_months'),
    restartAutomatically: optionalBoolean(
      template.holdout_restart_automatically,
      'holdout_restart_automatically'
    ),
    inclusion: template.holdout_inclusion,
  };
}

/** Holdout participation refs (`<name or id>:<in|out>`) from a template. */
export function templateHoldoutParticipation(template: ExperimentTemplate) {
  const raw = template.holdout_participation;
  const values = Array.isArray(raw) ? raw.map(String) : parseCSV(raw);
  return parseHoldoutParticipation(values);
}

function applyTemplateHoldout(
  payload: Record<string, unknown>,
  template: ExperimentTemplate,
  context: ResolverContext
): void {
  const input = templateHoldoutInput(template);
  if (payload.type === 'holdout') {
    applyHoldoutFields(payload, input, (template.variants ?? []).length > 0);
  } else if (hasHoldoutInput(input)) {
    throw new Error('holdout_* template fields only apply to type: holdout');
  }
  applyHoldoutParticipation(
    payload,
    templateHoldoutParticipation(template),
    context.holdoutIds ?? new Map()
  );
}

const KNOWN_TEMPLATE_KEYS = new Set([
  'name',
  'display_name',
  'type',
  'state',
  'percentage_of_traffic',
  'percentages',
  'unit_type',
  'application',
  'primary_metric',
  'secondary_metrics',
  'guardrail_metrics',
  'exploratory_metrics',
  'owner_id',
  'owners',
  'teams',
  'tags',
  'audience',
  'variants',
  'custom_fields',
  'analysis_type',
  'required_alpha',
  'required_power',
  'baseline_participants',
  'minimum_detectable_effect',
  'baseline_primary_metric_mean',
  'baseline_primary_metric_stdev',
  'group_sequential_futility_type',
  'group_sequential_analysis_count',
  'group_sequential_min_analysis_interval',
  'group_sequential_first_analysis_interval',
  'group_sequential_max_duration_interval',
  'secondary_metric_analysis_type',
  'fully_sequential_max_duration_interval',
  'randomization_type',
  'switchback_cluster',
  'switchback_cluster_values',
  'switchback_period',
  'switchback_duration',
  'switchback_burn_in',
  'switchback_burn_out',
  'switchback_carryover',
  'switchback_estimand',
  'holdout_type',
  'holdout_percentage',
  'holdout_duration_months',
  'holdout_restart_automatically',
  'holdout_inclusion',
  'holdout_participation',
  // Parser metadata, not a user field.
  'parse_warnings',
]);

/** Template keys that only `experiments import` reads. */
export const IMPORT_ONLY_TEMPLATE_KEYS = [
  'timeline',
  'iteration',
  'source',
  'seed',
  'traffic_seed',
  'datasource',
] as const;

export interface BuildPayloadOptions {
  /**
   * Custom field values of the experiment the template changes. A field that the
   * template leaves out, or gives with the stored text, keeps its stored value.
   */
  storedFields?: StoredField[];
  /** Warn about stored values that have no field in the catalogue, e.g. an archived one. */
  warnDroppedFields?: boolean;
  /** Building the create body for an import: import-only keys are expected. */
  forImport?: boolean;
}

export interface BuildPayloadResult {
  payload: Record<string, unknown>;
  warnings: string[];
}

export async function buildExperimentPayload(
  input: ExperimentTemplate,
  context: ResolverContext,
  defaultType = 'test',
  options: BuildPayloadOptions = {}
): Promise<BuildPayloadResult> {
  const template = dropBlankFields(input);
  const warnings: string[] = [...(template.parse_warnings ?? [])];

  const importOnly: readonly string[] = IMPORT_ONLY_TEMPLATE_KEYS;
  const ignoredImportKeys: string[] = [];
  for (const key of Object.keys(template)) {
    if ((template as Record<string, unknown>)[key] === undefined) continue;
    if (importOnly.includes(key)) {
      if (!options.forImport) ignoredImportKeys.push(key);
    } else if (!KNOWN_TEMPLATE_KEYS.has(key)) {
      warnings.push(`Unknown template field "${key}" will be ignored`);
    }
  }
  if (ignoredImportKeys.length > 0) {
    warnings.push(
      `Template fields ${ignoredImportKeys.join(', ')} are only used by experiments import and are ignored`
    );
  }
  const experimentType = template.type ?? defaultType;
  const variants = buildVariants(template);

  const analysisType = template.analysis_type ?? DEFAULT_ANALYSIS_TYPE;

  const payload: Record<string, unknown> = {
    name: template.name,
    display_name: template.display_name ?? template.name,
    type: experimentType,
    state: template.state ?? DEFAULT_STATE,
    percentage_of_traffic: template.percentage_of_traffic ?? DEFAULT_TRAFFIC,
    percentages: template.percentages ?? DEFAULT_PERCENTAGES,
    audience: DEFAULT_AUDIENCE,
    audience_strict: false,
    nr_variants: variants.length,
    variants,
    secondary_metrics: [],
    teams: [],
    experiment_tags: [],
  };

  // Feature flags do not have experiment analysis settings. The feature form
  // deliberately strips these fields before sending its payload; emitting the
  // experiment defaults here makes the backend reject template-created flags
  // (notably the group-sequential interval fields) with HTTP 500.
  if (experimentType !== 'feature') {
    payload.required_alpha = template.required_alpha ?? DEFAULT_REQUIRED_ALPHA;
    payload.required_power = template.required_power ?? DEFAULT_REQUIRED_POWER;
    payload.baseline_participants_per_day =
      template.baseline_participants ?? DEFAULT_BASELINE_PARTICIPANTS;
  }

  if (experimentType !== 'feature') {
    warnings.push(
      ...applyAnalysisFields(payload, {
        analysisType,
        secondaryMetricAnalysisType: template.secondary_metric_analysis_type,
        minimumDetectableEffect: template.minimum_detectable_effect,
        groupSequentialFutilityType: template.group_sequential_futility_type,
        groupSequentialAnalysisCount: template.group_sequential_analysis_count,
        groupSequentialMinAnalysisInterval: template.group_sequential_min_analysis_interval,
        groupSequentialFirstAnalysisInterval: template.group_sequential_first_analysis_interval,
        groupSequentialMaxDurationInterval: template.group_sequential_max_duration_interval,
        fullySequentialMaxDurationInterval: template.fully_sequential_max_duration_interval,
      })
    );
  }
  if (experimentType !== 'feature' && template.baseline_primary_metric_mean)
    payload.baseline_primary_metric_mean = template.baseline_primary_metric_mean;
  if (experimentType !== 'feature' && template.baseline_primary_metric_stdev)
    payload.baseline_primary_metric_stdev = template.baseline_primary_metric_stdev;

  const builtScreenshots = await buildVariantScreenshots(template, warnings);
  payload.variant_screenshots = builtScreenshots;

  if (template.application) {
    const app = resolveByName(context.applications, template.application, 'Application');
    payload.applications = [{ application_id: app.id, application_version: '0' }];
  }

  // A switchback's unit type comes from its cluster and it has no audience;
  // the backend rejects both, so they are neither resolved nor sent.
  const switchback = isSwitchback(template.randomization_type);
  if (switchback && template.unit_type) {
    warnings.push(
      'unit_type is ignored for switchback experiments; the unit type comes from the switchback cluster'
    );
  } else if (template.unit_type) {
    const unitType = resolveByName(context.unitTypes, template.unit_type, 'Unit type');
    payload.unit_type = { unit_type_id: unitType.id };
  }

  if (template.primary_metric) {
    const metric = resolveByName(context.metrics, template.primary_metric, 'Metric');
    payload.primary_metric = { metric_id: metric.id };
  }

  const metricResolver = createNameResolver(context.metrics);
  const resolveMetricNames = (names: string[] | undefined, label: string) =>
    (names ?? []).map((name) => metricResolver(name, label));

  const allMetrics = buildSecondaryMetrics({
    secondary: resolveMetricNames(template.secondary_metrics, 'Secondary metric'),
    guardrail: resolveMetricNames(template.guardrail_metrics, 'Guardrail metric'),
    exploratory: resolveMetricNames(template.exploratory_metrics, 'Exploratory metric'),
  });

  if (experimentType === 'feature') {
    const metrics = template.primary_metric
      ? [resolveByName(context.metrics, template.primary_metric, 'Metric'), ...allMetrics]
      : allMetrics;
    const ids = [
      ...new Set(metrics.map((metric) => ('metric_id' in metric ? metric.metric_id : metric.id))),
    ];
    payload.primary_metric = { metric_id: null };
    payload.secondary_metrics = ids.map((metric_id, order_index) => ({
      metric_id,
      type: 'guardrail',
      order_index,
    }));
  } else if (allMetrics.length > 0) {
    payload.secondary_metrics = allMetrics;
  }

  applyTemplateSwitchback(payload, template, context);
  applyTemplateHoldout(payload, template, context);

  let ownerId: number | undefined;
  if (template.owners && template.owners.length > 0 && context.users) {
    const userLookup = indexUsers(context.users);
    const resolvedOwners: Array<{ user_id: number }> = [];
    for (const ownerRef of template.owners) {
      const asInt = parseInt(String(ownerRef), 10);
      if (!isNaN(asInt) && String(asInt) === String(ownerRef).trim()) {
        resolvedOwners.push({ user_id: asInt });
      } else {
        const matches = matchUserRef(userLookup, String(ownerRef));
        if (matches.length === 1) {
          resolvedOwners.push({ user_id: matches[0]!.id });
        } else if (matches.length > 1) {
          const suggestions = matches.map((u) => `${u.email} (id: ${u.id})`).join(', ');
          warnings.push(
            `Owner "${ownerRef}" matches multiple users: ${suggestions}. Use email to disambiguate.`
          );
        } else {
          warnings.push(`Owner "${ownerRef}" not found, skipping`);
        }
      }
    }
    if (resolvedOwners.length > 0) {
      payload.owners = resolvedOwners;
      ownerId = resolvedOwners[0]!.user_id;
    }
  } else if (template.owner_id) {
    ownerId = Number(template.owner_id);
    payload.owners = [{ user_id: ownerId }];
  }

  if (template.teams && template.teams.length > 0 && context.teams) {
    const teamByName = new Map<string, (typeof context.teams)[number]>();
    for (const team of context.teams) {
      if (typeof team.name !== 'string') continue; // ID-only placeholder
      const key = team.name.toLowerCase();
      if (!teamByName.has(key)) teamByName.set(key, team);
    }
    const teamById = new Map(context.teams.map((team) => [team.id, team]));
    const resolvedTeams: Array<{ team_id: number }> = [];
    for (const teamRef of template.teams) {
      // YAML reads an unquoted ID as a number.
      const teamName = String(teamRef);
      // An ID wins over a team whose name is that number, as in resolveByName.
      const team =
        teamById.get(numericRef(teamName) ?? NaN) ?? teamByName.get(teamName.toLowerCase());
      if (team) {
        resolvedTeams.push({ team_id: team.id });
      } else {
        warnings.push(`Team "${teamName}" not found, skipping`);
      }
    }
    if (resolvedTeams.length > 0) payload.teams = resolvedTeams;
  }

  if (template.tags && template.tags.length > 0 && context.experimentTags) {
    const tagByName = new Map<string, (typeof context.experimentTags)[number]>();
    for (const tag of context.experimentTags) {
      const key = tag.tag.toLowerCase();
      if (!tagByName.has(key)) tagByName.set(key, tag);
    }
    const resolvedTags: Array<{ experiment_tag_id: number }> = [];
    for (const tagName of template.tags.map(String)) {
      const tag = tagByName.get(tagName.toLowerCase());
      if (tag) {
        resolvedTags.push({ experiment_tag_id: tag.id });
      } else {
        warnings.push(`Tag "${tagName}" not found, skipping`);
      }
    }
    if (resolvedTags.length > 0) payload.experiment_tags = resolvedTags;
  }

  if (switchback && template.audience) {
    warnings.push('audience is ignored for switchback experiments');
  } else if (template.audience) {
    try {
      payload.audience = JSON.stringify(JSON.parse(template.audience));
    } catch {
      warnings.push(
        'Audience value is not valid JSON and will be sent as-is. Verify the syntax in your template.'
      );
      payload.audience = template.audience;
    }
  }

  const customFieldResult = buildCustomSectionFieldValues(
    context,
    experimentType,
    ownerId,
    template.custom_fields,
    options
  );
  if (customFieldResult.values) {
    payload.custom_section_field_values = customFieldResult.values;
  }
  warnings.push(...customFieldResult.warnings);

  const customSectionTitles = (context.customSectionFields ?? [])
    .map((f) => f.custom_section?.title)
    .filter((title): title is string => typeof title === 'string');
  warnings.push(
    ...timelineSectionWarnings(template.timeline ?? [], [
      ...KNOWN_BODY_SECTIONS,
      ...customSectionTitles,
    ])
  );
  return { payload, warnings };
}
