import { resolveByName } from './resolver.js';
import { GROUP_SEQUENTIAL_FIELDS } from './analysis.js';

export const RANDOMIZATION_TYPES = ['unit', 'switchback'] as const;
export const SWITCHBACK_ESTIMANDS = ['event_weighted', 'period_weighted'] as const;
// The backend only ships this design.
export const SWITCHBACK_DESIGN_TYPE = 'balanced_block';
// The backend requires the planned duration to cover at least this many periods.
const MIN_SWITCHBACK_PERIODS = 6;
const WHOLE_HOURS = /^(\d+)h$/;

export interface SwitchbackInput {
  cluster?: string | undefined;
  clusterValues?: string[] | undefined;
  period?: string | undefined;
  duration?: string | undefined;
  burnIn?: string | undefined;
  burnOut?: string | undefined;
  carryover?: string | undefined;
  estimand?: string | undefined;
}

export interface SwitchbackAnalysisOptions {
  explicitAnalysisType?: string | undefined;
  explicitSecondaryAnalysisType?: string | undefined;
}

// A switchback takes its unit type from the cluster and its split from the
// variant count, and has no audience; the backend rejects any of these.
const SWITCHBACK_DROPPED_FIELDS = ['unit_type', 'audience', 'audience_strict', 'percentages'];

export function isSwitchback(randomizationType: string | undefined): boolean {
  if (randomizationType === undefined || randomizationType === '') return false;
  if (!(RANDOMIZATION_TYPES as readonly string[]).includes(randomizationType)) {
    throw new Error(`randomization_type must be one of: ${RANDOMIZATION_TYPES.join(', ')}`);
  }
  return randomizationType === 'switchback';
}

/** True when any switchback-only input was given. */
export function hasSwitchbackInput(input: SwitchbackInput): boolean {
  return Object.values(input).some(
    (v) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)
  );
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || String(value).trim() === '') {
    throw new Error(`${name} is required for switchback experiments`);
  }
  return String(value).trim();
}

function wholeHours(value: string, name: string): number {
  const match = WHOLE_HOURS.exec(value);
  const hours = match ? Number(match[1]) : 0;
  if (hours <= 0) {
    throw new Error(`${name} must be a whole number of hours (e.g. "6h"), got "${value}"`);
  }
  return hours;
}

/**
 * Turns a unit-randomized create payload into a switchback one. Mirrors the
 * backend's switchback shape validation so mistakes fail before any request.
 */
export function applySwitchbackFields(
  payload: Record<string, unknown>,
  input: SwitchbackInput,
  clusters: Array<{ id: number; name: string }>,
  opts: SwitchbackAnalysisOptions
): void {
  if (payload.type !== 'test') {
    throw new Error('Switchback: only experiments (type test) can be switchbacks');
  }
  const clusterRef = required(input.cluster, 'switchback_cluster');
  const period = required(input.period, 'switchback_period');
  const duration = required(input.duration, 'switchback_duration');
  const burnIn = required(input.burnIn, 'switchback_burn_in');

  const periodHours = wholeHours(period, 'switchback_period');
  const durationHours = wholeHours(duration, 'switchback_duration');
  if (durationHours % periodHours !== 0) {
    throw new Error(
      `switchback_duration (${duration}) must be a multiple of switchback_period (${period})`
    );
  }
  if (durationHours < MIN_SWITCHBACK_PERIODS * periodHours) {
    throw new Error(
      `switchback_duration (${duration}) must cover at least ${MIN_SWITCHBACK_PERIODS} periods of ${period}`
    );
  }

  if (
    input.estimand !== undefined &&
    !(SWITCHBACK_ESTIMANDS as readonly string[]).includes(input.estimand)
  ) {
    throw new Error(`switchback_estimand must be one of: ${SWITCHBACK_ESTIMANDS.join(', ')}`);
  }

  for (const explicit of [opts.explicitAnalysisType, opts.explicitSecondaryAnalysisType]) {
    if (explicit !== undefined && explicit !== '' && explicit !== 'fixed_horizon') {
      throw new Error(
        `Switchback experiments only support fixed_horizon analysis, got "${explicit}"`
      );
    }
  }

  if (
    payload.percentage_of_traffic !== undefined &&
    Number(payload.percentage_of_traffic) !== 100
  ) {
    throw new Error('Switchback experiments run on all traffic: percentage_of_traffic must be 100');
  }

  const metrics = (payload.secondary_metrics ?? []) as Array<{ type?: string }>;
  if (metrics.some((m) => m.type !== 'guardrail')) {
    throw new Error(
      'Switchback experiments only support guardrail metrics; move secondary and exploratory metrics to guardrail_metrics'
    );
  }

  const cluster = resolveByName(clusters, clusterRef, 'Switchback cluster');

  for (const field of SWITCHBACK_DROPPED_FIELDS) delete payload[field];
  for (const field of GROUP_SEQUENTIAL_FIELDS) delete payload[field];
  delete payload.secondary_metric_analysis_type;
  delete payload.fully_sequential_max_duration_interval;
  payload.analysis_type = 'fixed_horizon';

  payload.randomization_type = 'switchback';
  payload.switchback_cluster = { switchback_cluster_id: cluster.id };
  payload.switchback_cluster_values = (input.clusterValues ?? []).map((v) => String(v).trim());
  payload.switchback_period_interval = period;
  payload.switchback_duration_interval = duration;
  payload.switchback_burn_in = burnIn;
  if (input.burnOut !== undefined && input.burnOut !== '')
    payload.switchback_burn_out = input.burnOut;
  if (input.carryover !== undefined && input.carryover !== '')
    payload.switchback_carryover = input.carryover;
  if (input.estimand !== undefined) payload.switchback_estimand = input.estimand;
  payload.switchback_design_type = SWITCHBACK_DESIGN_TYPE;
}
