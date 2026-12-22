import { describe, it, expect, vi } from 'vitest';
import {
  fencedLines,
  parseTimeline,
  isFullTimestamp,
  timelineSectionWarnings,
} from './timeline.js';
import { parseExperimentMarkdown } from './parser.js';
import { experimentToMarkdown } from './serializer.js';
import type { Experiment } from '../types.js';

const README_EXAMPLE = `
### create
time: 2024-03-01T09:00:00Z
user: erin@example.com
**Experiment Draft Created**
Initial draft description...

### ready
time: 2024-03-02T09:00:00+01:00
user: erin@example.com

### development
time: 2024-03-02T17:00:00Z
user: Ricardo Silva

### comment
time: 2024-03-04T09:00:00Z
user: marcio@example.com
id: c1
**Dev Progress Update**
Frontend complete, backend in progress.

### comment
time: 2024-03-04T10:00:00Z
reply_to: c1
Thanks!

### start
time: 2024-03-08T09:00:00Z
user: 7
note: Launched

### full_on
time: 2024-03-22T09:00:00Z
full_on_variant: 1

### stop
time: 2024-03-29T09:00:00Z
reason: hypothesis_rejected

### archive
time: 2024-04-01T09:00:00Z

### unarchive
time: 2024-04-02T09:00:00Z
`;

describe('isFullTimestamp', () => {
  it('accepts Z and explicit offsets, rejects missing offsets and partial dates', () => {
    expect(isFullTimestamp('2024-03-01T09:00:00Z')).toBe(true);
    expect(isFullTimestamp('2024-03-01T09:00Z')).toBe(true);
    expect(isFullTimestamp('2024-03-01T09:00:00.123+05:30')).toBe(true);
    expect(isFullTimestamp('2024-03-01t09:00:00z')).toBe(true);
    expect(isFullTimestamp('2024-03-01T09:00:00-0800')).toBe(true);
    expect(isFullTimestamp('2024-03-01T09:00:00')).toBe(false);
    expect(isFullTimestamp('2024-03-01')).toBe(false);
    expect(isFullTimestamp('2024-03T09:00:00Z')).toBe(false);
    expect(isFullTimestamp('2024-02-30T09:00:00Z')).toBe(false);
  });
});

describe('parseTimeline', () => {
  it('parses every action with its metadata and note', () => {
    expect(parseTimeline(README_EXAMPLE)).toEqual([
      {
        action: 'create',
        time: '2024-03-01T09:00:00Z',
        user: 'erin@example.com',
        note: '**Experiment Draft Created**\nInitial draft description...',
      },
      { action: 'ready', time: '2024-03-02T09:00:00+01:00', user: 'erin@example.com' },
      { action: 'development', time: '2024-03-02T17:00:00Z', user: 'Ricardo Silva' },
      {
        action: 'comment',
        time: '2024-03-04T09:00:00Z',
        user: 'marcio@example.com',
        id: 'c1',
        note: '**Dev Progress Update**\nFrontend complete, backend in progress.',
      },
      { action: 'comment', time: '2024-03-04T10:00:00Z', reply_to: 'c1', note: 'Thanks!' },
      { action: 'start', time: '2024-03-08T09:00:00Z', user: '7', note: 'Launched' },
      { action: 'full_on', time: '2024-03-22T09:00:00Z', full_on_variant: 1 },
      { action: 'stop', time: '2024-03-29T09:00:00Z', reason: 'hypothesis_rejected' },
      { action: 'archive', time: '2024-04-01T09:00:00Z' },
      { action: 'unarchive', time: '2024-04-02T09:00:00Z' },
    ]);
  });

  it('keeps ## and ### headings and key: value lines inside comment text', () => {
    const entries = parseTimeline(`
### comment
time: 2024-03-04T09:00:00Z
## Results
### Week 1
conversion: up 3%
user: this is text, not metadata
`);
    expect(entries).toEqual([
      {
        action: 'comment',
        time: '2024-03-04T09:00:00Z',
        note: '## Results\n### Week 1\nconversion: up 3%\nuser: this is text, not metadata',
      },
    ]);
  });

  it('keeps an action-named heading without a time inside the note', () => {
    const entries = parseTimeline(`
### comment
time: 2024-03-04T09:00:00Z
Plan:
### Stop
Stop when the guardrail moves.

### stop
reason: data_issue
time: 2024-03-05T09:00:00Z
`);
    expect(entries).toEqual([
      {
        action: 'comment',
        time: '2024-03-04T09:00:00Z',
        note: 'Plan:\n### Stop\nStop when the guardrail moves.',
      },
      { action: 'stop', time: '2024-03-05T09:00:00Z', reason: 'data_issue' },
    ]);
  });

  it('joins a note: line with the body text', () => {
    const [entry] = parseTimeline(`
### start
time: 2024-03-08T09:00:00Z
note: Launched

Details below.
`);
    expect(entry!.note).toBe('Launched\n\nDetails below.');
  });

  it('matches action headings case-insensitively', () => {
    const [entry] = parseTimeline('### Full_On\ntime: 2024-03-22T09:00:00Z\nfull_on_variant: 2\n');
    expect(entry).toEqual({ action: 'full_on', time: '2024-03-22T09:00:00Z', full_on_variant: 2 });
  });

  it('rejects a time without an offset', () => {
    expect(() => parseTimeline('### create\ntime: 2024-01-01T10:00:00\n')).toThrow(
      /timeline entry 1 \(create\).*offset/
    );
  });

  it('rejects date-only times', () => {
    expect(() =>
      parseTimeline('### create\ntime: 2024-01-01T10:00:00Z\n### start\ntime: 2024-01-02\n')
    ).toThrow(/timeline entry 2 \(start\)/);
  });

  it('rejects a missing time', () => {
    expect(() => parseTimeline('### create\nuser: erin@example.com\n')).toThrow(
      /timeline entry 1 \(create\): time is required/
    );
  });

  it('rejects an invalid full_on_variant', () => {
    expect(() =>
      parseTimeline('### full_on\ntime: 2024-03-22T09:00:00Z\nfull_on_variant: 0\n')
    ).toThrow(/full_on_variant must be an integer of at least 1/);
  });

  it('rejects text before the first entry', () => {
    expect(() => parseTimeline('stray text\n### create\ntime: 2024-03-22T09:00:00Z\n')).toThrow(
      /must start with an action heading/
    );
  });
});

describe('parseExperimentMarkdown with a Timeline section', () => {
  it('reads the timeline and keeps the sections before it', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Description

### Hypothesis

We think so.

## Timeline

### create
time: 2024-03-01T09:00:00Z

### comment
time: 2024-03-02T09:00:00Z
## Not a section
### Hypothesis
still a comment
`);
    expect(template.custom_fields).toEqual({ Hypothesis: 'We think so.' });
    expect(template.timeline).toEqual([
      { action: 'create', time: '2024-03-01T09:00:00Z' },
      {
        action: 'comment',
        time: '2024-03-02T09:00:00Z',
        note: '## Not a section\n### Hypothesis\nstill a comment',
      },
    ]);
  });

  it('ends the timeline at a later Variants section', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### create
time: 2024-03-01T09:00:00Z

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    expect(template.timeline).toEqual([{ action: 'create', time: '2024-03-01T09:00:00Z' }]);
    expect(template.variants!.map((v) => v.name)).toEqual(['a', 'b']);
  });

  it('treats a custom section titled Timeline as custom fields', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### Launch window

Q3
`);
    expect(template.timeline).toBeUndefined();
    expect(template.custom_fields).toEqual({ 'Launch window': 'Q3' });
  });

  it('ends the timeline at a following Description section', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### create
time: 2024-03-01T09:00:00Z

### comment
time: 2024-03-02T09:00:00Z
## Results
Up 3%.

## Description

### Hypothesis

My hypothesis text
`);
    expect(template.timeline).toEqual([
      { action: 'create', time: '2024-03-01T09:00:00Z' },
      { action: 'comment', time: '2024-03-02T09:00:00Z', note: '## Results\nUp 3%.' },
    ]);
    expect(template.custom_fields).toEqual({ Hypothesis: 'My hypothesis text' });
  });
});

describe('timelineSectionWarnings', () => {
  it('warns about a custom section title inside a note, ignoring other headings', () => {
    const entries = parseTimeline(`
### comment
time: 2024-03-02T09:00:00Z
## Results
## JIRA
### JIRA URL
https://example.com
`);
    expect(timelineSectionWarnings(entries, ['jira', 'Description'])).toEqual([
      '"## JIRA" inside the timeline comment at 2024-03-02T09:00:00Z is kept as comment text; if it is a template section, move it above ## Timeline',
    ]);
  });
});

describe('known section headings inside timeline notes', () => {
  it('keeps the heading in the note when more timeline entries follow it', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### create
time: 2020-01-01T09:00:00Z

### comment
time: 2020-01-02T09:00:00Z
Review notes:

## Metrics

conversion looked flat

### comment
time: 2020-01-03T09:00:00Z

second
`);
    expect(template.timeline).toEqual([
      { action: 'create', time: '2020-01-01T09:00:00Z' },
      {
        action: 'comment',
        time: '2020-01-02T09:00:00Z',
        note: 'Review notes:\n\n## Metrics\n\nconversion looked flat',
      },
      { action: 'comment', time: '2020-01-03T09:00:00Z', note: 'second' },
    ]);
    expect(template.custom_fields).toEqual({});
  });

  it('still ends the timeline at a real section with no entries after it', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### comment
time: 2020-01-02T09:00:00Z
first

## Description

### Hypothesis

It helps.

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    expect(template.timeline).toEqual([
      { action: 'comment', time: '2020-01-02T09:00:00Z', note: 'first' },
    ]);
    expect(template.custom_fields).toEqual({ Hypothesis: 'It helps.' });
    expect(template.variants!.map((v) => v.name)).toEqual(['a', 'b']);
  });

  it('reads a known heading in the last entry as a section, and records it', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### comment
time: 2020-01-02T09:00:00Z
Review notes:

## Metrics

conversion looked flat
`);
    expect(template.timeline).toEqual([
      { action: 'comment', time: '2020-01-02T09:00:00Z', note: 'Review notes:' },
    ]);
    expect(template.timeline_end_section).toBe('Metrics');
  });

  it('keeps a known heading in the last comment when it would leave the comment empty', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### create
time: 2020-01-01T09:00:00Z

### comment
time: 2020-01-02T09:00:00Z
## Metrics
flat

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    expect(template.timeline).toEqual([
      { action: 'create', time: '2020-01-01T09:00:00Z' },
      { action: 'comment', time: '2020-01-02T09:00:00Z', note: '## Metrics\nflat' },
    ]);
    expect(template.variants!.map((v) => v.name)).toEqual(['a', 'b']);
    expect(template.timeline_end_section).toBeUndefined();
  });

  it('does not record a used section that ends the timeline', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### create
time: 2020-01-01T09:00:00Z

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    expect(template.timeline).toEqual([{ action: 'create', time: '2020-01-01T09:00:00Z' }]);
    expect(template.timeline_end_section).toBeUndefined();
  });

  it('extends an empty last comment only to the next heading, keeping a custom section', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### create
time: 2020-01-01T09:00:00Z

### comment
time: 2020-01-02T09:00:00Z

## Metrics

## JIRA

### JIRA URL

https://x

## Variants

### variant_0

name: a

### variant_1

name: b
`);
    expect(template.timeline).toEqual([
      { action: 'create', time: '2020-01-01T09:00:00Z' },
      { action: 'comment', time: '2020-01-02T09:00:00Z', note: '## Metrics' },
    ]);
    expect(template.custom_fields).toEqual({ 'JIRA URL': 'https://x' });
    expect(template.variants!.map((v) => v.name)).toEqual(['a', 'b']);
  });
});

describe('fenced code inside timeline notes', () => {
  it('keeps a fenced example with an action heading and time in the note', () => {
    for (const fence of ['```', '~~~']) {
      const entries = parseTimeline(`
### comment
time: 2024-03-02T09:00:00Z
Example:

${fence}markdown
### stop
time: 2020-01-03T09:00:00Z
${fence}

### start
time: 2024-03-03T09:00:00Z
`);
      expect(entries.map((e) => e.action)).toEqual(['comment', 'start']);
      expect(entries[0]!.note).toContain('### stop');
    }
  });

  it('keeps fenced section headings in the note when the timeline ends', () => {
    const template = parseExperimentMarkdown(`---
name: exp
---

## Timeline

### comment
time: 2020-01-02T09:00:00Z
Example:

\`\`\`
## Variants
### stop
time: 2020-01-03T09:00:00Z
\`\`\`

## Description

### Hypothesis

It helps.
`);
    expect(template.timeline).toEqual([
      {
        action: 'comment',
        time: '2020-01-02T09:00:00Z',
        note: 'Example:\n\n\`\`\`\n## Variants\n### stop\ntime: 2020-01-03T09:00:00Z\n\`\`\`',
      },
    ]);
    expect(template.custom_fields).toEqual({ Hypothesis: 'It helps.' });
  });

  it('can quote an Audience JSON block in a tilde fence before a real Audience section', () => {
    const example = [
      '~~~markdown',
      '## Audience',
      '```json',
      '{"example":true}',
      '```',
      '### stop',
      'time: 2020-01-03T09:00:00Z',
      '~~~',
    ].join('\n');
    const template = parseExperimentMarkdown(
      [
        '## Timeline',
        '### comment',
        'time: 2020-01-02T09:00:00Z',
        example,
        '## Audience',
        '```json',
        '{"operator":"and","filters":[]}',
        '```',
      ].join('\n')
    );
    expect(template.timeline).toEqual([
      { action: 'comment', time: '2020-01-02T09:00:00Z', note: example },
    ]);
    expect(template.audience).toBe('{"operator":"and","filters":[]}');
  });

  it('does not warn about section titles inside fenced code', () => {
    const entries = parseTimeline(`
### comment
time: 2024-03-02T09:00:00Z
\`\`\`
## JIRA
\`\`\`
`);
    expect(timelineSectionWarnings(entries, ['jira'])).toEqual([]);
  });

  it('still starts an entry at an unfenced action after an unclosed fence', () => {
    const entries = parseTimeline(`
### comment
time: 2024-03-02T09:00:00Z
\`\`\`

### stop
time: 2024-03-03T09:00:00Z
`);
    expect(entries.map((e) => e.action)).toEqual(['comment', 'stop']);
  });

  it('marks only closed fences', () => {
    expect(fencedLines(['a', '```js', '### stop', '```', 'b', '~~~', 'c'])).toEqual([
      false,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe('timeline entries with metadata but no time', () => {
  it.each(['reason: operational_decision', 'user: 7', '\nnote: Stopped'])(
    'rejects a stop with only "%s" instead of adding it to the previous note',
    (metadata) => {
      expect(() =>
        parseTimeline(`### start\ntime: 2020-01-02T09:00:00Z\n\n### stop\n${metadata}\n`)
      ).toThrow(/timeline entry 2 \(stop\): time is required/);
    }
  );

  it('rejects it after a known section heading too', () => {
    expect(() =>
      parseExperimentMarkdown(
        '## Timeline\n### comment\ntime: 2020-01-02T09:00:00Z\nNotes\n## Metrics\nflat\n### stop\nreason: testing\n',
        { forImport: true }
      )
    ).toThrow(/\(stop\): time is required/);
  });

  it('keeps such a heading in a code block as note text', () => {
    const [entry, ...rest] = parseTimeline(
      '### comment\ntime: 2020-01-02T09:00:00Z\n```\n### stop\nreason: testing\n```\n'
    );
    expect(rest).toEqual([]);
    expect(entry!.note).toBe('```\n### stop\nreason: testing\n```');
  });
});

describe('indented code inside timeline notes', () => {
  it.each([
    ['four spaces', '    '],
    ['a tab', '\t'],
    ['a space and a tab', ' \t'],
  ])('keeps an action example indented by %s in the note', (_, indent) => {
    const example = `${indent}### stop\n${indent}time: 2020-01-03T09:00:00Z`;
    expect(
      parseTimeline(
        `### comment\ntime: 2020-01-02T09:00:00Z\n\n${example}\n\n### start\ntime: 2020-01-04T09:00:00Z\n`
      )
    ).toEqual([
      { action: 'comment', time: '2020-01-02T09:00:00Z', note: example },
      { action: 'start', time: '2020-01-04T09:00:00Z' },
    ]);
  });

  it('does not end the timeline at an indented section heading', () => {
    const template = parseExperimentMarkdown(
      '## Timeline\n### comment\ntime: 2020-01-02T09:00:00Z\nExample:\n\n    ## Variants\n\nDone.\n'
    );
    expect(template.timeline![0]!.note).toBe('Example:\n\n    ## Variants\n\nDone.');
    expect(template.timeline_end_section).toBeUndefined();
  });

  it('still reads headings indented by up to three spaces', () => {
    const template = parseExperimentMarkdown(
      '   ## Timeline\n   ### create\ntime: 2020-01-01T09:00:00Z\n   ## Description\n### Hypothesis\nIt helps.\n'
    );
    expect(template.timeline).toEqual([{ action: 'create', time: '2020-01-01T09:00:00Z' }]);
    expect(template.custom_fields).toEqual({ Hypothesis: 'It helps.' });
  });
});

describe('a custom section named Timeline', () => {
  const custom = '## Timeline\n\n### Start\n\nNext quarter\n';

  it.each([{}, { forImport: true }])('is read as custom fields with %j', (options) => {
    const template = parseExperimentMarkdown(custom, options);
    expect(template.custom_fields).toEqual({ Start: 'Next quarter' });
    expect(template.timeline).toBeUndefined();
  });

  it('can precede the real timeline in an import file', () => {
    const template = parseExperimentMarkdown(
      `${custom}\n## Timeline\n### create\ntime: 2020-01-01T09:00:00Z\n`,
      { forImport: true }
    );
    expect(template.custom_fields).toEqual({ Start: 'Next quarter' });
    expect(template.timeline).toEqual([{ action: 'create', time: '2020-01-01T09:00:00Z' }]);
  });

  it('survives an export and parse', async () => {
    const markdown = await experimentToMarkdown({
      id: 1,
      name: 'exp',
      custom_section_field_values: [
        {
          value: 'Next quarter',
          custom_section_field: { title: 'Start', custom_section: { title: 'Timeline' } },
        },
      ],
    } as unknown as Experiment);
    expect(parseExperimentMarkdown(markdown).custom_fields).toEqual({ Start: 'Next quarter' });
  });

  it('is a timeline for an import once any entry has metadata', () => {
    for (const body of [
      '### start\nuser: 7\n',
      '### create\n\n### start\ntime: 2020-01-01T09:00:00Z\n',
    ]) {
      expect(() => parseExperimentMarkdown(`## Timeline\n${body}`, { forImport: true })).toThrow(
        /timeline entry 1 .*time is required/
      );
    }
  });

  it('scans many such sections without copying the rest of the document', () => {
    const slice = vi.spyOn(Array.prototype, 'slice');
    let copied = 0;
    try {
      parseExperimentMarkdown('## Timeline\n### Launch window\nQ3\n'.repeat(500));
      copied = slice.mock.results.reduce(
        (sum, { value }) => sum + (Array.isArray(value) ? value.length : 0),
        0
      );
    } finally {
      slice.mockRestore();
    }
    expect(copied).toBeLessThan(10_000);
  });
});
