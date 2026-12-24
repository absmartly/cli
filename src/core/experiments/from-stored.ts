import type { APIClient } from '../../api-client/api-client.js';
import { experimentToInput } from '../../api-client/experiment-transform.js';
import { GROUP_SEQUENTIAL_FIELDS, withAnalysisReset } from '../../api-client/payload/analysis.js';
import { buildPayloadFromTemplate } from '../../api-client/template/build-from-template.js';
import { storedFields, withExportedText } from '../../api-client/template/custom-fields.js';
import {
  parseExperimentMarkdown,
  type ExperimentTemplate,
  type ParseTemplateOptions,
  type VariantTemplate,
} from '../../api-client/template/parser.js';
import {
  experimentToMarkdown,
  type SerializerOptions,
} from '../../api-client/template/serializer.js';
import type { Experiment } from '../../api-client/types.js';

type Row = Record<string, unknown>;
type TemplateKey = keyof ExperimentTemplate;

const METRIC_LISTS: TemplateKey[] = [
  'secondary_metrics',
  'guardrail_metrics',
  'exploratory_metrics',
];
const ANALYSIS_FIELDS: TemplateKey[] = [
  'analysis_type',
  'minimum_detectable_effect',
  ...GROUP_SEQUENTIAL_FIELDS,
  'secondary_metric_analysis_type',
  'fully_sequential_max_duration_interval',
];
/** Settings that the payload holds as the template gives them, by payload field. */
const PLAIN_FIELDS: Record<string, TemplateKey> = {
  name: 'name',
  display_name: 'display_name',
  type: 'type',
  state: 'state',
  percentage_of_traffic: 'percentage_of_traffic',
  percentages: 'percentages',
  required_alpha: 'required_alpha',
  required_power: 'required_power',
  baseline_participants_per_day: 'baseline_participants',
  ...Object.fromEntries(ANALYSIS_FIELDS.map((key) => [key, key])),
};
/** Stored settings that an export leaves out. */
const UNEXPORTED_FIELDS = ['baseline_primary_metric_mean', 'baseline_primary_metric_stdev'];

function storedVariants(experiment: Row): VariantTemplate[] {
  return ((experiment.variants as Row[] | undefined) ?? []).map(({ variant, name, config }, i) => ({
    variant: (variant as number | undefined) ?? i,
    name: (name as string | null) ?? '',
    ...(config ? { config: typeof config === 'string' ? config : JSON.stringify(config) } : {}),
  }));
}

/**
 * The template of a stored experiment, to be edited. Free text is taken from
 * the experiment itself, since a template file cannot hold all of it.
 */
export async function templateOfStored(
  experiment: Experiment,
  parseOptions: ParseTemplateOptions,
  exportOptions?: SerializerOptions
): Promise<ExperimentTemplate> {
  const stored = experiment as Row;
  const variants = storedVariants(stored);
  const markdown = await experimentToMarkdown(
    {
      ...stored,
      audience: undefined,
      variants: variants.map(({ variant }) => ({ variant, name: 'x' })),
      custom_section_field_values: [],
    } as unknown as Experiment,
    exportOptions
  );
  const template = parseExperimentMarkdown(markdown, parseOptions);
  if (variants.length > 0) {
    // The parsed ones only add the screenshots.
    template.variants = variants.map((variant) => ({
      ...template.variants?.find((parsed) => parsed.variant === variant.variant),
      ...variant,
    }));
  }
  const { audience } = stored;
  if (audience && stored.randomization_type !== 'switchback')
    template.audience = typeof audience === 'string' ? audience : JSON.stringify(audience);
  const fields = storedFields(stored).filter(({ title, text }) => title && text.trim());
  template.custom_fields = Object.fromEntries(
    fields.map(({ title, text }) => [title, text.trim()])
  );
  return template;
}

/** A setting without differences that do not count: YAML types, outer whitespace, blank values. */
function normalized(value: unknown): unknown {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'object') return String(value).trim();
  const entries = Object.entries(value)
    .map(([key, item]) => [key, normalized(item)] as const)
    .filter(([, item]) => item !== '');
  return entries.length === 0 ? '' : entries.sort(([a], [b]) => (a < b ? -1 : 1));
}

/** Fills what the API needs and an older row may lack. */
const withRowDefaults = (field: string) => (row: Row, index: number) => {
  if (field === 'applications')
    return { ...row, application_version: row.application_version ?? '0' };
  if (field === 'secondary_metrics') return { ...row, order_index: row.order_index ?? index };
  return row;
};

const isSame = (a: unknown, b: unknown) =>
  JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));

function isSameJson(a: string | undefined, b: string | undefined): boolean {
  try {
    return JSON.stringify(JSON.parse(a ?? '')) === JSON.stringify(JSON.parse(b ?? ''));
  } catch {
    return isSame(a, b);
  }
}

export interface StoredPayload {
  /** The whole experiment, with everything unchanged as stored. */
  payload: Row;
  /** Only what the edit changed, to merge over the stored experiment. */
  changes: Row;
  warnings: string[];
}

/**
 * Builds the payload of `edited`, a changed copy of `base` (the template of
 * `experiment`). What did not change is sent as stored: it is neither looked up
 * by name nor read back from the template.
 */
export async function buildPayloadFromStored(
  client: APIClient,
  experiment: Experiment,
  base: ExperimentTemplate,
  edited: ExperimentTemplate,
  defaultType: string
): Promise<StoredPayload> {
  const stored = experiment as Row;
  const input = experimentToInput(experiment);
  const isTypeKept = !stored.type || stored.type === (edited.type ?? defaultType);
  const isKept = (...keys: TemplateKey[]) => keys.every((key) => isSame(base[key], edited[key]));
  const isFeature = (edited.type ?? defaultType) === 'feature';
  const kept: Row = {};
  const template: ExperimentTemplate = { ...edited };

  const keepRecords = (field: string, idKey: string, ...keys: TemplateKey[]) => {
    const value = input[field] as Row | Row[] | undefined;
    const rows = Array.isArray(value) ? value : value ? [value] : [];
    if (rows.length === 0 || rows.some((row) => !row[idKey]) || !isKept(...keys)) return;
    kept[field] = Array.isArray(value) ? value.map(withRowDefaults(field)) : value;
    // An unchanged reference may be to an archived record, or share its name with another.
    for (const key of keys) delete template[key];
  };
  if (edited.randomization_type !== 'switchback')
    keepRecords('unit_type', 'unit_type_id', 'unit_type');
  keepRecords('applications', 'application_id', 'application');
  keepRecords('teams', 'team_id', 'teams');
  keepRecords('experiment_tags', 'experiment_tag_id', 'tags');
  keepRecords('owners', 'user_id', 'owners');
  // The first owner is the default of user fields.
  if (kept.owners) template.owners = input.owners.map(({ user_id }) => String(user_id));
  // A feature has all its metrics in one list.
  if (isTypeKept && (!isFeature || isKept('primary_metric', ...METRIC_LISTS))) {
    keepRecords('primary_metric', 'metric_id', 'primary_metric');
    keepRecords('secondary_metrics', 'metric_id', ...METRIC_LISTS);
  }

  const isAudienceKept = Boolean(base.audience) && isSameJson(base.audience, edited.audience);
  if (isAudienceKept) delete template.audience;

  const baseVariants = base.variants ?? [];
  const keptVariants = (edited.variants ?? []).map((variant) => {
    const index = baseVariants.findIndex((other) => other.variant === variant.variant);
    return index !== -1 && isSame(baseVariants[index], variant) ? input.variants[index] : undefined;
  });
  const areVariantsKept =
    keptVariants.length === baseVariants.length && keptVariants.every((v) => v !== undefined);
  // The config of a kept variant is not checked; it need not even be JSON.
  if (edited.variants) {
    template.variants = edited.variants.map(({ config, ...variant }, index) =>
      keptVariants[index] || config === undefined ? variant : { ...variant, config }
    );
  }

  // Only changed fields: two fields may share a title.
  template.custom_fields = Object.fromEntries(
    Object.entries(edited.custom_fields ?? {}).filter(
      ([title, text]) => !isSame(base.custom_fields?.[title], text)
    )
  );
  // A field that was removed is cleared, not kept.
  const titles = new Set(
    Object.keys(edited.custom_fields ?? {}).map((title) => title.toLowerCase())
  );
  for (const title of Object.keys(base.custom_fields ?? {}))
    if (!titles.has(title.toLowerCase())) template.custom_fields[title] = '';

  const fields = storedFields(stored);
  const built = await buildPayloadFromTemplate(client, template, defaultType, {
    storedFields: withExportedText(fields),
    warnDroppedFields: true,
  });
  const payload = built.payload;
  const { warnings } = built;

  Object.assign(payload, kept);
  for (const [field, key] of Object.entries(PLAIN_FIELDS)) {
    if (field in payload && stored[field] != null && stored[field] !== '' && isKept(key))
      payload[field] = stored[field];
  }
  if (!isFeature) {
    for (const field of UNEXPORTED_FIELDS)
      if (!(field in payload) && stored[field] != null) payload[field] = stored[field];
  }
  if ('audience_strict' in payload && typeof stored.audience_strict === 'boolean')
    payload.audience_strict = stored.audience_strict;
  if (isAudienceKept && 'audience' in payload) payload.audience = stored.audience;
  const variants = payload.variants as Row[];
  keptVariants.forEach((variant, index) => {
    if (variant) variants[index] = { ...variant };
  });
  const screenshotsOf = (template: ExperimentTemplate) =>
    (template.variants ?? []).map(({ variant, screenshot, screenshot_id, screenshot_label }) => [
      variant,
      screenshot,
      screenshot_id,
      screenshot_label,
    ]);
  const areScreenshotsKept =
    isSame(screenshotsOf(base), screenshotsOf(edited)) &&
    input.variant_screenshots.every((row) => row.screenshot_file_upload_id);
  if (areScreenshotsKept) payload.variant_screenshots = input.variant_screenshots;

  return { payload, changes: changesOf(), warnings };

  function changesOf(): Row {
    if (!isTypeKept) return withAnalysisReset(payload);
    const unchanged = new Set([...Object.keys(kept), ...UNEXPORTED_FIELDS, 'audience_strict']);
    if (isAudienceKept || isKept('audience')) unchanged.add('audience');
    if (areVariantsKept) unchanged.add('variants').add('nr_variants');
    if (areScreenshotsKept) unchanged.add('variant_screenshots');
    if (isKept('custom_fields')) unchanged.add('custom_section_field_values');
    const isAnalysisKept = isKept(...ANALYSIS_FIELDS);
    for (const [field, key] of Object.entries(PLAIN_FIELDS)) {
      const isAnalysis = ANALYSIS_FIELDS.includes(key);
      if (isAnalysis ? isAnalysisKept : isKept(key)) unchanged.add(field);
    }
    const sources: Record<string, TemplateKey[]> = {
      unit_type: ['unit_type'],
      applications: ['application'],
      teams: ['teams'],
      experiment_tags: ['tags'],
      owners: ['owners', 'owner_id'],
      primary_metric: isFeature ? ['primary_metric', ...METRIC_LISTS] : ['primary_metric'],
      secondary_metrics: isFeature ? ['primary_metric', ...METRIC_LISTS] : METRIC_LISTS,
      holdout_participation: ['holdout_participation'],
    };
    for (const [field, keys] of Object.entries(sources)) if (isKept(...keys)) unchanged.add(field);
    const isDesign = (field: string) => /^(?:randomization_type|switchback_|holdout_)/.test(field);
    const designKeys = [...Object.keys(base), ...Object.keys(edited)].filter(isDesign);
    if (isKept(...(designKeys as TemplateKey[])))
      Object.keys(payload)
        .filter(isDesign)
        .forEach((field) => unchanged.add(field));

    const changes = Object.fromEntries(
      Object.entries(payload).filter(([field]) => !unchanged.has(field))
    );
    if (changes.custom_section_field_values)
      changes.custom_section_field_values = withStoredFieldValues(
        experiment,
        changes.custom_section_field_values as Row,
        edited.type ?? defaultType
      );
    return withAnalysisReset(changes);
  }
}

/**
 * Field values for a request that replaces all of them: the stored values that
 * `values` does not hold are added, archived fields included.
 */
export function withStoredFieldValues(experiment: Experiment, values: Row, type: string): Row {
  const stored = experiment as Row;
  // The fields of another type are not those of this one.
  if (stored.type && stored.type !== type) return values;
  return { ...experimentToInput(experiment).custom_section_field_values, ...values };
}
