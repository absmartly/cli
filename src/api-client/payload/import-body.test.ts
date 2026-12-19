import { describe, it, expect } from 'vitest';
import { toImportBody, IMPORT_REMOVED_FIELDS } from './import-body.js';
import type { ImportTimestamps } from './import-timestamps.js';

const timestamps: ImportTimestamps = { create: { user_id: 1, at: '2024-03-01T09:00:00.000Z' } };
const file = {
  data: 'aGVsbG8=',
  file_name: 'a.png',
  file_size: 5,
  content_type: 'image/png',
  width: 1,
  height: 1,
  crop_left: 0,
  crop_top: 0,
  crop_width: 1,
  crop_height: 1,
};

function createBody(): Record<string, unknown> {
  return {
    name: 'exp',
    display_name: 'Exp',
    type: 'test',
    state: 'ready',
    note: 'n',
    template_permission: {},
    template_description: 'd',
    template_iteration: 1,
    parent_experiment_id: 3,
    parent_experiment_iteration: 1,
    holdout_participation: [{ holdout_experiment_id: 9, mode: 'out' }],
    seed: '5',
    traffic_seed: '6',
    nr_variants: 2,
    percentages: '50/50',
    percentage_of_traffic: 100,
    variants: [
      { name: 'control', variant: 0, config: '{}' },
      { name: 'treatment', variant: 1, config: '{}' },
    ],
    variant_screenshots: [
      { variant: 0, screenshot_file_upload_id: 11, label: 'A' },
      { variant: 1, file_upload: file, label: 'B' },
    ],
    custom_section_field_values: { 4: { type: 'text', value: 'x' } },
  };
}

describe('toImportBody', () => {
  it('strips every create-only field', () => {
    const { body } = toImportBody(createBody(), { iteration: 1, timestamps });
    for (const key of IMPORT_REMOVED_FIELDS) {
      if (key !== 'iteration') expect(body).not.toHaveProperty(key);
    }
    expect(Object.keys(body).filter((k) => k.startsWith('holdout_'))).toEqual([]);
    expect(body).not.toHaveProperty('state');
  });

  it('keeps the fields the import shares with create and adds the import fields', () => {
    const { body } = toImportBody(createBody(), {
      iteration: 2,
      timestamps,
      source: 'legacy-tool',
      seed: '-9223372036854775808',
      trafficSeed: '42',
      datasourceId: 3,
      state: 'stopped',
    });
    expect(body).toMatchObject({
      name: 'exp',
      type: 'test',
      nr_variants: 2,
      percentages: '50/50',
      custom_section_field_values: { 4: { type: 'text', value: 'x' } },
      iteration: 2,
      source: 'legacy-tool',
      seed: '-9223372036854775808',
      traffic_seed: '42',
      datasource_id: 3,
      state: 'stopped',
      timestamps,
    });
    expect(Object.keys(body).at(-1)).toBe('timestamps');
  });

  it('moves inline screenshots to pendingScreenshots', () => {
    const { body, pendingScreenshots } = toImportBody(createBody(), { iteration: 1, timestamps });
    expect(body.variant_screenshots).toEqual([
      { variant: 0, screenshot_file_upload_id: 11, label: 'A' },
    ]);
    expect(pendingScreenshots).toEqual([{ variant: 1, label: 'B', file }]);
  });

  it('rejects holdouts', () => {
    expect(() =>
      toImportBody({ ...createBody(), type: 'holdout' }, { iteration: 1, timestamps })
    ).toThrow(/Holdouts cannot be imported; create them with abs experiments create/);
  });

  it('validates iteration, source, seeds, datasource and state', () => {
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ iteration: 0 }, /iteration must be an integer from 1 to 32767/],
      [{ iteration: 1.5 }, /iteration must be an integer from 1 to 32767/],
      [{ iteration: 40000 }, /iteration must be an integer from 1 to 32767/],
      [{ source: 'x'.repeat(129) }, /source must be at most 128 characters/],
      [{ seed: '12a' }, /seed must be a signed 64-bit integer/],
      [{ trafficSeed: '1'.repeat(20) }, /traffic_seed must be a signed 64-bit integer/],
      [{ datasourceId: 0 }, /datasource_id must be a positive integer/],
      [{ seed: 1234567890123456789 }, /seed must be a string; quote it/],
      [{ source: 42 }, /source must be a string; quote it/],
      [{ state: 'full_on' }, /state must be one of: created, ready, development, running, stopped/],
    ];
    for (const [overrides, error] of bad) {
      expect(() => toImportBody(createBody(), { iteration: 1, timestamps, ...overrides })).toThrow(
        error
      );
    }
  });
});
