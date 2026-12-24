import { describe, it, expect } from 'vitest';
import { applyAnalysisFields, analysisTypeResetFields, withAnalysisReset } from './analysis.js';

describe('applyAnalysisFields', () => {
  it('defaults to group_sequential with 6w max duration when no MDE', () => {
    const payload: Record<string, unknown> = {};
    const warnings = applyAnalysisFields(payload, {});
    expect(payload).toEqual({
      analysis_type: 'group_sequential',
      group_sequential_futility_type: 'binding',
      group_sequential_min_analysis_interval: '1d',
      group_sequential_first_analysis_interval: '7d',
      group_sequential_max_duration_interval: '6w',
    });
    expect(warnings).toEqual([]);
  });

  it('omits the 6w default when an MDE is given', () => {
    const payload: Record<string, unknown> = {};
    applyAnalysisFields(payload, {
      analysisType: 'group_sequential',
      minimumDetectableEffect: '5',
    });
    expect(payload.minimum_detectable_effect).toBe('5');
    expect(payload).not.toHaveProperty('group_sequential_max_duration_interval');
    expect(payload.group_sequential_futility_type).toBe('binding');
  });

  it('rejects an explicit MDE together with an explicit GST max duration', () => {
    expect(() =>
      applyAnalysisFields(
        {},
        { minimumDetectableEffect: '5', groupSequentialMaxDurationInterval: '8w' }
      )
    ).toThrow(/cannot both be set/);
  });

  it('builds fully_sequential without MDE or group_sequential fields', () => {
    const payload: Record<string, unknown> = {};
    const warnings = applyAnalysisFields(payload, {
      analysisType: 'fully_sequential',
      minimumDetectableEffect: '5',
      fullySequentialMaxDurationInterval: '8w',
    });
    expect(payload).toEqual({
      analysis_type: 'fully_sequential',
      fully_sequential_max_duration_interval: '8w',
    });
    expect(warnings).toEqual([
      'minimum_detectable_effect is ignored for fully_sequential analysis',
    ]);
  });

  it('warns about group_sequential fields given for fully_sequential', () => {
    const payload: Record<string, unknown> = {};
    const warnings = applyAnalysisFields(payload, {
      analysisType: 'fully_sequential',
      groupSequentialFutilityType: 'binding',
    });
    expect(Object.keys(payload).some((k) => k.startsWith('group_sequential_'))).toBe(false);
    expect(warnings).toEqual([
      'group_sequential_* fields are ignored for fully_sequential analysis',
    ]);
  });

  it('keeps the MDE and adds no sequential fields for fixed_horizon', () => {
    const payload: Record<string, unknown> = {};
    applyAnalysisFields(payload, { analysisType: 'fixed_horizon', minimumDetectableEffect: '3' });
    expect(payload).toEqual({ analysis_type: 'fixed_horizon', minimum_detectable_effect: '3' });
  });

  it('accepts secondary_metric_analysis_type fully_sequential and rejects group_sequential', () => {
    const payload: Record<string, unknown> = {};
    applyAnalysisFields(payload, {
      analysisType: 'fixed_horizon',
      secondaryMetricAnalysisType: 'fully_sequential',
    });
    expect(payload.secondary_metric_analysis_type).toBe('fully_sequential');
    expect(() =>
      applyAnalysisFields({}, { secondaryMetricAnalysisType: 'group_sequential' })
    ).toThrow(/secondary_metric_analysis_type.*fixed_horizon, fully_sequential/);
  });

  it('rejects an unknown primary analysis type', () => {
    expect(() => applyAnalysisFields({}, { analysisType: 'asympcs' })).toThrow(
      /Invalid analysis_type "asympcs"/
    );
  });

  it('rejects fully_sequential_max_duration_interval for non-FST primary', () => {
    expect(() =>
      applyAnalysisFields(
        {},
        { analysisType: 'group_sequential', fullySequentialMaxDurationInterval: '8w' }
      )
    ).toThrow(/only supported when analysis_type is fully_sequential/);
  });
});

describe('analysisTypeResetFields', () => {
  it('nulls GST fields and MDE for fully_sequential', () => {
    expect(analysisTypeResetFields('fully_sequential')).toEqual({
      group_sequential_futility_type: null,
      group_sequential_analysis_count: null,
      group_sequential_min_analysis_interval: null,
      group_sequential_first_analysis_interval: null,
      group_sequential_max_duration_interval: null,
      minimum_detectable_effect: null,
    });
  });

  it('nulls only the FST max duration for group_sequential', () => {
    expect(analysisTypeResetFields('group_sequential')).toEqual({
      fully_sequential_max_duration_interval: null,
    });
  });
});

describe('withAnalysisReset', () => {
  it('nulls the stored fields a template payload omits for its analysis type', () => {
    expect(
      withAnalysisReset({
        analysis_type: 'fully_sequential',
        fully_sequential_max_duration_interval: '8w',
      })
    ).toEqual({
      group_sequential_futility_type: null,
      group_sequential_analysis_count: null,
      group_sequential_min_analysis_interval: null,
      group_sequential_first_analysis_interval: null,
      group_sequential_max_duration_interval: null,
      minimum_detectable_effect: null,
      analysis_type: 'fully_sequential',
      fully_sequential_max_duration_interval: '8w',
    });
  });

  it('clears a stored GST max duration when the payload sets an MDE', () => {
    expect(
      withAnalysisReset({ analysis_type: 'group_sequential', minimum_detectable_effect: '5' })
    ).toMatchObject({
      group_sequential_max_duration_interval: null,
      minimum_detectable_effect: '5',
    });
  });

  it('clears a stored MDE when the payload carries a GST max duration but no MDE', () => {
    const stored = { analysis_type: 'group_sequential', minimum_detectable_effect: '5' };
    const payload = withAnalysisReset({
      analysis_type: 'group_sequential',
      group_sequential_max_duration_interval: '6w',
    });
    const merged = { ...stored, ...payload };
    expect(merged.minimum_detectable_effect).toBeNull();
    expect(merged.group_sequential_max_duration_interval).toBe('6w');
  });

  it('leaves payloads without an analysis type unchanged', () => {
    expect(withAnalysisReset({ name: 'x' })).toEqual({ name: 'x' });
  });
});
