import type { APIClient } from '../../api-client/api-client.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';
import type { ExperimentTemplate } from '../../api-client/template/parser.js';
import { dropBlankFields } from '../../api-client/template/blank-fields.js';
import { buildPayloadFromTemplate } from '../../api-client/template/build-from-template.js';
import type { BuildPayloadResult } from '../../api-client/payload/builder.js';
import { GROUP_SEQUENTIAL_FIELDS } from '../../api-client/payload/analysis.js';

const PLANNING_FIELDS = [
  'minimum_detectable_effect',
  'fully_sequential_max_duration_interval',
  ...GROUP_SEQUENTIAL_FIELDS,
] as const;

/** Payload fields the builder always fills in, with the template field that sets each. */
const DEFAULTED_FIELDS = [
  ['required_alpha', 'required_alpha'],
  ['required_power', 'required_power'],
  ['baseline_participants_per_day', 'baseline_participants'],
] as const;

/**
 * Builds the payload of a template that changes an existing experiment. The
 * builder fills in the analysis defaults of a new experiment; the ones the
 * template does not set are left out, so they do not replace stored settings.
 */
export async function buildTemplateChanges(
  client: APIClient,
  experimentId: ExperimentId,
  input: ExperimentTemplate,
  defaultType: string,
  requestedAnalysisType?: string
): Promise<BuildPayloadResult> {
  const template = dropBlankFields(input);
  // Features have no analysis settings.
  if ((template.type ?? defaultType) === 'feature')
    return buildPayloadFromTemplate(client, template, defaultType);

  const stored = (await client.getExperiment(experimentId)) as Record<string, unknown>;
  const storedAnalysisType = (stored.analysis_type as string | null) || undefined;
  let analysisType = template.analysis_type || requestedAnalysisType;
  if (!analysisType && PLANNING_FIELDS.some((field) => template[field])) {
    // The settings are for the type the experiment already has.
    analysisType = storedAnalysisType;
  }
  if (!template.analysis_type && analysisType && analysisType !== 'group_sequential') {
    const unsupported = GROUP_SEQUENTIAL_FIELDS.find((field) => template[field]);
    if (unsupported) {
      throw new Error(
        `${unsupported} is only supported when analysis_type is group_sequential, not ${analysisType}; ` +
          'set analysis_type in the file to change it'
      );
    }
  }
  const result = await buildPayloadFromTemplate(
    client,
    analysisType ? { ...template, analysis_type: analysisType } : template,
    defaultType
  );
  // Nothing is stored for e.g. a feature that becomes an experiment, which
  // needs the defaults.
  if (!storedAnalysisType) return result;

  const payload = { ...result.payload };
  for (const [field, source] of DEFAULTED_FIELDS) {
    if (!template[source] && stored[field] != null) delete payload[field];
  }
  // A switchback has a fixed analysis type, which the builder sets.
  if (!template.analysis_type && payload.randomization_type !== 'switchback') {
    if (!analysisType) delete payload.analysis_type;
    for (const field of GROUP_SEQUENTIAL_FIELDS) if (!template[field]) delete payload[field];
  }
  return { ...result, payload };
}
