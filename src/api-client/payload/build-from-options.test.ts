import { describe, it, expect } from 'vitest';
import { buildPayloadFromOptions } from './build-from-options.js';

describe('buildPayloadFromOptions', () => {
  it('should build minimal payload with defaults', async () => {
    const data = await buildPayloadFromOptions({ name: 'exp', type: 'test' });
    expect(data.name).toBe('exp');
    expect(data.analysis_type).toBe('group_sequential');
    expect(data.group_sequential_futility_type).toBe('binding');
    expect(data.group_sequential_min_analysis_interval).toBe('1d');
    expect(data.group_sequential_first_analysis_interval).toBe('7d');
    expect(data.group_sequential_max_duration_interval).toBe('6w');
  });

  it('should not include group_sequential fields for fixed_horizon', async () => {
    const data = await buildPayloadFromOptions({
      name: 'exp',
      type: 'test',
      analysisType: 'fixed_horizon',
    });
    expect(data.analysis_type).toBe('fixed_horizon');
    expect(data.group_sequential_futility_type).toBeUndefined();
    expect(data.group_sequential_min_analysis_interval).toBeUndefined();
    expect(data.group_sequential_first_analysis_interval).toBeUndefined();
    expect(data.group_sequential_max_duration_interval).toBeUndefined();
    expect(data.group_sequential_analysis_count).toBeUndefined();
  });

  it('should allow overriding group_sequential fields', async () => {
    const data = await buildPayloadFromOptions({
      name: 'exp',
      type: 'test',
      analysisType: 'group_sequential',
      groupSequentialFutilityType: 'non_binding',
      groupSequentialAnalysisCount: '10',
      groupSequentialMinAnalysisInterval: '2d',
      groupSequentialFirstAnalysisInterval: '14d',
      groupSequentialMaxDurationInterval: '12w',
    });
    expect(data.group_sequential_futility_type).toBe('non_binding');
    expect(data.group_sequential_analysis_count).toBe('10');
    expect(data.group_sequential_min_analysis_interval).toBe('2d');
    expect(data.group_sequential_first_analysis_interval).toBe('14d');
    expect(data.group_sequential_max_duration_interval).toBe('12w');
  });

  it('omits the 6w GST max duration when an MDE is given', async () => {
    const data = await buildPayloadFromOptions({
      name: 'exp',
      type: 'test',
      minimumDetectableEffect: '5',
    });
    expect(data.minimum_detectable_effect).toBe('5');
    expect(data).not.toHaveProperty('group_sequential_max_duration_interval');
  });

  it('builds fully sequential from options', async () => {
    const data = await buildPayloadFromOptions({
      name: 'exp',
      type: 'test',
      analysisType: 'fully_sequential',
      secondaryMetricAnalysisType: 'fully_sequential',
      fullySequentialMaxDurationInterval: '8w',
    });
    expect(data.analysis_type).toBe('fully_sequential');
    expect(data.secondary_metric_analysis_type).toBe('fully_sequential');
    expect(data.fully_sequential_max_duration_interval).toBe('8w');
    expect(Object.keys(data).some((k) => k.startsWith('group_sequential_'))).toBe(false);
  });

  it('should include minimum_detectable_effect when set', async () => {
    const data = await buildPayloadFromOptions({
      name: 'exp',
      type: 'test',
      minimumDetectableEffect: '5.0',
    });
    expect(data.minimum_detectable_effect).toBe('5.0');
  });

  it('should not include minimum_detectable_effect when not set', async () => {
    const data = await buildPayloadFromOptions({ name: 'exp', type: 'test' });
    expect(data.minimum_detectable_effect).toBeUndefined();
  });

  it('should include baseline metric stats when set', async () => {
    const data = await buildPayloadFromOptions({
      name: 'exp',
      type: 'test',
      baselinePrimaryMetricMean: '42.5',
      baselinePrimaryMetricStdev: '10.2',
    });
    expect(data.baseline_primary_metric_mean).toBe('42.5');
    expect(data.baseline_primary_metric_stdev).toBe('10.2');
  });

  it('should not include baseline metric stats when not set', async () => {
    const data = await buildPayloadFromOptions({ name: 'exp', type: 'test' });
    expect(data.baseline_primary_metric_mean).toBeUndefined();
    expect(data.baseline_primary_metric_stdev).toBeUndefined();
  });

  it('builds a switchback from options, resolving the cluster with the client', async () => {
    const client = {
      listSwitchbackClusters: async () => [{ id: 7, name: 'Store' }],
      resolveMetrics: async (names: string[]) => names.map((n, i) => ({ id: i + 1, name: n })),
      listCustomSectionFields: async () => [],
    };
    const data = await buildPayloadFromOptions(
      {
        name: 'sb',
        type: 'test',
        guardrailMetrics: 'clicks',
        randomizationType: 'switchback',
        switchback: {
          cluster: 'Store',
          clusterValues: ['a', 'b'],
          period: '6h',
          duration: '144h',
          burnIn: '30m',
        },
      },
      client as never
    );
    expect(data).toMatchObject({
      randomization_type: 'switchback',
      switchback_cluster: { switchback_cluster_id: 7 },
      switchback_cluster_values: ['a', 'b'],
      switchback_period_interval: '6h',
      switchback_duration_interval: '144h',
      switchback_burn_in: '30m',
      analysis_type: 'fixed_horizon',
    });
    expect(data).not.toHaveProperty('unit_type');
    expect(data).not.toHaveProperty('percentages');
  });

  it('rejects switchback options without --randomization-type switchback', async () => {
    await expect(
      buildPayloadFromOptions({ name: 'x', type: 'test', switchback: { period: '6h' } })
    ).rejects.toThrow(/--randomization-type switchback/);
  });

  it('builds a holdout from options', async () => {
    const data = await buildPayloadFromOptions({
      name: 'ho',
      type: 'holdout',
      holdout: { holdoutType: 'full', holdoutPercentage: 4, durationMonths: 3 },
    });
    expect(data).toMatchObject({
      type: 'holdout',
      percentages: '4/96',
      nr_variants: 2,
      holdout_type: 'full',
      holdout_duration_months: 3,
      holdout_restart_automatically: false,
      holdout_inclusion: 'opt_out',
    });
    expect(data).not.toHaveProperty('analysis_type');
  });

  it('rejects holdout options on a regular experiment', async () => {
    await expect(
      buildPayloadFromOptions({ name: 'x', type: 'test', holdout: { holdoutType: 'full' } })
    ).rejects.toThrow(/--type holdout/);
  });

  it('resolves --holdout-participation with the client', async () => {
    const client = {
      searchHoldouts: async (q: string) => (q === 'Global' ? [{ id: 30, name: 'Global' }] : []),
      listCustomSectionFields: async () => [],
    };
    const data = await buildPayloadFromOptions(
      { name: 'x', type: 'test', holdoutParticipation: ['Global:out', '12:in'] },
      client as never
    );
    expect(data.holdout_participation).toEqual([
      { holdout_experiment_id: 30, mode: 'out' },
      { holdout_experiment_id: 12, mode: 'in' },
    ]);
  });

  it('keeps holdout participation by ID without a client and rejects names', async () => {
    const build = (ref: string) =>
      buildPayloadFromOptions({ name: 'x', type: 'test', holdoutParticipation: [ref] });
    expect((await build('30:out')).holdout_participation).toEqual([
      { holdout_experiment_id: 30, mode: 'out' },
    ]);
    await expect(build('Global:out')).rejects.toThrow(
      'Holdout "Global" needs an API client to resolve its name; use its ID'
    );
  });

  it('keeps --variant-config for holdout arms when --variants is omitted', async () => {
    const data = await buildPayloadFromOptions({
      name: 'ho',
      type: 'holdout',
      variantConfig: ['{"a":0}', '{"a":1}'],
      holdout: { holdoutType: 'full', holdoutPercentage: 5 },
    });
    expect(data.variants).toEqual([
      { name: 'held_out', variant: 0, config: '{"a":0}' },
      { name: 'normal', variant: 1, config: '{"a":1}' },
    ]);
  });

  it('keeps all three --variant-config values for an all_full_on holdout', async () => {
    const data = await buildPayloadFromOptions({
      name: 'ho',
      type: 'holdout',
      variantConfig: ['{"a":0}', '{"a":1}', '{"a":2}'],
      holdout: { holdoutType: 'all_full_on', holdoutPercentage: 5 },
    });
    expect(data.variants).toEqual([
      { name: 'held_out', variant: 0, config: '{"a":0}' },
      { name: 'full_on_only', variant: 1, config: '{"a":1}' },
      { name: 'normal', variant: 2, config: '{"a":2}' },
    ]);
  });

  it('rejects --unit-type and --audience on a switchback', async () => {
    await expect(
      buildPayloadFromOptions({
        name: 'sb',
        type: 'test',
        randomizationType: 'switchback',
        audience: '{}',
      })
    ).rejects.toThrow(/do not apply to switchback experiments/);
  });
});
