import { describe, it, expect, beforeAll } from 'vitest';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExperimentPayload } from './builder.js';
import type { ExperimentTemplate } from '../template/parser.js';
import type { ResolverContext } from './resolver.js';
import { loadOpenAPISpec, validateRequestStrict } from 'absmartly-api-mocks/validation';
import { bySize, expectLinearAsync } from '../../test/helpers/timing.js';

const validationEntry = fileURLToPath(import.meta.resolve('absmartly-api-mocks/validation'));
const mocksDir = resolve(dirname(validationEntry), '..', '..');
const specPath = resolve(mocksDir, 'openapi/openapi.bundle.yaml');

const baseContext: ResolverContext = {
  applications: [{ id: 1, name: 'web' }],
  unitTypes: [{ id: 1, name: 'user_id' }],
  metrics: [
    { id: 1, name: 'clicks' },
    { id: 2, name: 'revenue' },
  ],
  goals: [{ id: 1, name: 'purchase' }],
};

describe('buildExperimentPayload', () => {
  it('treats blank analysis settings as not set', async () => {
    const blank = {
      name: 'exp',
      analysis_type: 'group_sequential',
      minimum_detectable_effect: '5',
      group_sequential_max_duration_interval: ' ',
      required_alpha: '\t',
    } as ExperimentTemplate;
    const { payload } = await buildExperimentPayload(blank, baseContext);
    const { payload: unset } = await buildExperimentPayload(
      { name: 'exp', analysis_type: 'group_sequential', minimum_detectable_effect: '5' },
      baseContext
    );
    expect(payload).toEqual(unset);
    expect(payload.minimum_detectable_effect).toBe('5');
    expect(payload).not.toHaveProperty('group_sequential_max_duration_interval');
  });

  it('should build minimal payload with defaults', async () => {
    const template: ExperimentTemplate = { name: 'my_exp' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.name).toBe('my_exp');
    expect(payload.display_name).toBe('my_exp');
    expect(payload.type).toBe('test');
    expect(payload.state).toBe('ready');
    expect(payload.percentage_of_traffic).toBe(100);
    expect(payload.percentages).toBe('50/50');
    expect(payload.analysis_type).toBe('group_sequential');
    expect(payload.nr_variants).toBe(2);
    const variants = payload.variants as Array<Record<string, unknown>>;
    expect(variants[0].name).toBe('control');
    expect(variants[1].name).toBe('treatment');
  });

  it('should omit experiment analysis fields from feature payloads', async () => {
    const template: ExperimentTemplate = {
      name: 'feature_flag',
      type: 'feature',
      analysis_type: 'group_sequential',
      required_alpha: '0.05',
      required_power: '0.9',
      baseline_participants: '100',
      minimum_detectable_effect: '5.0',
      baseline_primary_metric_mean: '42.5',
      baseline_primary_metric_stdev: '10.2',
      group_sequential_futility_type: 'binding',
      group_sequential_analysis_count: '3',
      group_sequential_min_analysis_interval: '1d',
      group_sequential_first_analysis_interval: '7d',
      group_sequential_max_duration_interval: '6w',
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    for (const field of [
      'analysis_type',
      'required_alpha',
      'required_power',
      'baseline_participants_per_day',
      'minimum_detectable_effect',
      'baseline_primary_metric_mean',
      'baseline_primary_metric_stdev',
      'group_sequential_futility_type',
      'group_sequential_analysis_count',
      'group_sequential_min_analysis_interval',
      'group_sequential_first_analysis_interval',
      'group_sequential_max_duration_interval',
    ]) {
      expect(payload).not.toHaveProperty(field);
    }
  });

  it('should flatten feature metrics into deduplicated guardrails and clear the primary metric', async () => {
    const { payload } = await buildExperimentPayload(
      {
        name: 'feature_metrics',
        type: 'feature',
        primary_metric: 'clicks',
        secondary_metrics: ['revenue', 'clicks'],
        guardrail_metrics: ['revenue'],
      },
      baseContext
    );
    expect(payload.primary_metric).toEqual({ metric_id: null });
    expect(payload.secondary_metrics).toEqual([
      { metric_id: 1, type: 'guardrail', order_index: 0 },
      { metric_id: 2, type: 'guardrail', order_index: 1 },
    ]);
  });

  it('should resolve application by name', async () => {
    const template: ExperimentTemplate = { name: 'exp', application: 'web' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.applications).toEqual([{ application_id: 1, application_version: '0' }]);
  });

  it('should resolve unit_type by name', async () => {
    const template: ExperimentTemplate = { name: 'exp', unit_type: 'user_id' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.unit_type).toEqual({ unit_type_id: 1 });
  });

  it('should resolve primary and secondary metrics', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      primary_metric: 'clicks',
      secondary_metrics: ['revenue'],
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.primary_metric).toEqual({ metric_id: 1 });
    expect(payload.secondary_metrics).toEqual([
      { metric_id: 2, type: 'secondary', order_index: 0 },
    ]);
  });

  it('should merge guardrail metrics into secondary_metrics with type guardrail', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      secondary_metrics: ['clicks'],
      guardrail_metrics: ['revenue'],
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.secondary_metrics).toEqual([
      { metric_id: 1, type: 'secondary', order_index: 0 },
      { metric_id: 2, type: 'guardrail', order_index: 1 },
    ]);
  });

  it('should merge all metric types into secondary_metrics', async () => {
    const context: ResolverContext = {
      ...baseContext,
      metrics: [
        { id: 1, name: 'clicks' },
        { id: 2, name: 'revenue' },
        { id: 3, name: 'latency' },
      ],
    };
    const template: ExperimentTemplate = {
      name: 'exp',
      secondary_metrics: ['clicks'],
      guardrail_metrics: ['revenue'],
      exploratory_metrics: ['latency'],
    };
    const { payload } = await buildExperimentPayload(template, context);
    expect(payload.secondary_metrics).toEqual([
      { metric_id: 1, type: 'secondary', order_index: 0 },
      { metric_id: 2, type: 'guardrail', order_index: 1 },
      { metric_id: 3, type: 'exploratory', order_index: 2 },
    ]);
  });

  it('should apply custom_fields overrides to custom section field values', async () => {
    const context: ResolverContext = {
      ...baseContext,
      customSectionFields: [
        {
          id: 10,
          name: 'launch_date',
          type: 'string',
          default_value: '2026-01-01',
          custom_section: { type: 'test' },
        },
        {
          id: 11,
          name: 'hypothesis',
          type: 'text',
          default_value: '',
          custom_section: { type: 'test' },
        },
      ],
    };
    const template: ExperimentTemplate = {
      name: 'exp',
      custom_fields: { hypothesis: 'Users will click more' },
    };
    const { payload } = await buildExperimentPayload(template, context);
    const fields = payload.custom_section_field_values as Record<
      string,
      { type: string; value: string }
    >;
    expect(fields['10']).toEqual({ type: 'string', value: '2026-01-01' });
    expect(fields['11']).toEqual({ type: 'text', value: 'Users will click more' });
  });

  it('should build custom variants', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      variants: [
        { name: 'control', variant: 0, config: '{"a":1}' },
        { name: 'treatment', variant: 1, config: '{"a":2}' },
      ],
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    const variants = payload.variants as Array<Record<string, unknown>>;
    expect(variants).toHaveLength(2);
    expect(variants[0].name).toBe('control');
    expect(variants[0].config).toBe('{"a":1}');
  });

  it('should throw on invalid variant config JSON', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      variants: [{ name: 'v0', config: 'not-json' }],
    };
    await expect(buildExperimentPayload(template, baseContext)).rejects.toThrow(
      /Invalid JSON in variant/
    );
  });

  it('should include owner', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      owner_id: 42,
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.owners).toEqual([{ user_id: 42 }]);
  });

  describe('owner and user custom field resolution', () => {
    const users = [
      { id: 1, email: 'ann@example.com', first_name: 'Ann', last_name: 'Lee' },
      { id: 2, email: 'bob@example.com', first_name: 'Ann', last_name: 'Lee' },
      { id: 3, email: 'ANN.lee@example.com', first_name: 'Cy', last_name: 'Ho' },
    ];

    it('resolves owners by email, by "Name <email>" and by name, case-insensitively', async () => {
      const { payload, warnings } = await buildExperimentPayload(
        { name: 'exp', owners: ['BOB@example.com', 'X <ann.lee@EXAMPLE.com>', '7'] },
        { ...baseContext, users }
      );
      expect(payload.owners).toEqual([{ user_id: 2 }, { user_id: 3 }, { user_id: 7 }]);
      expect(warnings).toEqual([]);
    });

    it('warns with matches in input order when a name is ambiguous', async () => {
      const { payload, warnings } = await buildExperimentPayload(
        { name: 'exp', owners: ['ann lee', 'nobody'] },
        { ...baseContext, users }
      );
      expect(payload.owners).toBeUndefined();
      expect(warnings).toContain(
        'Owner "ann lee" matches multiple users: ann@example.com (id: 1), bob@example.com (id: 2). Use email to disambiguate.'
      );
      expect(warnings).toContain('Owner "nobody" not found, skipping');
    });

    const reviewerField = [
      { id: 9, title: 'Reviewers', type: 'user', custom_section: { type: 'test' } },
    ];
    const reviewers = async (value: string, ctxUsers = users) => {
      const { payload } = await buildExperimentPayload(
        { name: 'exp', custom_fields: { Reviewers: value } },
        { ...baseContext, users: ctxUsers, customSectionFields: reviewerField }
      );
      const values = payload.custom_section_field_values as Record<string, { value: string }>;
      return JSON.parse(values['9']!.value);
    };

    it('resolves user custom fields by email case-insensitively, first match wins', async () => {
      const dupes = [...users, { id: 4, email: 'ANN@example.com' }];
      expect(
        await reviewers(' Ann@Example.com ,user:7, nobody@x.com,BOB@example.com', dupes)
      ).toEqual({
        selected: [{ userId: 1 }, { userId: 7 }, { userId: 2 }],
      });
    });

    it('lowercases each reference once for special-casing characters', async () => {
      // Users and reference length both grow with n, so lowercasing each
      // reference once per user (the old code) is quadratic while lowercasing
      // it once is linear.
      const usersOf = bySize((n) =>
        Array.from({ length: n }, (_, i) => ({ id: i, email: `u${i}@example.com` }))
      );
      for (const ch of ['\u0130', '\u03A3']) {
        const refsOf = bySize((n) => Array.from({ length: 50 }, (_, i) => ch.repeat(n) + i));
        await expectLinearAsync(async (n) => {
          await buildExperimentPayload(
            { name: 'exp', owners: refsOf(n) },
            { ...baseContext, users: usersOf(n) }
          );
          await reviewers(refsOf(n).join(','), usersOf(n));
        }, 1_000);
        expect(await reviewers(refsOf(1_000).join(','), usersOf(1_000))).toEqual({ selected: [] });
      }
      // Matching still lowercases with full Unicode case mapping.
      expect(
        await reviewers('\u0130\u03A3@EXAMPLE.COM', [{ id: 5, email: 'i\u0307\u03C2@example.com' }])
      ).toEqual({ selected: [{ userId: 5 }] });
    });

    it('resolves many owners against many users in linear time', async () => {
      const usersOf = bySize((n) =>
        Array.from({ length: n }, (_, i) => ({
          id: i,
          email: `u${i}@example.com`,
          first_name: 'U',
          last_name: String(i),
        }))
      );
      const build = (n: number) =>
        buildExperimentPayload(
          { name: 'exp', owners: usersOf(n).map((u) => u.email) },
          { ...baseContext, users: usersOf(n) }
        );
      // The 4n run allocates enough to trigger GC, so a busy runner can push one
      // measurement past the bound; a quadratic matcher is ~15x on every attempt.
      await expectLinearAsync(build, 5_000, { attempts: 3 });
      const { payload } = await build(20_000);
      expect((payload.owners as unknown[]).length).toBe(20_000);
    });
  });

  it('numbers screenshots by position when variants have no explicit number', async () => {
    const variants = Array.from({ length: 3 }, (_, i) => ({
      name: `v${i}`,
      screenshot_id: 10 + i,
    }));
    const { payload } = await buildExperimentPayload({ name: 'exp', variants }, baseContext);
    expect(payload.variant_screenshots).toEqual([
      { variant: 0, screenshot_file_upload_id: 10 },
      { variant: 1, screenshot_file_upload_id: 11 },
      { variant: 2, screenshot_file_upload_id: 12 },
    ]);
  });

  it('should include group_sequential fields only when analysis_type is group_sequential', async () => {
    const template: ExperimentTemplate = { name: 'exp', analysis_type: 'group_sequential' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.group_sequential_futility_type).toBe('binding');
    expect(payload.group_sequential_min_analysis_interval).toBe('1d');
    expect(payload.group_sequential_first_analysis_interval).toBe('7d');
    expect(payload.group_sequential_max_duration_interval).toBe('6w');
  });

  it('should not include group_sequential fields when analysis_type is fixed_horizon', async () => {
    const template: ExperimentTemplate = { name: 'exp', analysis_type: 'fixed_horizon' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.group_sequential_futility_type).toBeUndefined();
    expect(payload.group_sequential_min_analysis_interval).toBeUndefined();
    expect(payload.group_sequential_first_analysis_interval).toBeUndefined();
    expect(payload.group_sequential_max_duration_interval).toBeUndefined();
  });

  it('should allow overriding group_sequential fields from template', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      analysis_type: 'group_sequential',
      group_sequential_futility_type: 'non_binding',
      group_sequential_min_analysis_interval: '2d',
      group_sequential_first_analysis_interval: '14d',
      group_sequential_max_duration_interval: '12w',
      group_sequential_analysis_count: '5',
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.group_sequential_futility_type).toBe('non_binding');
    expect(payload.group_sequential_min_analysis_interval).toBe('2d');
    expect(payload.group_sequential_first_analysis_interval).toBe('14d');
    expect(payload.group_sequential_max_duration_interval).toBe('12w');
    expect(payload.group_sequential_analysis_count).toBe('5');
  });

  it('omits the 6w GST max duration when the template sets an MDE', async () => {
    const template: ExperimentTemplate = { name: 'exp', minimum_detectable_effect: '5' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.minimum_detectable_effect).toBe('5');
    expect(payload).not.toHaveProperty('group_sequential_max_duration_interval');
  });

  it('builds a fully sequential payload without unknown-field warnings', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      analysis_type: 'fully_sequential',
      secondary_metric_analysis_type: 'fully_sequential',
      fully_sequential_max_duration_interval: '8w',
    };
    const { payload, warnings } = await buildExperimentPayload(template, baseContext);
    expect(warnings).toEqual([]);
    expect(payload.analysis_type).toBe('fully_sequential');
    expect(payload.secondary_metric_analysis_type).toBe('fully_sequential');
    expect(payload.fully_sequential_max_duration_interval).toBe('8w');
    expect(Object.keys(payload).some((k) => k.startsWith('group_sequential_'))).toBe(false);
    expect(payload).not.toHaveProperty('minimum_detectable_effect');
  });

  describe('switchback', () => {
    const sbContext: ResolverContext = {
      ...baseContext,
      switchbackClusters: [{ id: 7, name: 'Store' }],
    };
    const sbTemplate: ExperimentTemplate = {
      name: 'sb',
      application: 'web',
      guardrail_metrics: ['clicks'],
      randomization_type: 'switchback',
      switchback_cluster: 'Store',
      switchback_cluster_values: ['s-01', 's-02'],
      switchback_period: '6h',
      switchback_duration: '144h',
      switchback_burn_in: '30m',
      switchback_burn_out: '0m',
      switchback_carryover: '15m',
      switchback_estimand: 'event_weighted',
    };

    it('builds a switchback body without unknown-field warnings', async () => {
      const { payload, warnings } = await buildExperimentPayload(sbTemplate, sbContext);
      expect(warnings).toEqual([]);
      expect(payload).toMatchObject({
        randomization_type: 'switchback',
        switchback_cluster: { switchback_cluster_id: 7 },
        switchback_cluster_values: ['s-01', 's-02'],
        switchback_period_interval: '6h',
        switchback_duration_interval: '144h',
        switchback_burn_in: '30m',
        switchback_burn_out: '0m',
        switchback_carryover: '15m',
        switchback_estimand: 'event_weighted',
        switchback_design_type: 'balanced_block',
        analysis_type: 'fixed_horizon',
        percentage_of_traffic: 100,
      });
      for (const key of ['unit_type', 'audience', 'audience_strict', 'percentages']) {
        expect(payload).not.toHaveProperty(key);
      }
      expect(Object.keys(payload).some((k) => k.startsWith('group_sequential_'))).toBe(false);
    });

    it('accepts comma-separated cluster values from a body section', async () => {
      const { payload } = await buildExperimentPayload(
        { ...sbTemplate, switchback_cluster_values: 's-01, s-02' as unknown as string[] },
        sbContext
      );
      expect(payload.switchback_cluster_values).toEqual(['s-01', 's-02']);
    });

    it('ignores an explicit unit type and audience with warnings', async () => {
      const { payload, warnings } = await buildExperimentPayload(
        { ...sbTemplate, unit_type: 'no_such_unit', audience: '{"filter":[{"and":[]}]}' },
        sbContext
      );
      expect(payload).not.toHaveProperty('unit_type');
      expect(payload).not.toHaveProperty('audience');
      expect(warnings).toEqual([
        'unit_type is ignored for switchback experiments; the unit type comes from the switchback cluster',
        'audience is ignored for switchback experiments',
      ]);
    });

    it('rejects switchback keys on a unit-randomized experiment', async () => {
      await expect(
        buildExperimentPayload({ name: 'exp', switchback_period: '6h' }, sbContext)
      ).rejects.toThrow(/randomization_type: switchback/);
    });
  });

  describe('holdout', () => {
    it('builds a holdout from template keys with values as body-section strings', async () => {
      const { payload, warnings } = await buildExperimentPayload(
        {
          name: 'ho',
          type: 'holdout',
          unit_type: 'user_id',
          percentages: '50/50',
          variants: [],
          holdout_type: 'all_full_on',
          holdout_percentage: '3' as unknown as number,
          holdout_duration_months: '12' as unknown as number,
          holdout_restart_automatically: 'true' as unknown as boolean,
          holdout_inclusion: 'opt_in',
        },
        baseContext
      );
      expect(warnings).toEqual([]);
      expect(payload).toMatchObject({
        type: 'holdout',
        percentages: '3/3/94',
        nr_variants: 3,
        holdout_type: 'all_full_on',
        holdout_duration_months: 12,
        holdout_restart_automatically: true,
        holdout_inclusion: 'opt_in',
        unit_type: { unit_type_id: 1 },
      });
      expect(payload).not.toHaveProperty('analysis_type');
    });

    it('reads holdout_duration_months none as run until stopped', async () => {
      const { payload } = await buildExperimentPayload(
        {
          name: 'ho',
          type: 'holdout',
          holdout_type: 'full',
          holdout_percentage: 5,
          holdout_duration_months: 'none' as unknown as number,
        },
        baseContext
      );
      expect(payload.holdout_duration_months).toBeNull();
    });

    it('rejects holdout keys on a non-holdout experiment', async () => {
      await expect(
        buildExperimentPayload({ name: 'exp', holdout_type: 'full' }, baseContext)
      ).rejects.toThrow(/only apply to type: holdout/);
    });

    it('writes resolved holdout participation on a test', async () => {
      const { payload } = await buildExperimentPayload(
        { name: 'exp', holdout_participation: ['Global:out'] },
        { ...baseContext, holdoutIds: new Map([['Global', 30]]) }
      );
      expect(payload.holdout_participation).toEqual([{ holdout_experiment_id: 30, mode: 'out' }]);
    });
  });

  it('warns that the timeline and import-only keys are ignored by create', async () => {
    const template = {
      name: 'exp',
      timeline: [{ action: 'create', time: '2024-03-01T09:00:00Z' }],
      iteration: 2,
      source: 'legacy',
    } as ExperimentTemplate;
    const { payload, warnings } = await buildExperimentPayload(template, baseContext);
    expect(warnings).toEqual([
      'Template fields timeline, iteration, source are only used by experiments import and are ignored',
    ]);
    for (const key of ['timeline', 'iteration', 'source']) expect(payload).not.toHaveProperty(key);
  });

  it('does not warn about import-only keys when building for an import', async () => {
    const template = {
      name: 'exp',
      timeline: [{ action: 'create', time: '2024-03-01T09:00:00Z' }],
      seed: '1',
    } as ExperimentTemplate;
    const { warnings } = await buildExperimentPayload(template, baseContext, 'test', {
      forImport: true,
    });
    expect(warnings).toEqual([]);
  });

  it('should include minimum_detectable_effect when set', async () => {
    const template: ExperimentTemplate = { name: 'exp', minimum_detectable_effect: '5.0' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.minimum_detectable_effect).toBe('5.0');
  });

  it('should include baseline metric stats when set', async () => {
    const template: ExperimentTemplate = {
      name: 'exp',
      baseline_primary_metric_mean: '42.5',
      baseline_primary_metric_stdev: '10.2',
    };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.baseline_primary_metric_mean).toBe('42.5');
    expect(payload.baseline_primary_metric_stdev).toBe('10.2');
  });

  it('should not include optional stats fields when not set', async () => {
    const template: ExperimentTemplate = { name: 'exp' };
    const { payload } = await buildExperimentPayload(template, baseContext);
    expect(payload.minimum_detectable_effect).toBeUndefined();
    expect(payload.baseline_primary_metric_mean).toBeUndefined();
    expect(payload.baseline_primary_metric_stdev).toBeUndefined();
  });

  describe('variant screenshots', () => {
    it('should include inline file_upload for base64 screenshot', async () => {
      const base64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==';
      const template: ExperimentTemplate = {
        name: 'screenshot-exp',
        variants: [
          {
            name: 'control',
            variant: 0,
            config: '{}',
            screenshot: `data:image/png;base64,${base64}`,
          },
          { name: 'treatment', variant: 1, config: '{}' },
        ],
      };

      const { payload } = await buildExperimentPayload(template, baseContext);
      const screenshots = payload.variant_screenshots as Array<Record<string, unknown>>;

      expect(screenshots).toHaveLength(1);
      expect(screenshots[0].variant).toBe(0);
      const fileUpload = screenshots[0].file_upload as Record<string, unknown>;
      expect(fileUpload.data).toBe(base64);
      expect(fileUpload.content_type).toBe('image/png');
      expect(fileUpload.file_name).toBe('control.png');
    });

    it('should skip variants without screenshots', async () => {
      const template: ExperimentTemplate = {
        name: 'no-screenshot-exp',
        variants: [
          { name: 'control', variant: 0, config: '{}' },
          { name: 'treatment', variant: 1, config: '{}' },
        ],
      };

      const { payload } = await buildExperimentPayload(template, baseContext);
      expect(payload.variant_screenshots).toEqual([]);
    });
  });

  it('should build custom section field values', async () => {
    const context: ResolverContext = {
      ...baseContext,
      customSectionFields: [
        {
          id: 10,
          name: 'launch_date',
          type: 'string',
          default_value: '2026-01-01',
          custom_section: { type: 'test' },
        },
        { id: 11, name: 'owner', type: 'user', custom_section: { type: 'test' } },
        {
          id: 12,
          name: 'archived_field',
          type: 'string',
          archived: true,
          custom_section: { type: 'test' },
        },
      ],
    };
    const template: ExperimentTemplate = { name: 'exp', owner_id: 5 };
    const { payload } = await buildExperimentPayload(template, context);
    const fields = payload.custom_section_field_values as Record<
      string,
      { type: string; value: string }
    >;
    expect(fields['10']).toEqual({ type: 'string', value: '2026-01-01' });
    expect(fields['11']).toEqual({ type: 'user', value: '{"selected":[{"userId":5}]}' });
    expect(fields['12']).toBeUndefined();
  });

  describe('warnings', () => {
    it('should warn on unknown template fields', async () => {
      const template = {
        name: 'exp',
        hypothesis: 'Users will click more',
        description: 'A test',
        made_up_field: 'whatever',
      } as ExperimentTemplate;
      const { warnings } = await buildExperimentPayload(template, baseContext);
      expect(warnings).toContainEqual('Unknown template field "hypothesis" will be ignored');
      expect(warnings).toContainEqual('Unknown template field "description" will be ignored');
      expect(warnings).toContainEqual('Unknown template field "made_up_field" will be ignored');
    });

    it('should warn on unmatched custom fields', async () => {
      const context: ResolverContext = {
        ...baseContext,
        customSectionFields: [
          {
            id: 10,
            name: 'launch_date',
            type: 'string',
            default_value: '2026-01-01',
            custom_section: { type: 'test' },
          },
        ],
      };
      const template: ExperimentTemplate = {
        name: 'exp',
        custom_fields: { nonexistent_field: 'value', launch_date: '2026-06-01' },
      };
      const { warnings } = await buildExperimentPayload(template, context);
      expect(warnings).toContainEqual(
        'Custom field "nonexistent_field" in template has no matching custom section field'
      );
      expect(warnings).not.toContainEqual(expect.stringContaining('launch_date'));
    });

    it('should warn on unmatched custom fields when no context fields exist', async () => {
      const template: ExperimentTemplate = {
        name: 'exp',
        custom_fields: { hypothesis: 'test' },
      };
      const { warnings } = await buildExperimentPayload(template, baseContext);
      expect(warnings).toContainEqual(
        'Custom field "hypothesis" in template has no matching custom section field'
      );
    });

    it('should return no warnings for valid templates', async () => {
      const template: ExperimentTemplate = { name: 'exp', application: 'web' };
      const { warnings } = await buildExperimentPayload(template, baseContext);
      expect(warnings).toHaveLength(0);
    });
  });

  describe('OpenAPI schema compliance', () => {
    beforeAll(async () => {
      await loadOpenAPISpec(specPath);
    });

    async function expectValidPayload(payload: Record<string, unknown>) {
      const result = await validateRequestStrict('/experiments', 'post', payload);
      if (!result.valid) {
        const errors = result.errors
          .map((e) => `${e.path || '/'}: [${e.keyword}] ${e.message}`)
          .join('\n');
        expect.fail(`Payload failed OpenAPI schema validation:\n${errors}`);
      }
    }

    it('minimal payload should only contain spec-defined properties', async () => {
      const template: ExperimentTemplate = { name: 'my_exp' };
      const { payload } = await buildExperimentPayload(template, baseContext);
      await expectValidPayload(payload);
    });

    it('full payload with all fields should only contain spec-defined properties', async () => {
      const template: ExperimentTemplate = {
        name: 'full_exp',
        display_name: 'Full Experiment',
        type: 'test',
        state: 'ready',
        percentage_of_traffic: 80,
        percentages: '40/60',
        analysis_type: 'group_sequential',
        application: 'web',
        unit_type: 'user_id',
        primary_metric: 'clicks',
        secondary_metrics: ['revenue'],
        guardrail_metrics: ['clicks'],
        exploratory_metrics: ['revenue'],
        owner_id: 42,
        variants: [
          { name: 'control', variant: 0, config: '{"a":1}' },
          { name: 'treatment', variant: 1, config: '{"a":2}' },
        ],
      };
      const { payload } = await buildExperimentPayload(template, baseContext);
      await expectValidPayload(payload);
    });

    it('payload with custom section fields should only contain spec-defined properties', async () => {
      const context: ResolverContext = {
        ...baseContext,
        customSectionFields: [
          {
            id: 10,
            name: 'launch_date',
            type: 'string',
            default_value: '2026-01-01',
            custom_section: { type: 'test' },
          },
        ],
      };
      const template: ExperimentTemplate = { name: 'exp', owner_id: 5 };
      const { payload } = await buildExperimentPayload(template, context);
      await expectValidPayload(payload);
    });
  });
});
