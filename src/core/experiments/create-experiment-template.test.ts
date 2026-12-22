import { describe, it, expect, vi } from 'vitest';
import { createExperimentFromTemplate } from './create.js';
import { buildUpdateChanges } from './update.js';
import { buildRestartChanges } from './restart.js';
import { buildClonePayload } from './clone.js';
import type { ExperimentId } from '../../lib/api/branded-types.js';

// In the style of the create_experiment tool, which passes such files to
// `experiments create --from-file` and resolves the relative times itself.
const templateContent = `---
name: checkout
type: test
unit_type: user_id
application: www
percentages: 50/50
analysis_type: group_sequential
end_date: 2 days ago
---

## Variants

### variant_0
name: Control
config: {}

### variant_1
name: Treatment
config: {"flow":"short"}

## Custom Fields

### Hypothesis
Fewer steps convert better.

### Purpose
**Goal:** more orders

## Timeline

### create
time: start_date - 8d
user: ann@example.com
**Drafted**

### ready
time: start_date - 6d

### development
time: start_date - 4d + 12h

### comment
id: week1
time: start_date + 7d
All fine.

### comment
reply_to: week1
time: start_date + 7d + 3h
Thanks.

### start
time: start_date

### full_on
time: end_date
full_on_variant: 1
Rolled out.

## Final Report

### Results
Up 3%.

### Next Steps
Ship it.
`;

const titles = ['Hypothesis', 'Purpose', 'Results', 'Next Steps', 'Start', 'Comment'];
const source = {
  id: 1,
  name: 'src',
  type: 'test',
  analysis_type: 'group_sequential',
  percentages: '50/50',
};
const id = 1 as ExperimentId;
const defaultType = 'test';

function stub() {
  return {
    listApplications: async () => [{ id: 1, name: 'www' }],
    listUnitTypes: async () => [{ id: 1, name: 'user_id' }],
    listCustomSectionFields: async () =>
      titles.map((title, i) => ({
        id: i + 1,
        title,
        type: 'text',
        custom_section: { type: 'test' },
      })),
    getExperiment: async () => source,
    createExperiment: vi.fn().mockResolvedValue({ id: 2, name: 'checkout' }),
  };
}

describe('a create_experiment template with relative timeline times', () => {
  it.each([
    [
      'create',
      async (client: ReturnType<typeof stub>) => {
        const { warnings } = await createExperimentFromTemplate(client as never, {
          templateContent,
          defaultType,
        });
        return { payload: client.createExperiment.mock.calls[0]![0], warnings };
      },
    ],
    [
      'update',
      async (client: ReturnType<typeof stub>) => {
        const params = { experimentId: id, defaultType, templateContent };
        const { changes, warnings } = await buildUpdateChanges(client as never, params);
        return { payload: changes, warnings };
      },
    ],
    [
      'restart',
      async (client: ReturnType<typeof stub>) => {
        const params = { experimentId: id, defaultType, templateContent };
        const { changes, warnings } = await buildRestartChanges(client as never, params);
        return { payload: changes, warnings };
      },
    ],
    [
      'clone',
      (client: ReturnType<typeof stub>) =>
        buildClonePayload(client as never, {
          experimentId: id,
          defaultType,
          apiEndpoint: 'https://api.example.com',
          overrideContent: templateContent,
        }),
    ],
  ])('sends its variants, audience and custom fields on %s', async (_, run) => {
    const { payload, warnings } = await run(stub());
    const text = (value: string) => ({ type: 'text', value });
    expect(payload).toMatchObject({
      name: 'checkout',
      audience: '{"filter":[{"and":[]}]}',
      variants: [
        { name: 'Control', variant: 0, config: '{}' },
        { name: 'Treatment', variant: 1, config: '{"flow":"short"}' },
      ],
      custom_section_field_values: {
        1: text('Fewer steps convert better.'),
        2: text('**Goal:** more orders'),
        3: text('Up 3%.'),
        4: text('Ship it.'),
        // Unlike before import existed, timeline entries are not custom fields.
        5: text(''),
        6: text(''),
      },
    });
    expect(warnings).toContain('## Timeline is only used by experiments import and is ignored');
  });
});
