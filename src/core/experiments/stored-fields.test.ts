import { describe, it, expect, vi } from 'vitest';
import { experimentToMarkdown } from '../../api-client/template/serializer.js';
import type { Experiment } from '../../api-client/types.js';
import { buildClonePayload } from './clone.js';
import { buildUpdateChanges } from './update.js';
import { buildRestartChanges } from './restart.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';

type Fields = Record<string, unknown>;

const TITLES = ['Hypothesis', 'Notes', 'Next'];
const catalogue = TITLES.map((title, index) => ({
  id: index + 1,
  title,
  type: 'text',
  default_value: 'default',
  custom_section: { type: 'test', title: 'Description' },
}));
const storedValues = (values: Array<string | null>) =>
  values.map((value, index) => ({
    id: 100 + index,
    experiment_custom_section_field_id: index + 1,
    type: 'text',
    value,
    custom_section_field: catalogue[index],
  }));

const source = {
  id: 1,
  name: 'exp',
  display_name: 'Exp',
  type: 'test',
  percentage_of_traffic: 100,
  percentages: '50/50',
  analysis_type: 'fixed_horizon',
  required_alpha: '0.10',
  required_power: '0.80',
  audience: '{ "filter": [ {"and": []} ] }',
  audience_strict: true,
  unit_type: { unit_type_id: 5, name: 'user_id' },
  applications: [
    { application_id: 6, application_version: '2', application: { name: 'www' } },
    { application_id: 7, application_version: '0', application: { name: 'ios' } },
  ],
  primary_metric: { metric_id: 8, name: 'dup' },
  secondary_metrics: [
    { metric_id: 9, metric: { name: 'dup' }, type: 'guardrail', order_index: 4 },
    { metric_id: 10, metric: { name: 'gone' }, type: 'secondary', order_index: 2 },
  ],
  owners: [{ user_id: 3, user: { first_name: 'Ann', email: 'ann@example.com' } }],
  teams: [{ team_id: 11, team: { name: 'archived team' } }],
  experiment_tags: [{ experiment_tag_id: 12, experiment_tag: { tag: 'gone' } }],
  variants: [
    { variant: 0, name: ' a ', config: '{\n  "color": "red"\n}' },
    { variant: 1, name: 'b\n## Audience', config: 'not json' },
  ],
  variant_screenshots: [{ variant: 1, screenshot_file_upload_id: 77, label: 'a ] b' }],
};

// The catalogues hold none of the records of the source: they are archived.
const clientFor = (experiment: Fields) =>
  ({
    getExperiment: async () => experiment,
    listApplications: async () => [{ id: 60, name: 'www' }],
    listUnitTypes: async () => [],
    listMetrics: async () => [],
    listUsers: async () => [],
    listTeams: async () => [],
    listExperimentTags: async () => [],
    listCustomSectionFields: async () => catalogue,
    searchHoldouts: async () => [],
  }) as never;

const clone = async (experiment: Fields, overrideContent?: string) => {
  const { payload, warnings } = await buildClonePayload(clientFor(experiment), {
    experimentId: 1 as ExperimentId,
    name: 'copy',
    defaultType: 'test',
    apiEndpoint: 'https://api.example.com',
    overrideContent,
  });
  return { payload: payload as Fields, warnings };
};
const valuesOf = (payload: Fields) =>
  Object.values(payload.custom_section_field_values as Record<string, { value: unknown }>).map(
    ({ value }) => value
  );

const TEXTS: Array<[string, string]> = [
  ['a list with code', 'Steps:\n\n1. ```bash\n   npm i\n   ```\n2. Check the page.'],
  ['an unclosed block', 'x\n```\ny'],
  ['quoted headings', '```\n## Variants\n### variant_0\nname: Sample\n```'],
  ['real headings', 'Plan\n## Variants\n### variant_0\nname: Sample\n## Audience\n### Next\nx'],
  ['nested fences', '```md\n```js\nx\n```\n```'],
  ['compiler output', '```\nerror: x\n  let y = z;\n          ~~~\n  ~~~~~~\n```'],
  ['outer whitespace and CRLF', '  \r\n    code\r\n\r\ntext \r\n'],
  ['frontmatter', '---\nname: other\n---\n'],
  ['only whitespace', ' \n'],
  ['nothing', ''],
];

describe('a clone', () => {
  it.each(TEXTS)('sends custom field text as stored: %s', async (_, text) => {
    const values = [text, 'between', text];
    const experiment = { ...source, custom_section_field_values: storedValues(values) };
    for (const override of [undefined, '---\npercentages: 20/80\n---\n']) {
      const { payload, warnings } = await clone(experiment, override);
      expect(valuesOf(payload)).toEqual(values);
      expect(warnings).toEqual([]);
    }
  });

  it.each(TEXTS)('replaces only the field the file sets: %s', async (_, text) => {
    const experiment = {
      ...source,
      custom_section_field_values: storedValues([text, text, 'last']),
    };
    const { payload } = await clone(experiment, '## Description\n### hypothesis\nMine\n');
    expect(valuesOf(payload)).toEqual(['Mine', text, 'last']);
  });

  it('sends every other setting as stored, without looking it up', async () => {
    const { payload, warnings } = await clone(source);
    expect(warnings).toEqual([]);
    expect(payload).toMatchObject({
      name: 'copy',
      display_name: 'Exp',
      required_alpha: '0.10',
      required_power: '0.80',
      audience: source.audience,
      audience_strict: true,
      unit_type: { unit_type_id: 5 },
      applications: [
        { application_id: 6, application_version: '2' },
        { application_id: 7, application_version: '0' },
      ],
      primary_metric: { metric_id: 8 },
      secondary_metrics: [
        { metric_id: 9, type: 'guardrail', order_index: 4 },
        { metric_id: 10, type: 'secondary', order_index: 2 },
      ],
      owners: [{ user_id: 3 }],
      teams: [{ team_id: 11 }],
      experiment_tags: [{ experiment_tag_id: 12 }],
      variants: source.variants,
      variant_screenshots: source.variant_screenshots,
    });
  });

  it('uses the settings an override changes', async () => {
    const { payload } = await clone(
      source,
      '---\napplication: www\nrequired_alpha: 0.05\n---\n## Variants\n### variant_0\nname: x\n### variant_1\nname: y\n## Audience\n```json\n{"n": 1}\n```\n'
    );
    expect(payload).toMatchObject({
      applications: [{ application_id: 60 }],
      required_alpha: 0.05,
      required_power: '0.80',
      audience: '{"n":1}',
      variants: [
        { variant: 0, name: 'x', config: '{}' },
        { variant: 1, name: 'y', config: '{}' },
      ],
    });
  });

  it('keeps user fields as stored', async () => {
    const value = '{ "selected": [ {"userId": 3}, {"userId": 4} ] }';
    const field = { ...catalogue[0], type: 'user' };
    const experiment = {
      ...source,
      custom_section_field_values: [
        { ...storedValues([value])[0], type: 'user', custom_section_field: field },
      ],
    };
    const client = {
      ...(clientFor(experiment) as object),
      listCustomSectionFields: async () => [field],
    };
    const { payload } = await buildClonePayload(client as never, {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      apiEndpoint: 'https://api.example.com',
    });
    expect(valuesOf(payload as Fields)).toEqual([value]);
  });

  it('sends any text as stored', async () => {
    const atoms = ['```', '````js', '~~~', '1. ```sh', '   ```', '## Variants', '### variant_0']
      .concat([
        '### stop',
        'time: 2020-01-01T00:00:00Z',
        '---',
        'name: x',
        '\r',
        '',
        '    y',
        '|a|',
      ])
      .concat(['#### z', ' ', '\t~~~', '## Timeline', '## Audience', '```json']);
    let seed = 7;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % n;
    };
    for (let run = 0; run < 400; run++) {
      const values = TITLES.map(() =>
        Array.from({ length: random(9) }, () => atoms[random(atoms.length)]).join('\n')
      );
      const { payload } = await clone({
        ...source,
        custom_section_field_values: storedValues(values),
      });
      expect(valuesOf(payload)).toEqual(values);
    }
  });
});

describe('an update or restart file', () => {
  const params = {
    experimentId: 1 as ExperimentId,
    defaultType: 'test',
    templateContent: '---\nname: exp\n---\n## Description\n### Notes\nMine\n',
  };

  it.each(TEXTS)('leaves the custom fields it does not set as stored: %s', async (_, text) => {
    const client = clientFor({
      ...source,
      custom_section_field_values: storedValues([text, 'old', text]),
    });
    const { changes: updated } = await buildUpdateChanges(client, params);
    const { changes: restarted } = await buildRestartChanges(client, params);
    for (const changes of [updated, restarted!])
      expect(valuesOf(changes as Fields)).toEqual([text, 'Mine', text]);
  });
});

describe('stored fields that need care', () => {
  it('keep their own value when two share a title', async () => {
    const fields = catalogue.map((field) => ({ ...field, title: 'Notes' }));
    const experiment = {
      ...source,
      custom_section_field_values: storedValues(['a', 'b', 'c']).map((row, index) => ({
        ...row,
        custom_section_field: fields[index],
      })),
    };
    const client = {
      ...(clientFor(experiment) as object),
      listCustomSectionFields: async () => fields,
    };
    const { payload } = await buildClonePayload(client as never, {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      apiEndpoint: 'https://api.example.com',
    });
    expect(valuesOf(payload as Fields)).toEqual(['a', 'b', 'c']);
  });

  it('are named when a clone has no field for them', async () => {
    const archived = {
      experiment_custom_section_field_id: 9,
      type: 'text',
      value: 'x',
      custom_section_field: { id: 9, title: 'Archived', type: 'text' },
    };
    const values = [...storedValues(['a', 'b', 'c']), archived];
    const experiment = { ...source, custom_section_field_values: values };
    expect((await clone(experiment)).warnings).toEqual([
      'Custom field "Archived" in template has no matching custom section field',
    ]);
    const { changes, warnings } = await buildUpdateChanges(clientFor(experiment), {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      templateContent: '---\nname: exp\n---\n',
    });
    expect(warnings).toEqual([]);
    expect(changes.custom_section_field_values).toHaveProperty('9.value', 'x');
  });

  it.each(TEXTS)('survive an export that goes back in as a file: %s', async (_, text) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const experiment = {
      ...source,
      applications: [],
      unit_type: undefined,
      primary_metric: undefined,
      secondary_metrics: [],
      variants: [{ variant: 0, name: 'a', config: '{}' }],
      custom_section_field_values: storedValues([text, 'between', text]),
    };
    const templateContent = await experimentToMarkdown(experiment as unknown as Experiment);
    const params = { experimentId: 1 as ExperimentId, defaultType: 'test', templateContent };
    const { changes } = await buildUpdateChanges(clientFor(experiment), params);
    expect(valuesOf(changes as Fields)).toEqual([text, 'between', text]);
    vi.restoreAllMocks();
  });

  it('are not dropped by a --field value for another one', async () => {
    const experiment = { ...source, custom_section_field_values: storedValues(['a', 'b', 'c']) };
    const params = {
      experimentId: 1 as ExperimentId,
      defaultType: 'test',
      customFieldValues: { Notes: 'New' },
    };
    const { changes: updated } = await buildUpdateChanges(clientFor(experiment), params);
    const { changes: restarted } = await buildRestartChanges(clientFor(experiment), params);
    for (const changes of [updated, restarted!])
      expect(valuesOf(changes as Fields)).toEqual(['a', 'New', 'c']);
  });
});
