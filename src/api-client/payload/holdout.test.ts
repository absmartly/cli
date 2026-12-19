import { describe, it, expect } from 'vitest';
import {
  applyHoldoutFields,
  applyHoldoutParticipation,
  resolveHoldoutIds,
  hasHoldoutInput,
  parseHoldoutParticipation,
  type HoldoutInput,
} from './holdout.js';

function basePayload(): Record<string, unknown> {
  return {
    name: 'ho',
    type: 'holdout',
    state: 'ready',
    percentages: '50/50',
    percentage_of_traffic: 100,
    nr_variants: 2,
    variants: [
      { name: 'control', variant: 0, config: '{}' },
      { name: 'treatment', variant: 1, config: '{}' },
    ],
    variant_screenshots: [],
    analysis_type: 'group_sequential',
    required_alpha: '0.1',
    required_power: '0.8',
    baseline_participants_per_day: '33',
    minimum_detectable_effect: '5',
    group_sequential_futility_type: 'binding',
    group_sequential_max_duration_interval: '6w',
  };
}

const full: HoldoutInput = { holdoutType: 'full', holdoutPercentage: 5 };

describe('applyHoldoutFields', () => {
  it('builds a full holdout from holdout_percentage 5', () => {
    const payload = basePayload();
    applyHoldoutFields(payload, full, false);
    expect(payload).toEqual({
      name: 'ho',
      type: 'holdout',
      state: 'ready',
      percentages: '5/95',
      percentage_of_traffic: 100,
      nr_variants: 2,
      variants: [
        { name: 'held_out', variant: 0, config: '{}' },
        { name: 'normal', variant: 1, config: '{}' },
      ],
      variant_screenshots: [],
      holdout_type: 'full',
      holdout_duration_months: null,
      holdout_restart_automatically: false,
      holdout_inclusion: 'opt_out',
    });
  });

  it('builds all_full_on with 3 arms', () => {
    const payload = basePayload();
    applyHoldoutFields(
      payload,
      {
        holdoutType: 'all_full_on',
        holdoutPercentage: 5,
        durationMonths: 6,
        restartAutomatically: true,
        inclusion: 'opt_in',
      },
      false
    );
    expect(payload).toMatchObject({
      percentages: '5/5/90',
      nr_variants: 3,
      holdout_type: 'all_full_on',
      holdout_duration_months: 6,
      holdout_restart_automatically: true,
      holdout_inclusion: 'opt_in',
    });
    expect((payload.variants as Array<{ name: string }>).map((v) => v.name)).toEqual([
      'held_out',
      'full_on_only',
      'normal',
    ]);
  });

  it('keeps explicit variants when the count matches the holdout type', () => {
    const payload = basePayload();
    applyHoldoutFields(payload, full, true);
    expect((payload.variants as Array<{ name: string }>).map((v) => v.name)).toEqual([
      'control',
      'treatment',
    ]);
  });

  it('rejects explicit variants with the wrong count', () => {
    const payload = basePayload();
    expect(() =>
      applyHoldoutFields(payload, { holdoutType: 'all_full_on', holdoutPercentage: 5 }, true)
    ).toThrow(/all_full_on holdout has exactly 3 variants/);
  });

  it('accepts explicit percentages instead of holdout_percentage', () => {
    const payload = basePayload();
    applyHoldoutFields(payload, { holdoutType: 'all_full_on', percentages: '4/6/90' }, false);
    expect(payload.percentages).toBe('4/6/90');
  });

  it('rejects all_full_on held-out arms over 10% together', () => {
    expect(() =>
      applyHoldoutFields(
        basePayload(),
        { holdoutType: 'all_full_on', percentages: '6/5/89' },
        false
      )
    ).toThrow(/at most 10% of traffic in total/);
  });

  it('rejects a held-out arm outside 1-10', () => {
    expect(() =>
      applyHoldoutFields(basePayload(), { holdoutType: 'full', holdoutPercentage: 11 }, false)
    ).toThrow(/Held-out percentage must be an integer between 1 and 10/);
  });

  it('rejects the default 50/50 split with a holdout_percentage hint', () => {
    expect(() =>
      applyHoldoutFields(basePayload(), { holdoutType: 'full', percentages: '50/50' }, false)
    ).toThrow(/holdout_percentage/);
  });

  it('rejects percentages that do not sum to 100', () => {
    expect(() =>
      applyHoldoutFields(basePayload(), { holdoutType: 'full', percentages: '5/90' }, false)
    ).toThrow(/must add up to 100/);
  });

  it('rejects restart without duration', () => {
    expect(() =>
      applyHoldoutFields(basePayload(), { ...full, restartAutomatically: true }, false)
    ).toThrow(/runs until stopped cannot restart automatically/);
  });

  it('rejects an invalid duration, inclusion and type', () => {
    expect(() => applyHoldoutFields(basePayload(), { ...full, durationMonths: 4 }, false)).toThrow(
      /holdout_duration_months must be 3, 6 or 12/
    );
    expect(() =>
      applyHoldoutFields(basePayload(), { ...full, inclusion: 'always' }, false)
    ).toThrow(/holdout_inclusion must be opt_out or opt_in/);
    expect(() =>
      applyHoldoutFields(basePayload(), { holdoutType: 'half', holdoutPercentage: 5 }, false)
    ).toThrow(/holdout_type must be one of: full, all_full_on/);
    expect(() => applyHoldoutFields(basePayload(), {}, false)).toThrow(
      /holdout_type must be one of/
    );
  });

  it('rejects development state', () => {
    expect(() =>
      applyHoldoutFields({ ...basePayload(), state: 'development' }, full, false)
    ).toThrow(/cannot be created in the development state/);
  });

  it('rejects screenshots on a holdout', () => {
    expect(() =>
      applyHoldoutFields(
        { ...basePayload(), variant_screenshots: [{ variant: 0, screenshot_file_upload_id: 1 }] },
        full,
        false
      )
    ).toThrow(/cannot have variant screenshots/);
  });
});

describe('hasHoldoutInput', () => {
  it('is false for an empty input and true when any field is set', () => {
    expect(hasHoldoutInput({})).toBe(false);
    expect(hasHoldoutInput({ inclusion: 'opt_in' })).toBe(true);
    expect(hasHoldoutInput({ restartAutomatically: false })).toBe(true);
  });
});

describe('parseHoldoutParticipation', () => {
  it('parses name-or-id:mode entries', () => {
    expect(parseHoldoutParticipation(['12:out', 'Global holdout:in'])).toEqual([
      { holdout: '12', mode: 'out' },
      { holdout: 'Global holdout', mode: 'in' },
    ]);
  });

  it('rejects an invalid mode or a missing holdout', () => {
    expect(() => parseHoldoutParticipation(['foo:maybe'])).toThrow(
      /holdout_participation entry "foo:maybe" must be <holdout name or id>:in or :out/
    );
    expect(() => parseHoldoutParticipation([':in'])).toThrow(/must be <holdout name or id>/);
  });
});

describe('applyHoldoutParticipation', () => {
  const ids = new Map([
    ['12', 12],
    ['Global holdout', 30],
  ]);
  const entries = parseHoldoutParticipation(['12:out', 'Global holdout:in']);

  it('writes resolved holdout ids on a test', () => {
    const payload: Record<string, unknown> = { type: 'test' };
    applyHoldoutParticipation(payload, entries, ids);
    expect(payload.holdout_participation).toEqual([
      { holdout_experiment_id: 12, mode: 'out' },
      { holdout_experiment_id: 30, mode: 'in' },
    ]);
  });

  it('rejects features, holdouts and switchbacks', () => {
    for (const payload of [
      { type: 'feature' },
      { type: 'holdout' },
      { type: 'test', randomization_type: 'switchback' },
    ]) {
      expect(() => applyHoldoutParticipation(payload, entries, ids)).toThrow(
        /holdout_participation is only supported on unit-randomized experiments/
      );
    }
  });

  it('rejects the same holdout listed twice', () => {
    const twice = parseHoldoutParticipation(['12:out', '12:in']);
    expect(() => applyHoldoutParticipation({ type: 'test' }, twice, ids)).toThrow(
      /listed more than once/
    );
  });
});

describe('resolveHoldoutIds', () => {
  it('passes numeric refs through and picks the latest iteration of a named holdout', async () => {
    const search = async (name: string) =>
      name === 'Global'
        ? [
            { id: 30, name: 'Global' },
            { id: 41, name: 'Global' },
            { id: 50, name: 'Global holdout 2' },
          ]
        : [];
    const ids = await resolveHoldoutIds(parseHoldoutParticipation(['12:in', 'Global:out']), search);
    expect([...ids]).toEqual([
      ['12', 12],
      ['Global', 41],
    ]);
  });

  it('rejects a name with no exact holdout match', async () => {
    await expect(
      resolveHoldoutIds(parseHoldoutParticipation(['Checkout:out']), async () => [
        { id: 3, name: 'Checkout v2' },
      ])
    ).rejects.toThrow(/Holdout "Checkout" not found/);
  });
});
