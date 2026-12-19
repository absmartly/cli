import { describe, it, expect } from 'vitest';
import { buildUpdateChanges } from './update.js';
import { buildRestartChanges } from './restart.js';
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
      templateContent: template
        .replace('---\n\n', '')
        .replace(
          'analysis_type: group_sequential\n',
          'analysis_type: group_sequential\nminimum_detectable_effect: "3"\n'
        ),
    });
    const body = merged({ group_sequential_max_duration_interval: '8w', ...changes });
    expect(body.minimum_detectable_effect).toBe('3');
    expect(body.group_sequential_max_duration_interval).toBeNull();
  });
});
