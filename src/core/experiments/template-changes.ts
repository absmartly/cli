import type { APIClient } from '../../api-client/api-client.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';
import type { ExperimentTemplate } from '../../api-client/template/parser.js';
import { buildPayloadFromTemplate } from '../../api-client/template/build-from-template.js';
import type { BuildPayloadResult } from '../../api-client/payload/builder.js';
import { GROUP_SEQUENTIAL_FIELDS } from '../../api-client/payload/analysis.js';

const PLANNING_FIELDS = [
  'minimum_detectable_effect',
  'fully_sequential_max_duration_interval',
  ...GROUP_SEQUENTIAL_FIELDS,
] as const;

/**
 * Builds the payload of a template that changes an existing experiment. The
 * builder fills in the analysis defaults of a new experiment; the ones the
 * template does not set are left out, so they do not replace stored settings.
 */
export async function buildTemplateChanges(
  client: APIClient,
  experimentId: ExperimentId,
  template: ExperimentTemplate,
  defaultType: string,
  requestedAnalysisType?: string
): Promise<BuildPayloadResult> {
  let analysisType = template.analysis_type || requestedAnalysisType;
  const setsPlanning = PLANNING_FIELDS.some((field) => template[field]);
  if (!analysisType && setsPlanning) {
    // The settings are for the type the experiment already has.
    analysisType = (await client.getExperiment(experimentId)).analysis_type ?? undefined;
  }
  const result = await buildPayloadFromTemplate(
    client,
    analysisType ? { ...template, analysis_type: analysisType } : template,
    defaultType
  );
  // With planning settings but no stored type (a feature restarted as an
  // experiment), or for a switchback, the defaults are needed.
  const needsDefaults =
    (!analysisType && setsPlanning) || result.payload.randomization_type === 'switchback';
  if (template.analysis_type || needsDefaults) return result;

  const payload = { ...result.payload };
  if (!analysisType) delete payload.analysis_type;
  for (const field of GROUP_SEQUENTIAL_FIELDS) if (!template[field]) delete payload[field];
  return { ...result, payload };
}
