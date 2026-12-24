import type { ExperimentTemplate } from './parser.js';
import { dropBlankFields } from './blank-fields.js';
import { analysisTypeResetFields } from '../payload/analysis.js';
import { DEFAULT_ANALYSIS_TYPE } from '../payload/defaults.js';

/**
 * Drops base analysis settings that the overrides rule out: those the new
 * analysis type does not support, and the other half of the MDE / max duration
 * pair. Settings the overrides give themselves are merged afterwards.
 */
function dropReplacedAnalysisSettings(
  merged: Record<string, unknown>,
  overrides: ExperimentTemplate
): void {
  if (overrides.analysis_type) {
    for (const key of Object.keys(analysisTypeResetFields(overrides.analysis_type)))
      delete merged[key];
  }
  const analysisType = overrides.analysis_type || merged.analysis_type || DEFAULT_ANALYSIS_TYPE;
  if (analysisType !== 'group_sequential') return;
  if (overrides.group_sequential_max_duration_interval) delete merged.minimum_detectable_effect;
  if (overrides.minimum_detectable_effect) delete merged.group_sequential_max_duration_interval;
}

export function mergeTemplateOverrides(
  base: ExperimentTemplate,
  file: ExperimentTemplate
): ExperimentTemplate {
  const overrides = dropBlankFields(file);
  const merged = { ...base } as Record<string, unknown>;
  dropReplacedAnalysisSettings(merged, overrides);
  // The base split only fits the same number of variants.
  const variantCount = overrides.variants?.length;
  if (variantCount && String(base.percentages ?? '').split('/').length !== variantCount)
    delete merged.percentages;
  const { custom_fields: fields = {}, ...settings } = overrides;
  if (Object.keys(fields).length > 0) {
    const replaced = new Set(Object.keys(fields).map((title) => title.toLowerCase()));
    const others = Object.entries(base.custom_fields ?? {}).filter(
      ([title]) => !replaced.has(title.toLowerCase())
    );
    merged.custom_fields = { ...Object.fromEntries(others), ...fields };
  }
  for (const [key, value] of Object.entries(settings)) {
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (
      typeof value === 'object' &&
      !Array.isArray(value) &&
      value !== null &&
      Object.keys(value).length === 0
    )
      continue;
    merged[key] = value;
  }
  return merged as ExperimentTemplate;
}
