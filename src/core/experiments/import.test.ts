import { describe, it, expect, vi } from 'vitest';
import type { APIClient } from '../../api-client/api-client.js';
import { parseExperimentMarkdown } from '../../api-client/template/parser.js';
import { buildImportRequest, importExperiment } from './import.js';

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

  it('uses the override verbatim and never uploads screenshots in a dry run', async () => {
    const { client, mock } = stub();
    const timestampsOverride = { create: { user_id: 6, at: '2020-01-01T00:00:00Z' } };
    const request = await buildImportRequest(client, {
      template,
      timestampsOverride,
      state: 'created',
    });
    await importExperiment(client, request, true);
    expect(mock.getCurrentUser).not.toHaveBeenCalled();
    expect(mock.listUsers).not.toHaveBeenCalled();
    expect(mock.uploadFile).not.toHaveBeenCalled();
    expect(mock.importExperiment).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'created',
        timestamps: timestampsOverride,
        variant_screenshots: [{ variant: 0, screenshot_file_upload_id: 12 }],
      })
    );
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

  it('warns when a known section heading ends the timeline', async () => {
    const { client } = stub();
    const endsAtMetrics = parseExperimentMarkdown(`---
name: exp
---
## Timeline
### create
time: 2020-01-01T09:00:00Z
user: 7
Notes:
## Metrics
flat
`);
    const request = await buildImportRequest(client, { template: endsAtMetrics });
    expect(request.warnings).toContain(
      'The timeline ends at "## Metrics", which sets no template field; its text is not part of the last timeline entry and is ignored'
    );
    expect(request.warnings.some((w) => w.includes('timeline_end_section'))).toBe(false);
  });

  it('gives no timeline warning for the normal layout with Variants after the timeline', async () => {
    const { client } = stub();
    const normal = parseExperimentMarkdown(`---
name: exp
---
## Timeline
### create
time: 2020-01-01T09:00:00Z
user: 7

### comment
time: 2020-01-02T09:00:00Z
user: 7
Looks fine.

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    const request = await buildImportRequest(client, { template: normal });
    expect(request.warnings).toEqual([]);
    expect((request.body.variants as Array<{ name: string }>).map((v) => v.name)).toEqual([
      'a',
      'b',
    ]);
  });

  it('warns when a known section heading is kept inside a timeline note', async () => {
    const { client } = stub();
    const kept = parseExperimentMarkdown(`---
name: exp
---
## Timeline
### create
time: 2020-01-01T09:00:00Z
user: 7

### comment
time: 2020-01-02T09:00:00Z
user: 7
## Metrics
flat

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    const request = await buildImportRequest(client, { template: kept });
    expect(request.body.timestamps).toMatchObject({
      comment: [{ note: '## Metrics\nflat' }],
    });
    expect(request.warnings).toEqual([
      '"## Metrics" inside the timeline comment at 2020-01-02T09:00:00Z is kept as comment text; if it is a template section, move it above ## Timeline',
    ]);
  });
});
