import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cloneCommand } from './clone.js';
import { updateCommand } from './update.js';
import { restartCommand } from './restart.js';
import { getAPIClientFromOptions, getGlobalOptions } from '../../lib/utils/api-helper.js';
import { runInteractiveEditor } from '../../lib/interactive/run.js';
import { resetCommand } from '../../test/helpers/command-reset.js';
import type { ExperimentTemplate } from '../../api-client/template/parser.js';

vi.mock('../../lib/interactive/run.js', () => ({ runInteractiveEditor: vi.fn() }));
vi.mock('../../lib/utils/api-helper.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/utils/api-helper.js')>()),
  getAPIClientFromOptions: vi.fn(),
  getGlobalOptions: vi.fn(),
  resolveEndpoint: () => 'https://api.example.com/v1',
}));

const LIST = 'Steps:\n\n1. ```bash\n   npm i\n   ```\n2. Check the page.\n';
const QUOTE = 'See\n```\n## Variants\n### variant_0\nname: Sample\n';
const fields = ['Steps', 'Quote', 'Empty'].map((title, index) => ({
  id: index + 1,
  title,
  type: 'text',
  default_value: 'default',
  custom_section: { type: 'test', title: 'Description' },
}));
const stored = {
  id: 42,
  name: 'exp',
  display_name: 'Exp',
  type: 'test',
  state: 'ready',
  percentage_of_traffic: 100,
  percentages: '50/50',
  nr_variants: 2,
  analysis_type: 'fixed_horizon',
  required_alpha: '0.10',
  required_power: '0.80',
  baseline_participants_per_day: '143',
  audience: '{ "filter": [] }',
  audience_strict: true,
  unit_type: { unit_type_id: 5, name: 'user_id' },
  applications: [{ application_id: 6, application_version: '2', application: { name: 'www' } }],
  primary_metric: { metric_id: 8, name: 'clicks' },
  secondary_metrics: [],
  owners: [{ user_id: 3, user: { first_name: 'Ann', email: 'ann@example.com' } }],
  teams: [],
  experiment_tags: [],
  variants: [
    { variant: 0, name: 'a', config: '{ "n": 1 }' },
    { variant: 1, name: 'b', config: '{ "n": 2 }' },
  ],
  variant_screenshots: [],
  custom_section_field_values: [LIST, QUOTE, ''].map((value, index) => ({
    id: 100 + index,
    experiment_custom_section_field_id: index + 1,
    type: 'text',
    value,
    custom_section_field: fields[index],
  })),
};

describe('interactive commands that start from a stored experiment', () => {
  const client = {
    resolveExperimentId: async (id: string) => Number(id),
    getExperiment: vi.fn(async () => structuredClone(stored)),
    createExperiment: vi.fn(async (_data: unknown) => ({ id: 43, name: 'copy', type: 'test' })),
    updateExperiment: vi.fn(async (_id: unknown, _changes: unknown) => ({ id: 42 })),
    restartExperiment: vi.fn(async (_id: unknown, _options: unknown) => ({ id: 43 })),
    listApplications: async () => [],
    listUnitTypes: async () => [],
    listMetrics: async () => [],
    listUsers: async () => [],
    listTeams: async () => [],
    listExperimentTags: async () => [],
    listCustomSectionFields: async () => fields,
    searchHoldouts: async () => [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    for (const command of [cloneCommand, updateCommand, restartCommand]) resetCommand(command);
    vi.mocked(getAPIClientFromOptions).mockResolvedValue(client as never);
    vi.mocked(getGlobalOptions).mockReturnValue({ output: 'table' } as never);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  /** Trims every field and gives settings as text, as the prompts do. */
  const edit = (change: (template: ExperimentTemplate) => void) =>
    vi.mocked(runInteractiveEditor).mockImplementationOnce(async (_client, template) => {
      const custom = Object.entries(template.custom_fields ?? {}).map(([k, v]) => [k, v.trim()]);
      const edited = {
        ...template,
        custom_fields: Object.fromEntries(custom),
        required_alpha: String(template.required_alpha),
      };
      change(edited);
      return edited;
    });
  const run = {
    clone: async () => {
      await cloneCommand.parseAsync(['42', '--name', 'copy', '-i'], { from: 'user' });
      return client.createExperiment.mock.calls[0]![0] as Record<string, never>;
    },
    update: async () => {
      await updateCommand.parseAsync(['42', '-i', '--note', 'n'], { from: 'user' });
      return client.updateExperiment.mock.calls[0]![1] as Record<string, never>;
    },
    restart: async () => {
      await restartCommand.parseAsync(['42', '-i'], { from: 'user' });
      const options = client.restartExperiment.mock.calls[0]![1] as { changes: never };
      return options.changes as Record<string, never>;
    },
  };
  const values = (changes: Record<string, never>) =>
    Object.values(changes.custom_section_field_values as Record<string, { value: string }>).map(
      ({ value }) => value
    );

  it.each(['update', 'restart'] as const)('%s sends nothing that was not edited', async (name) => {
    edit(() => {});
    expect(await run[name]()).toEqual({});
  });

  it.each(['clone', 'update', 'restart'] as const)(
    '%s sends an edited field, and the others as stored',
    async (name) => {
      edit((template) => (template.custom_fields!.Empty = 'New'));
      expect(values(await run[name]())).toEqual([LIST, QUOTE, 'New']);
    }
  );

  it.each(['clone', 'update', 'restart'] as const)(
    '%s sends a cleared field empty',
    async (name) => {
      edit((template) => delete template.custom_fields!.Quote);
      expect(values(await run[name]())).toEqual([LIST, '', '']);
    }
  );

  it('shows the stored text in the editor', async () => {
    let shown: ExperimentTemplate | undefined;
    edit((template) => (shown = template));
    await run.update();
    expect(shown!.custom_fields).toEqual({ Steps: LIST.trim(), Quote: QUOTE.trim() });
    expect(shown!.variants!.map(({ name }) => name)).toEqual(['a', 'b']);
  });

  it('keeps the text of the variants that were not edited', async () => {
    edit((template) => (template.variants![0]!.config = '{ "n": 3 }'));
    const changes = await run.update();
    expect(changes.variants).toEqual([
      { variant: 0, name: 'a', config: '{"n":3}' },
      { variant: 1, name: 'b', config: '{ "n": 2 }' },
    ]);
    expect(Object.keys(changes).sort()).toEqual(['nr_variants', 'variants']);
  });

  it('clone sends the rest of the experiment as stored', async () => {
    edit(() => {});
    expect(await run.clone()).toMatchObject({
      name: 'copy',
      required_alpha: '0.10',
      audience: '{ "filter": [] }',
      audience_strict: true,
      unit_type: { unit_type_id: 5 },
      applications: [{ application_id: 6, application_version: '2' }],
      owners: [{ user_id: 3 }],
      variants: stored.variants,
    });
  });
});
