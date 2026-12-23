import { describe, it, expect, vi } from 'vitest';
import type { APIClient } from '../../api-client/api-client.js';
import { parseExperimentMarkdown as parseTemplate } from '../../api-client/template/parser.js';
import { DryRunError } from '../../api-client/http-client.js';
import { buildImportRequest, importExperiment } from './import.js';

const parseExperimentMarkdown = (content: string) => parseTemplate(content, { forImport: true });

const template = parseExperimentMarkdown(`---
name: checkout_history
state: ready
analysis_type: fully_sequential
---
## Variants
### variant_0
screenshot_id: 12
### variant_1
screenshot: data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7

## Timeline
### create
time: 2020-01-01T10:00:00+01:00
user: Ann Lee <ann@example.com>

### start
time: 2020-01-02T09:00:00Z
`);

function stub() {
  const mock = {
    listApplications: vi.fn().mockResolvedValue([]),
    listUnitTypes: vi.fn().mockResolvedValue([]),
    listCustomSectionFields: vi.fn().mockResolvedValue([]),
    listUsers: vi.fn().mockResolvedValue([{ id: 8, email: 'ann@example.com' }]),
    getCurrentUser: vi.fn().mockResolvedValue({ id: 7 }),
    uploadFile: vi.fn().mockResolvedValue({ id: 13 }),
    importExperiment: vi.fn().mockResolvedValue({
      ok: true,
      experiment: { id: 5, name: 'checkout_history', iteration: 2 },
    }),
  };
  return { mock, client: mock as unknown as APIClient };
}

describe('historical experiment import', () => {
  it('resolves timeline actors, strips state, and uploads only inline screenshots', async () => {
    const { client, mock } = stub();
    const request = await buildImportRequest(client, {
      template,
      iteration: 2,
      seed: '-9223372036854775808',
    });
    expect(mock.listUsers).toHaveBeenCalledWith({
      search: 'ann@example.com',
      includeArchived: true,
    });
    expect(request.body).toMatchObject({
      name: 'checkout_history',
      analysis_type: 'fully_sequential',
      iteration: 2,
      seed: '-9223372036854775808',
      timestamps: {
        create: { user_id: 8, at: '2020-01-01T09:00:00.000Z' },
        start: { user_id: 7, at: '2020-01-02T09:00:00.000Z' },
      },
    });
    expect(request.body).not.toHaveProperty('state');
    await importExperiment(client, request);
    expect(mock.uploadFile).toHaveBeenCalledWith(
      'variant_screenshots',
      expect.objectContaining({ content_type: 'image/gif' })
    );
    expect(mock.importExperiment).toHaveBeenCalledWith(
      expect.objectContaining({
        variant_screenshots: [
          { variant: 0, screenshot_file_upload_id: 12 },
          { variant: 1, screenshot_file_upload_id: 13 },
        ],
      })
    );
  });

  it('uses the timestamps override verbatim and makes no request in a dry run', async () => {
    const { client, mock } = stub();
    const timestampsOverride = { create: { user_id: 6, at: '2020-01-01T00:00:00Z' } };
    const request = await buildImportRequest(client, {
      template,
      timestampsOverride,
      state: 'created',
    });
    await expect(importExperiment(client, request, true)).rejects.toThrow(DryRunError);
    expect(mock.getCurrentUser).not.toHaveBeenCalled();
    expect(mock.listUsers).not.toHaveBeenCalled();
    expect(mock.uploadFile).not.toHaveBeenCalled();
    expect(mock.importExperiment).not.toHaveBeenCalled();
    expect(request.body).toMatchObject({
      state: 'created',
      timestamps: timestampsOverride,
      variant_screenshots: [{ variant: 0, screenshot_file_upload_id: 12 }],
    });
  });

  it('warns that holdout_participation is ignored', async () => {
    const { client } = stub();
    const request = await buildImportRequest(client, {
      template: { ...template, holdout_participation: ['Global:out'] },
    });
    expect(request.warnings).toContain(
      'holdout_participation is not supported by experiments import and is ignored'
    );
    expect(request.body).not.toHaveProperty('holdout_participation');
  });

  it('warns when a custom section is written inside the timeline', async () => {
    const { client, mock } = stub();
    mock.listCustomSectionFields.mockResolvedValue([
      { id: 1, title: 'JIRA URL', type: 'text', custom_section: { type: 'test', title: 'JIRA' } },
    ]);
    const withJira = parseExperimentMarkdown(`---
name: exp
---
## Timeline
### create
time: 2020-01-01T09:00:00Z
user: 7
## JIRA
### JIRA URL
https://example.com
`);
    const request = await buildImportRequest(client, { template: withJira });
    expect(request.warnings).toContain(
      '"## JIRA" inside the timeline create at 2020-01-01T09:00:00Z is kept as comment text; if it is a template section, move it above ## Timeline'
    );
  });

  it('warns when a known section heading is kept inside a timeline note', async () => {
    const { client } = stub();
    const kept = parseExperimentMarkdown(
      '---\nname: exp\n---\n## Timeline\n### create\ntime: 2020-01-01T09:00:00Z\nuser: 7\nNotes:\n## Metrics\nflat\n'
    );
    const request = await buildImportRequest(client, { template: kept });
    expect(request.body.timestamps).toMatchObject({
      create: { note: 'Notes:\n## Metrics\nflat' },
    });
    expect(request.warnings).toEqual([
      '"## Metrics" inside the timeline create at 2020-01-01T09:00:00Z is kept as comment text; if it is a template section, move it above ## Timeline',
    ]);
  });

  it('gives no warning for report headings in a timeline note', async () => {
    const { client } = stub();
    const report = parseExperimentMarkdown(
      '---\nname: exp\n---\n## Timeline\n### create\ntime: 2020-01-01T09:00:00Z\nuser: 7\n## Final Report\nDone\n'
    );
    expect((await buildImportRequest(client, { template: report })).warnings).toEqual([]);
  });
});

describe('archived records in an import', () => {
  const history = (fields: string) =>
    parseExperimentMarkdown(
      `---\nname: old\n${fields}---\n## Timeline\n### create\ntime: 2020-01-01T09:00:00Z\nuser: 7\n\n### stop\ntime: 2020-02-01T09:00:00Z\nuser: 7\nreason: testing\n`
    );
  // Like the API: archived rows are listed only when asked for.
  const catalogue =
    (rows: Array<{ id: number; name: string; archived?: boolean }>) =>
    async (options: { archived?: boolean } = {}) =>
      rows.filter((row) => options.archived || !row.archived);

  it.each(['3', 'device_id'])('resolves an archived unit type given as %s', async (ref) => {
    const { client, mock } = stub();
    mock.listUnitTypes.mockImplementation(
      catalogue([{ id: 3, name: 'device_id', archived: true }])
    );
    const { body } = await buildImportRequest(client, { template: history(`unit_type: ${ref}\n`) });
    expect(body.unit_type).toEqual({ unit_type_id: 3 });
  });

  it('prefers the active record for a shared name, and still finds the archived one by ID', async () => {
    const { client, mock } = stub();
    const rows = [
      { id: 3, name: 'user_id', archived: true },
      { id: 4, name: 'user_id', archived: false },
    ];
    mock.listUnitTypes.mockImplementation(catalogue(rows));
    const unitTypeOf = async (ref: string) =>
      (await buildImportRequest(client, { template: history(`unit_type: ${ref}\n`) })).body
        .unit_type;
    expect(await unitTypeOf('user_id')).toEqual({ unit_type_id: 4 });
    expect(await unitTypeOf('3')).toEqual({ unit_type_id: 3 });
  });

  it('resolves archived applications and teams, preferring active ones', async () => {
    const { client, mock } = stub();
    const rows = [
      { id: 1, name: 'shared', archived: true },
      { id: 2, name: 'shared' },
      { id: 5, name: 'retired', archived: true },
    ];
    mock.listApplications.mockImplementation(catalogue(rows));
    const listTeams = vi.fn(catalogue(rows));
    Object.assign(mock, { listTeams });
    const { body, warnings } = await buildImportRequest(client, {
      template: history('application: retired\nteams: [shared, retired]\n'),
    });
    expect(body.applications).toEqual([{ application_id: 5, application_version: '0' }]);
    expect(body.teams).toEqual([{ team_id: 2 }, { team_id: 5 }]);
    expect(warnings).toEqual([]);
  });

  it.each(['7', '"7"'])('selects an archived team by ID given as %s', async (ref) => {
    const { client, mock } = stub();
    const listTeams = vi.fn(
      catalogue([
        { id: 7, name: 'Growth', archived: true },
        { id: 8, name: 'Growth' },
      ])
    );
    Object.assign(mock, { listTeams });
    const { body, warnings } = await buildImportRequest(client, {
      template: history(`teams: [${ref}]\n`),
    });
    expect(body.teams).toEqual([{ team_id: 7 }]);
    expect(warnings).toEqual([]);
  });

  it.each(['7', '"7"'])('selects team ID %s over a different team with that name', async (ref) => {
    const { client, mock } = stub();
    const listTeams = vi.fn(
      catalogue([
        { id: 9, name: '7' },
        { id: 7, name: 'Growth', archived: true },
        { id: 8, name: 'Growth' },
      ])
    );
    Object.assign(mock, { listTeams });
    const teamsFor = async (value: string) =>
      (await buildImportRequest(client, { template: history(`teams: [${value}]\n`) })).body.teams;
    expect(await teamsFor(ref)).toEqual([{ team_id: 7 }]);
    expect(await teamsFor('Growth')).toEqual([{ team_id: 8 }]);
  });

  it('prefers an active timeline user over a deactivated one with the same name', async () => {
    const { client, mock } = stub();
    mock.listUsers.mockResolvedValue([
      { id: 20, email: 'old@example.com', first_name: 'Ann', last_name: 'Lee', archived: true },
      { id: 21, email: 'new@example.com', first_name: 'Ann', last_name: 'Lee', archived: false },
    ]);
    const { body } = await buildImportRequest(client, {
      template: parseExperimentMarkdown(
        '---\nname: old\n---\n## Timeline\n### create\ntime: 2020-01-01T09:00:00Z\nuser: Ann Lee\n'
      ),
    });
    expect(body.timestamps).toMatchObject({ create: { user_id: 21 } });
  });
});
