import {
  DEFAULT_ANALYSIS_TYPE,
  DEFAULT_FUTILITY_TYPE,
  DEFAULT_MIN_ANALYSIS_INTERVAL,
  DEFAULT_FIRST_ANALYSIS_INTERVAL,
  DEFAULT_MAX_DURATION_INTERVAL,
} from './defaults.js';

export const PRIMARY_ANALYSIS_TYPES = [
  'fixed_horizon',
  'group_sequential',
  'fully_sequential',
] as const;
export const SECONDARY_ANALYSIS_TYPES = ['fixed_horizon', 'fully_sequential'] as const;

export const GROUP_SEQUENTIAL_FIELDS = [
  'group_sequential_futility_type',
  'group_sequential_analysis_count',
  'group_sequential_min_analysis_interval',
  'group_sequential_first_analysis_interval',
  'group_sequential_max_duration_interval',
] as const;

export interface AnalysisInput {
  analysisType?: string | undefined;
  secondaryMetricAnalysisType?: string | undefined;
  minimumDetectableEffect?: string | undefined;
  groupSequentialFutilityType?: string | undefined;
  groupSequentialAnalysisCount?: string | undefined;
  groupSequentialMinAnalysisInterval?: string | undefined;
  groupSequentialFirstAnalysisInterval?: string | undefined;
  groupSequentialMaxDurationInterval?: string | undefined;
  fullySequentialMaxDurationInterval?: string | undefined;
}

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== null && String(value).trim() !== '';
}

function checkAllowed(value: string, allowed: readonly string[], label: string): void {
  if (!allowed.includes(value)) {
    throw new Error(`Invalid ${label} "${value}". Allowed: ${allowed.join(', ')}`);
  }
}

/**
 * Writes the analysis settings into a create payload. The backend rejects an
 * MDE next to a group-sequential max duration, any MDE or group_sequential_*
 * field on a fully sequential experiment, and a fully sequential max duration
 * on any other analysis type, so each combination is settled here.
 */
export function applyAnalysisFields(
  payload: Record<string, unknown>,
  input: AnalysisInput
): string[] {
  const warnings: string[] = [];
  const analysisType = isSet(input.analysisType) ? input.analysisType : DEFAULT_ANALYSIS_TYPE;
  checkAllowed(analysisType, PRIMARY_ANALYSIS_TYPES, 'analysis_type');
  payload.analysis_type = analysisType;

  if (isSet(input.secondaryMetricAnalysisType)) {
    checkAllowed(
      input.secondaryMetricAnalysisType,
      SECONDARY_ANALYSIS_TYPES,
      'secondary_metric_analysis_type'
    );
    payload.secondary_metric_analysis_type = input.secondaryMetricAnalysisType;
  }

  const hasMde = isSet(input.minimumDetectableEffect);
  const hasFsMaxDuration = isSet(input.fullySequentialMaxDurationInterval);

  if (analysisType === 'fully_sequential') {
    if (hasMde) warnings.push('minimum_detectable_effect is ignored for fully_sequential analysis');
    const gsGiven = [
      input.groupSequentialFutilityType,
      input.groupSequentialAnalysisCount,
      input.groupSequentialMinAnalysisInterval,
      input.groupSequentialFirstAnalysisInterval,
      input.groupSequentialMaxDurationInterval,
    ].some(isSet);
    if (gsGiven)
      warnings.push('group_sequential_* fields are ignored for fully_sequential analysis');
    if (hasFsMaxDuration) {
      payload.fully_sequential_max_duration_interval = input.fullySequentialMaxDurationInterval;
    }
    return warnings;
  }

  if (hasFsMaxDuration) {
    throw new Error(
      'fully_sequential_max_duration_interval is only supported when analysis_type is fully_sequential'
    );
  }

  if (hasMde) payload.minimum_detectable_effect = input.minimumDetectableEffect;

  if (analysisType === 'group_sequential') {
    const hasGsMaxDuration = isSet(input.groupSequentialMaxDurationInterval);
    if (hasMde && hasGsMaxDuration) {
      throw new Error(
        'minimum_detectable_effect and group_sequential_max_duration_interval cannot both be set'
      );
    }
    payload.group_sequential_futility_type = isSet(input.groupSequentialFutilityType)
      ? input.groupSequentialFutilityType
      : DEFAULT_FUTILITY_TYPE;
    if (isSet(input.groupSequentialAnalysisCount))
      payload.group_sequential_analysis_count = input.groupSequentialAnalysisCount;
    payload.group_sequential_min_analysis_interval = isSet(input.groupSequentialMinAnalysisInterval)
      ? input.groupSequentialMinAnalysisInterval
      : DEFAULT_MIN_ANALYSIS_INTERVAL;
    payload.group_sequential_first_analysis_interval = isSet(
      input.groupSequentialFirstAnalysisInterval
    )
      ? input.groupSequentialFirstAnalysisInterval
      : DEFAULT_FIRST_ANALYSIS_INTERVAL;
    // The max duration is the alternative to an MDE, so the default only
    // applies when neither was given.
    if (hasGsMaxDuration) {
      payload.group_sequential_max_duration_interval = input.groupSequentialMaxDurationInterval;
    } else if (!hasMde) {
      payload.group_sequential_max_duration_interval = DEFAULT_MAX_DURATION_INTERVAL;
    }
  }

  return warnings;
}

/** Fields an update must clear when it switches to `analysisType`. */
export function analysisTypeResetFields(analysisType: string): Record<string, null> {
  const reset: Record<string, null> = {};
  if (analysisType !== 'group_sequential') {
    for (const field of GROUP_SEQUENTIAL_FIELDS) reset[field] = null;
  }
  if (analysisType === 'fully_sequential') {
    reset.minimum_detectable_effect = null;
  } else {
    reset.fully_sequential_max_duration_interval = null;
  }
  return reset;
}

/**
 * Prepares a template-built payload for merging over a stored experiment:
 * fields the payload's analysis type forbids, and that the payload therefore
 * omits, are nulled so the stored values do not survive the merge.
 */
export function withAnalysisReset(payload: Record<string, unknown>): Record<string, unknown> {
  const analysisType = payload.analysis_type;
  if (typeof analysisType !== 'string') return payload;
  const reset: Record<string, unknown> = analysisTypeResetFields(analysisType);
  if (
    analysisType === 'group_sequential' &&
    payload.minimum_detectable_effect != null &&
    payload.group_sequential_max_duration_interval === undefined
  ) {
    reset.group_sequential_max_duration_interval = null;
  }
  // The reverse: a max duration (explicit or the builder's 6w default) with no
  // MDE in the payload must not meet a stored MDE in the merge.
  if (
    analysisType === 'group_sequential' &&
    payload.group_sequential_max_duration_interval != null &&
    payload.minimum_detectable_effect === undefined
  ) {
    reset.minimum_detectable_effect = null;
  }
  return { ...reset, ...payload };
}

/**
 * Group-sequential defaults for an experiment switching to group_sequential,
 * filling only the settings `stored` (the experiment being updated) lacks.
 * The max duration default is skipped when an MDE is set, as on create.
 */
export function groupSequentialDefaultsFor(
  stored: Record<string, unknown>,
  changes: Record<string, unknown>
): Record<string, string> {
  const current = { ...stored, ...changes };
  const defaults: Record<string, string> = {};
  const fill = (field: string, value: string) => {
    if (current[field] == null || current[field] === '') defaults[field] = value;
  };
  fill('group_sequential_futility_type', DEFAULT_FUTILITY_TYPE);
  fill('group_sequential_min_analysis_interval', DEFAULT_MIN_ANALYSIS_INTERVAL);
  fill('group_sequential_first_analysis_interval', DEFAULT_FIRST_ANALYSIS_INTERVAL);
  if (current.minimum_detectable_effect == null || current.minimum_detectable_effect === '') {
    fill('group_sequential_max_duration_interval', DEFAULT_MAX_DURATION_INTERVAL);
  }
  return defaults;
}
