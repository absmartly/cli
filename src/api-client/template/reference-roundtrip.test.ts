import { describe, it, expect } from 'vitest';
import { experimentToMarkdown } from './serializer.js';
import { parseExperimentMarkdown } from './parser.js';
import { buildPayloadFromTemplate } from './build-from-template.js';
import { buildClonePayload } from '../../core/experiments/clone.js';
import { buildUpdateChanges } from '../../core/experiments/update.js';
import { buildRestartChanges } from '../../core/experiments/restart.js';
import type { APIClient } from '../api-client.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';
import type { Experiment } from '../types.js';

type Fields = Record<string, unknown>;

// Every kind of record has the source one (ID 99) and others its name could be mistaken for.
function clientWith(name: string, fields: Fields): APIClient {
  const records = [
    { id: 7, name: 'Other' },
    { id: 1, name: 'One' },
    { id: 99, name },
  ];
  const tags = [
    { id: 70, tag: '7' },
    { id: 71, tag: '1' },
  ].filter(({ tag }) => tag !== name);
  return {
    getExperiment: async () => ({ id: 1, name: 'exp', type: 'test', ...fields }),
    listApplications: async () => records,
    listUnitTypes: async () => records,
    listMetrics: async () => records,
    listTeams: async () => records,
    listExperimentTags: async () => [...tags, { id: 99, tag: name }],
    listUsers: async () => [],
    listCustomSectionFields: async () => [],
    searchHoldouts: async () => [],
  } as unknown as APIClient;
}

const clone = (client: APIClient, overrideContent?: string) =>
  buildClonePayload(client, {
    experimentId: 1 as ExperimentId,
    defaultType: 'test',
    apiEndpoint: 'https://api.example.com',
    overrideContent,
  });

const REFERENCES: Array<[string, (name: string) => Fields, Fields]> = [
  ['team', (name) => ({ teams: [{ team_id: 99, team: { name } }] }), { teams: [{ team_id: 99 }] }],
  [
    'team with a nested ID',
    (name) => ({ teams: [{ team: { team_id: 99, name } }] }),
    { teams: [{ team_id: 99 }] },
  ],
  [
    'unit type',
    (name) => ({ unit_type: { unit_type_id: 99, name } }),
    { unit_type: { unit_type_id: 99 } },
  ],
  [
    'application',
    (name) => ({ applications: [{ application_id: 99, application: { name } }] }),
    { applications: [{ application_id: 99, application_version: '0' }] },
  ],
  [
    'primary metric',
    (name) => ({ primary_metric: { metric_id: 99, name } }),
    { primary_metric: { metric_id: 99 } },
  ],
  [
    'secondary metric',
    (name) => ({ secondary_metrics: [{ metric_id: 99, metric: { name }, type: 'guardrail' }] }),
    { secondary_metrics: [{ metric_id: 99, type: 'guardrail', order_index: 0 }] },
  ],
  [
    'tag',
    (name) => ({ experiment_tags: [{ experiment_tag_id: 99, experiment_tag: { tag: name } }] }),
    { experiment_tags: [{ experiment_tag_id: 99 }] },
  ],
];
const NAMES = [
  '7',
  ' 7 ',
  '007',
  '1.0',
  '1e3',
  'null',
  'true',
  '2024-01-01',
  '- x',
  '@x',
  'Growth',
];

describe.each(REFERENCES)('the exported %s', (_, fieldsOf, expected) => {
  it.each(NAMES)('named %j keeps its ID on clone', async (name) => {
    const client = clientWith(name, fieldsOf(name));
    for (const override of [undefined, '---\nname: copy\n---\n']) {
      const { payload, warnings } = await clone(client, override);
      expect(payload).toMatchObject(expected);
      expect(warnings).toEqual([]);
    }
  });
});

describe('exported team references', () => {
  const fields = (name: string) => ({ teams: [{ team_id: 99, team: { name } }] });
  const experiment = (extra: Fields) => ({ id: 1, name: 'exp', ...extra }) as unknown as Experiment;

  it.each(NAMES)('keep the ID of %j through update and restart files', async (name) => {
    const client = clientWith(name, fields(name));
    const templateContent = await experimentToMarkdown(experiment(fields(name)));
    const params = { experimentId: 1 as ExperimentId, defaultType: 'test', templateContent };
    const { changes: updated } = await buildUpdateChanges(client, params);
    const { changes: restarted } = await buildRestartChanges(client, params);
    expect(updated.teams).toEqual([{ team_id: 99 }]);
    expect(restarted!.teams).toEqual([{ team_id: 99 }]);
  });

  it('keep ordinary names as names', async () => {
    expect(await experimentToMarkdown(experiment(fields('Growth')))).toContain('  - Growth\n');
  });

  it.each(['7', ' 7 '])('are refused when only the name %j is known', async (name) => {
    await expect(experimentToMarkdown(experiment({ teams: [{ team: { name } }] }))).rejects.toThrow(
      `Cannot export team "${name}"`
    );
  });

  it('do not need an ID for a name that only YAML would read as a number', async () => {
    const md = await experimentToMarkdown(experiment({ teams: [{ team: { name: '007' } }] }));
    expect(parseExperimentMarkdown(md).teams).toEqual(['007']);
  });

  it.each(['7', '"7"', '" 7 "'])('handwritten as %s select team ID 7', async (ref) => {
    const client = clientWith('7', fields('7'));
    const content = `---\nname: exp\nteams:\n  - ${ref}\n---\n`;
    const direct = await buildPayloadFromTemplate(client, parseExperimentMarkdown(content));
    expect(direct.payload.teams).toEqual([{ team_id: 7 }]);
    expect((await clone(client, content)).payload.teams).toEqual([{ team_id: 7 }]);
  });
});
