import { describe, it, expect } from 'vitest';
import { applySwitchbackFields, isSwitchback, type SwitchbackInput } from './switchback.js';

const clusters = [
  { id: 7, name: 'Store' },
  { id: 8, name: 'Country' },
];

const input: SwitchbackInput = {
  cluster: 'store',
  clusterValues: ['s-01', 's-02'],
  period: '6h',
  duration: '144h',
  burnIn: '30m',
};

function basePayload(): Record<string, unknown> {
  return {
    name: 'sb',
    type: 'test',
    unit_type: { unit_type_id: 1 },
    audience: '{"filter":[{"and":[]}]}',
    audience_strict: false,
    percentages: '50/50',
    percentage_of_traffic: 100,
    analysis_type: 'group_sequential',
    group_sequential_futility_type: 'binding',
    group_sequential_max_duration_interval: '6w',
    secondary_metrics: [{ metric_id: 3, type: 'guardrail', order_index: 0 }],
  };
}

describe('isSwitchback', () => {
  it('accepts unit, switchback and undefined', () => {
    expect(isSwitchback(undefined)).toBe(false);
    expect(isSwitchback('unit')).toBe(false);
    expect(isSwitchback('switchback')).toBe(true);
  });

  it('rejects other randomization types', () => {
    expect(() => isSwitchback('cluster')).toThrow(
      /randomization_type must be one of: unit, switchback/
    );
  });
});

describe('applySwitchbackFields', () => {
  it('writes the switchback fields with the cluster resolved by name', () => {
    const payload = basePayload();
    applySwitchbackFields(payload, { ...input, burnOut: '0m', carryover: '15m' }, clusters, {});
    expect(payload).toEqual({
      name: 'sb',
      type: 'test',
      percentage_of_traffic: 100,
      analysis_type: 'fixed_horizon',
      secondary_metrics: [{ metric_id: 3, type: 'guardrail', order_index: 0 }],
      randomization_type: 'switchback',
      switchback_cluster: { switchback_cluster_id: 7 },
      switchback_cluster_values: ['s-01', 's-02'],
      switchback_period_interval: '6h',
      switchback_duration_interval: '144h',
      switchback_burn_in: '30m',
      switchback_burn_out: '0m',
      switchback_carryover: '15m',
      switchback_design_type: 'balanced_block',
    });
  });

  it('resolves the cluster by id', () => {
    const payload = basePayload();
    applySwitchbackFields(payload, { ...input, cluster: '8' }, clusters, {});
    expect(payload.switchback_cluster).toEqual({ switchback_cluster_id: 8 });
  });

  it('sends an empty value list (all values) when none are given', () => {
    const payload = basePayload();
    const { clusterValues: _omit, ...rest } = input;
    applySwitchbackFields(payload, rest, clusters, {});
    expect(payload.switchback_cluster_values).toEqual([]);
  });

  it('passes the estimand through and validates it', () => {
    const payload = basePayload();
    applySwitchbackFields(payload, { ...input, estimand: 'period_weighted' }, clusters, {});
    expect(payload.switchback_estimand).toBe('period_weighted');
    expect(() =>
      applySwitchbackFields(basePayload(), { ...input, estimand: 'mean' }, clusters, {})
    ).toThrow(/switchback_estimand must be one of: event_weighted, period_weighted/);
  });

  it('rejects an explicit non fixed_horizon analysis type', () => {
    expect(() =>
      applySwitchbackFields(basePayload(), input, clusters, {
        explicitAnalysisType: 'fully_sequential',
      })
    ).toThrow(/Switchback experiments only support fixed_horizon analysis/);
    expect(() =>
      applySwitchbackFields(basePayload(), input, clusters, {
        explicitSecondaryAnalysisType: 'fully_sequential',
      })
    ).toThrow(/fixed_horizon/);
  });

  it('removes the secondary analysis type and fully sequential fields', () => {
    const payload = {
      ...basePayload(),
      fully_sequential_max_duration_interval: '8w',
      minimum_detectable_effect: '5',
    };
    applySwitchbackFields(payload, input, clusters, {});
    expect(payload).not.toHaveProperty('fully_sequential_max_duration_interval');
    expect(payload.minimum_detectable_effect).toBe('5');
  });

  it('requires a cluster, a period, a duration and a burn-in', () => {
    for (const key of ['cluster', 'period', 'duration', 'burnIn'] as const) {
      const partial = { ...input, [key]: undefined };
      expect(() => applySwitchbackFields(basePayload(), partial, clusters, {})).toThrow(
        /is required for switchback experiments/
      );
    }
  });

  it('rejects a period that is not whole hours', () => {
    expect(() =>
      applySwitchbackFields(basePayload(), { ...input, period: '90m' }, clusters, {})
    ).toThrow(/switchback_period must be a whole number of hours/);
    expect(() =>
      applySwitchbackFields(basePayload(), { ...input, period: '0h' }, clusters, {})
    ).toThrow(/switchback_period must be a whole number of hours/);
  });

  it('rejects a duration shorter than 6 periods', () => {
    expect(() =>
      applySwitchbackFields(basePayload(), { ...input, duration: '30h' }, clusters, {})
    ).toThrow(/at least 6 periods/);
  });

  it('rejects a duration that is not a multiple of the period', () => {
    expect(() =>
      applySwitchbackFields(basePayload(), { ...input, duration: '40h' }, clusters, {})
    ).toThrow(/multiple of switchback_period/);
  });

  it('rejects non-guardrail secondary metrics', () => {
    const payload = {
      ...basePayload(),
      secondary_metrics: [{ metric_id: 3, type: 'secondary', order_index: 0 }],
    };
    expect(() => applySwitchbackFields(payload, input, clusters, {})).toThrow(
      /only support guardrail metrics/
    );
  });

  it('rejects traffic other than 100%', () => {
    const payload = { ...basePayload(), percentage_of_traffic: 50 };
    expect(() => applySwitchbackFields(payload, input, clusters, {})).toThrow(
      /percentage_of_traffic must be 100/
    );
  });

  it('rejects feature flags', () => {
    const payload = { ...basePayload(), type: 'feature' };
    expect(() => applySwitchbackFields(payload, input, clusters, {})).toThrow(
      /only experiments \(type test\) can be switchbacks/
    );
  });

  it('rejects an unknown cluster with the available names', () => {
    expect(() =>
      applySwitchbackFields(basePayload(), { ...input, cluster: 'region' }, clusters, {})
    ).toThrow(/Switchback cluster "region" not found/);
  });
});
