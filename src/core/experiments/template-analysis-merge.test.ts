import { describe, it, expect } from 'vitest';
import { buildUpdateChanges } from './update.js';
import { buildRestartChanges } from './restart.js';
import { buildClonePayload } from './clone.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';

// The update and restart paths merge a template payload over the stored
// experiment. These run the real parser and builder (update.test.ts mocks them).
const stored = {
  id: 1,
  name: 'exp',
  analysis_type: 'group_sequential',
  minimum_detectable_effect: '5',
  group_sequential_futility_type: 'binding',
};

const client = {
  listApplications: async () => [],
  listUnitTypes: async () => [],
  listCustomSectionFields: async () => [],
  listMetrics: async () => [],
  listUsers: async () => [],
  getExperiment: async () => stored,
};

const template = `---
name: exp
analysis_type: group_sequential
---
`;

function merged(changes: Record<string, unknown>) {
  return { ...stored, ...changes };
}

describe('template changes over a stored group_sequential experiment with an MDE', () => {
  it('update never sends the stored MDE next to the default max duration', async () => {
    const { changes } = await buildUpdateChanges(client as never, {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      templateContent: template,
    });
    const body = merged(changes);
    expect(body.group_sequential_max_duration_interval).toBe('6w');
    expect(body.minimum_detectable_effect).toBeNull();
  });

  it('restart never sends the stored MDE next to the default max duration', async () => {
    const { changes } = await buildRestartChanges(
      client as never,
      {
        experimentId: 1 as ExperimentId,
        defaultType: 'test',
        templateContent: template,
      } as never
    );
    const body = merged(changes as Record<string, unknown>);
    expect(body.group_sequential_max_duration_interval).toBe('6w');
    expect(body.minimum_detectable_effect).toBeNull();
  });

  it('keeps an MDE the template sets and drops the stored max duration', async () => {
    const { changes } = await buildUpdateChanges(client as never, {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      templateContent: template.replace(
        'analysis_type: group_sequential\n',
        'analysis_type: group_sequential\nminimum_detectable_effect: "3"\n'
      ),
    });
    const body = merged({ group_sequential_max_duration_interval: '8w', ...changes });
    expect(body.minimum_detectable_effect).toBe('3');
    expect(body.group_sequential_max_duration_interval).toBeNull();
  });
});

describe('update with --analysis-type and a file', () => {
  const update = async (analysisType: string, fields: string) =>
    (
      await buildUpdateChanges(client as never, {
        experimentId: 1 as ExperimentId,
        defaultType: 'test',
        analysisType,
        templateContent: `---\nname: exp\n${fields}---\n`,
      })
    ).changes;

  it('resets only for the type the file selects', async () => {
    const changes = await update('fully_sequential', 'analysis_type: fixed_horizon\n');
    expect(changes.analysis_type).toBe('fixed_horizon');
    expect(changes).not.toHaveProperty('minimum_detectable_effect');
    expect(changes.fully_sequential_max_duration_interval).toBeNull();
  });

  it('uses the flag when the file sets no analysis type', async () => {
    const changes = await update('fully_sequential', '');
    expect(changes.analysis_type).toBe('fully_sequential');
    expect(changes.minimum_detectable_effect).toBeNull();
    expect(changes.group_sequential_max_duration_interval).toBeNull();
  });

  it('keeps stored planning settings when the file sets none', async () => {
    const changes = await update('group_sequential', 'display_name: New\n');
    expect(changes).toMatchObject({ analysis_type: 'group_sequential', display_name: 'New' });
    for (const field of [
      'minimum_detectable_effect',
      'group_sequential_max_duration_interval',
      'group_sequential_futility_type',
    ])
      expect(changes).not.toHaveProperty(field);
  });

  it('applies a planning setting the file does set', async () => {
    const mde = await update('group_sequential', 'minimum_detectable_effect: "3"\n');
    expect(mde.minimum_detectable_effect).toBe('3');
    expect(mde.group_sequential_max_duration_interval).toBeNull();
    const duration = await update(
      'group_sequential',
      'group_sequential_max_duration_interval: 8w\n'
    );
    expect(duration.group_sequential_max_duration_interval).toBe('8w');
    expect(duration.minimum_detectable_effect).toBeNull();
  });

  it('fills group_sequential defaults only when switching to it', async () => {
    const switching = {
      ...client,
      getExperiment: async () => ({ id: 1, analysis_type: 'fixed_horizon' }),
    };
    const { changes } = await buildUpdateChanges(switching as never, {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      analysisType: 'group_sequential',
      templateContent: '---\nname: exp\ngroup_sequential_futility_type: non_binding\n---\n',
    });
    expect(changes).toMatchObject({
      group_sequential_futility_type: 'non_binding',
      group_sequential_min_analysis_interval: '1d',
      group_sequential_max_duration_interval: '6w',
      minimum_detectable_effect: null,
    });
  });
});

describe.each([
  ['update', buildUpdateChanges],
  ['restart', buildRestartChanges],
] as const)('%s with a file that sets no analysis type', (_, build) => {
  const changesFor = async (fields: string, analysisType = 'group_sequential') =>
    (
      await build(
        {
          ...client,
          getExperiment: async () => ({
            ...stored,
            required_alpha: analysisType ? '0.05' : null,
            required_power: analysisType ? '0.9' : null,
            baseline_participants_per_day: analysisType ? '1200' : null,
            analysis_type: analysisType,
          }),
        } as never,
        {
          experimentId: 1 as ExperimentId,
          defaultType: 'test',
          templateContent: `---\nname: exp\n${fields}---\n`,
        }
      )
    ).changes as Record<string, unknown>;

  it('leaves the stored analysis settings alone', async () => {
    const changes = await changesFor('display_name: New\n');
    expect(changes.display_name).toBe('New');
    const analysisKeys = Object.keys(changes).filter((key) =>
      /^(analysis_type|minimum_detectable_effect|(group|fully)_sequential_.*)$/.test(key)
    );
    expect(analysisKeys).toEqual([]);
  });

  it.each(['', 'analysis_type: fully_sequential\n'])(
    'keeps stored alpha, power and participants unless the file sets them (%j)',
    async (fields) => {
      const keep = await changesFor(fields);
      for (const field of ['required_alpha', 'required_power', 'baseline_participants_per_day'])
        expect(keep).not.toHaveProperty(field);
      const set = await changesFor(`${fields}required_alpha: "0.01"\nbaseline_participants: 50\n`);
      expect(set).toMatchObject({ required_alpha: '0.01', baseline_participants_per_day: 50 });
      expect(set).not.toHaveProperty('required_power');
    }
  );

  it.each([
    'group_sequential_max_duration_interval',
    'group_sequential_futility_type',
    'minimum_detectable_effect',
    'analysis_type',
    'required_alpha',
    'required_power',
    'baseline_participants',
    'secondary_metric_analysis_type',
    'baseline_primary_metric_mean',
  ])('treats a blank %s as not set', async (field) => {
    const unset = await changesFor('');
    for (const blank of ['""', '" "', '"\\t"', ''])
      expect(await changesFor(`${field}: ${blank}\n`)).toEqual(unset);
  });

  it('sends the defaults that nothing is stored for', async () => {
    const changes = await changesFor('', '');
    expect(changes).toMatchObject({
      analysis_type: 'group_sequential',
      required_alpha: '0.1',
      required_power: '0.8',
      baseline_participants_per_day: '33',
    });
  });

  it('rejects group sequential settings the stored analysis type would ignore', async () => {
    await expect(
      changesFor('group_sequential_max_duration_interval: 9w\n', 'fixed_horizon')
    ).rejects.toThrow(
      'group_sequential_max_duration_interval is only supported when analysis_type is group_sequential, not fixed_horizon'
    );
  });

  it('applies planning settings to the stored analysis type', async () => {
    const duration = await changesFor('group_sequential_max_duration_interval: 8w\n');
    expect(duration).toMatchObject({
      analysis_type: 'group_sequential',
      group_sequential_max_duration_interval: '8w',
      minimum_detectable_effect: null,
    });
    expect(duration).not.toHaveProperty('group_sequential_futility_type');
    const mde = await changesFor('minimum_detectable_effect: "3"\n', 'fixed_horizon');
    expect(mde).toMatchObject({
      analysis_type: 'fixed_horizon',
      minimum_detectable_effect: '3',
    });
  });
});

describe('clone overrides', () => {
  const clone = async (source: Record<string, unknown>, override: string) => {
    const { payload } = await buildClonePayload(
      { ...client, getExperiment: async () => ({ id: 1, name: 'src', ...source }) } as never,
      {
        experimentId: 1 as ExperimentId,
        defaultType: 'test',
        apiEndpoint: 'https://api.example.com',
        overrideContent: `---\n${override}\n---\n`,
      }
    );
    return payload as Record<string, unknown>;
  };
  const holdout = { type: 'holdout', holdout_type: 'full', percentages: '5/95' };

  it('keeps the source split, type, variants and custom fields the file does not set', async () => {
    const payload = await clone(
      {
        ...holdout,
        variants: [
          { variant: 0, name: 'out', config: '{}' },
          { variant: 1, name: 'rest', config: '{}' },
        ],
      },
      'display_name: Copy'
    );
    expect(payload).toMatchObject({
      type: 'holdout',
      display_name: 'Copy',
      percentages: '5/95',
      variants: [{ name: 'out' }, { name: 'rest' }],
    });
  });

  it('treats blank values as not set', async () => {
    const source = {
      percentages: '30/70',
      analysis_type: 'group_sequential',
      minimum_detectable_effect: '5',
    };
    const payload = await clone(
      source,
      'percentages: " "\nanalysis_type: " "\ngroup_sequential_max_duration_interval: " "'
    );
    expect(payload).toEqual(await clone(source, 'state: created'));
    expect(payload.minimum_detectable_effect).toBe('5');
  });

  it('uses a split the file sets, even the default one', async () => {
    expect((await clone(holdout, 'percentages: 10/90')).percentages).toBe('10/90');
    expect((await clone({ percentages: '30/70' }, 'percentages: 50/50')).percentages).toBe('50/50');
  });

  it('does not keep a split that no longer fits the variants in the file', async () => {
    const payload = await clone(
      { percentages: '33/33/34' },
      'variants: [{ name: a }, { name: b }]'
    );
    expect(payload.percentages).toBe('50/50');
  });

  it('drops source settings the new analysis type does not support', async () => {
    const fully = {
      analysis_type: 'fully_sequential',
      fully_sequential_max_duration_interval: '8w',
    };
    const payload = await clone(fully, 'analysis_type: fixed_horizon');
    expect(payload.analysis_type).toBe('fixed_horizon');
    expect(payload).not.toHaveProperty('fully_sequential_max_duration_interval');
    await expect(
      clone(fully, 'analysis_type: fixed_horizon\nfully_sequential_max_duration_interval: 4w')
    ).rejects.toThrow(/only supported when analysis_type is fully_sequential/);
  });

  it('keeps settings the file sets for the new analysis type', async () => {
    const payload = await clone(
      { analysis_type: 'group_sequential', group_sequential_max_duration_interval: '6w' },
      'analysis_type: fully_sequential\nfully_sequential_max_duration_interval: 4w'
    );
    expect(payload.fully_sequential_max_duration_interval).toBe('4w');
    expect(payload).not.toHaveProperty('group_sequential_max_duration_interval');
  });

  it('replaces a source max duration with an MDE from the file', async () => {
    const payload = await clone(
      { analysis_type: 'group_sequential', group_sequential_max_duration_interval: '6w' },
      'minimum_detectable_effect: "3"'
    );
    expect(payload.minimum_detectable_effect).toBe('3');
    expect(payload).not.toHaveProperty('group_sequential_max_duration_interval');
  });
});

describe('restart with --as-type', () => {
  const field = (id: number, type: string) => ({
    id,
    title: 'Hypothesis',
    type: 'text',
    custom_section: { type, title: 'Description' },
  });
  const restartClient = {
    ...client,
    listCustomSectionFields: async () => [field(1, 'test'), field(2, 'feature')],
    searchHoldouts: async () => [],
  };
  const restart = async (params: Record<string, unknown>) =>
    (
      await buildRestartChanges(
        restartClient as never,
        { experimentId: 1 as ExperimentId, defaultType: 'feature', ...params } as never
      )
    ).changes as Record<string, unknown>;

  it('builds a type-less file as a test for --as-type experiment', async () => {
    const changes = await restart({
      asType: 'experiment',
      templateContent:
        '---\nname: exp\nholdout_participation: ["30:out"]\n---\n## Description\n### Hypothesis\nMine\n',
    });
    expect(changes).toMatchObject({
      type: 'test',
      holdout_participation: [{ holdout_experiment_id: 30, mode: 'out' }],
      custom_section_field_values: { 1: { type: 'text', value: 'Mine' } },
    });
  });

  it('uses the target type over a type in the file', async () => {
    const changes = await restart({
      defaultType: 'test',
      asType: 'feature',
      templateContent:
        '---\nname: exp\ntype: test\nprimary_metric: 5\n---\n## Description\n### Hypothesis\nMine\n',
    });
    expect(changes).toMatchObject({
      type: 'feature',
      primary_metric: { metric_id: null },
      custom_section_field_values: { 2: { type: 'text', value: 'Mine' } },
    });
    expect(changes.custom_section_field_values).not.toHaveProperty('1');
  });

  it.each([
    ['experiment', 1],
    ['feature', 2],
    [undefined, 2],
  ])('resolves --field values for the target type (%s)', async (asType, id) => {
    const changes = await restart({ asType, customFieldValues: { Hypothesis: 'Mine' } });
    expect(changes.custom_section_field_values).toEqual({ [id]: { type: 'text', value: 'Mine' } });
  });
});
