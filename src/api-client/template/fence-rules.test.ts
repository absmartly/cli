import { describe, it, expect } from 'vitest';
import { parseExperimentMarkdown, type ParseTemplateOptions } from './parser.js';

const FENCE = '```';
const parse = (lines: string[], options: ParseTemplateOptions = {}) =>
  parseExperimentMarkdown(lines.join('\n'), options);
const names = (lines: string[], options?: ParseTemplateOptions) =>
  parse(lines, options).variants!.map((variant) => variant.name);

const sample = ['## Variants', '### variant_0', 'name: Sample'];
const history = [
  '## Timeline',
  '### create',
  'time: 2020-01-01T09:00:00Z',
  '### start',
  'time: 2020-01-02T09:00:00Z',
  '### comment',
  'time: 2020-01-03T09:00:00Z',
  'Example:',
];
const stop = ['### stop', 'time: 2020-01-04T09:00:00Z'];

const TILDE = '~~~';
const inside = (heading: string, at: number, open: number) =>
  `"${heading}" at line ${at} is inside the ${FENCE} code block opened at line ${open}. ` +
  `Put the example in a ~~~ block or, if the ${FENCE} is stray, remove it`;

describe('a quoted template heading', () => {
  const front = [
    '---',
    'name: prod',
    'type: test',
    'owners: [ann@example.com]',
    'analysis_type: fixed_horizon',
    '---',
  ];
  const example = [
    ...sample,
    'type: feature',
    'owners: [bob@example.com]',
    'analysis_type: group_sequential',
    '### Owner',
    'nobody',
    '## Setup',
    'percentage_of_traffic: 5',
  ];

  it.each([`${FENCE}{.markdown}`, `${FENCE}yaml`, FENCE, `${FENCE}markdown`])(
    'is an error in %s',
    (open) => {
      for (const forImport of [false, true])
        expect(() =>
          parse([...front, '## Description', open, ...example, FENCE], { forImport })
        ).toThrow(inside('## Variants', 9, 8));
    }
  );

  it('is an error at any fence length, and for every template heading', () => {
    for (const heading of ['## Audience', '## Timeline', '## Basic Info', '### variant_12']) {
      const lines = ['## Notes', `${FENCE}${'``'}`, 'x', heading, `${FENCE}${'``'}`];
      expect(() => parse(lines)).toThrow(inside(heading, 4, 2).split(' or, if')[0]);
    }
  });

  it.each([TILDE, '~~~markdown', '~~~yaml', '~~~~{.markdown}'])(
    'and everything next to it is only text in %s',
    (open) => {
      const quote = [open, ...example, open.replace(/[^~]/g, '')];
      const clean = parse([...front, '## Description']);
      expect(parse([...front, '## Description', ...quote])).toEqual({
        ...clean,
        parse_warnings: [
          '"## Variants" is only in a code block, so it is read as an example and not used',
        ],
      });
      const field = parse([...front, '## Description', '### Notes', ...quote]);
      expect(field).toMatchObject({ name: 'prod', custom_fields: { Notes: quote.join('\n') } });
    }
  );

  it('may be an action heading when the file has no timeline', () => {
    const quote = [FENCE, ...stop, FENCE];
    expect(parse(['## Notes', '### A', ...quote]).custom_fields).toEqual({ A: quote.join('\n') });
    for (const forImport of [false, true])
      expect(() => parse(['## Notes', '### A', ...quote, ...history], { forImport })).toThrow(
        inside('### stop', 4, 3)
      );
  });
});

describe('a code block without template headings', () => {
  const note = (lines: string[]) =>
    parse([...history, ...lines], { forImport: true }).timeline!.at(-1)!.note;

  it.each([
    ['a bare longer fence around a partial example', ['````', 'text', '```json', '````']],
    ['a longer closing fence', ['```', 'x', '````']],
    ['YAML with ## comments', ['```yaml', '## Setup', 'name: x', '```']],
    ['nested blocks', ['````md', '```js', 'x', '```', '~~~', 'y', '~~~', '````']],
    ['another heading', ['```', '## Findings', '### Details', '```']],
  ])('stays in the note: %s', (_, lines) => {
    expect(note(lines)).toBe(['Example:', ...lines].join('\n'));
    expect(note([...lines, '', '## Final Report'])).toContain('## Final Report');
  });

  it('is an error with ## Audience in it, but not in a ~~~ block', () => {
    const quoted = ['## Audience', '```json'];
    expect(() => note(['````', ...quoted, '````'])).toThrow(
      inside('## Audience', 10, 9).split(' or, if')[0]
    );
    expect(note(['~~~', ...quoted, '~~~'])).toBe(['Example:', '~~~', ...quoted, '~~~'].join('\n'));
  });
});

describe('fences that do not pair up', () => {
  const doubt = /The code fence at line \d+ .*, so it is unclear whether/;

  it.each([
    ['an unclosed fence before a section', ['## Notes', TILDE, ...sample]],
    ['a ~~~ block with another opener', ['~~~', 'x', '~~~md', ...sample, '~~~']],
    ['a stray ~~~ before a quote', ['x', '~~~', '~~~md', ...sample, '~~~']],
    ['a stray ``` before a quote', ['```', '~~~', 'x', '```', ...sample, '~~~']],
    ['an unclosed fence before a custom section', ['## Notes', '```md', '## Setup', 'x']],
  ])('are an error for %s', (_, lines) => {
    expect(() => parse(lines)).toThrow(doubt);
  });

  it('warn when they leave ## Variants without variants', () => {
    const [heading, ...rest] = sample;
    const template = parse([heading!, '~~~~md', ...rest, '## Notes', '### A', 'x', '~~~~']);
    expect(template.variants).toEqual([]);
    expect(template.parse_warnings).toContainEqual(expect.stringMatching(/only in a code block/));
  });

  it('do not matter for a setting that is used either way', () => {
    const template = parse(['## Notes', '```', 'name: Sample']);
    expect(template.name).toBe('Sample');
    expect(template.parse_warnings).toEqual([expect.stringMatching(/line 2 is never closed/)]);
  });

  it('are fine when they hide or expose nothing', () => {
    for (const stray of [FENCE, TILDE, `${FENCE}markdown`]) {
      expect(names([...sample, '## Notes', '### A', 'x', stray, 'text'])).toEqual(['Sample']);
      // A lone ~~~ may be the end of a quoted entry.
      if (stray === TILDE) continue;
      const { timeline } = parse([...history, stray, 'text'], { forImport: true });
      expect(timeline).toHaveLength(3);
    }
  });

  it('name a custom section that a longer closing fence hides', () => {
    const lines = [...sample, '## Notes', FENCE, '## Setup', 'type: feature', `${FENCE}${'`'}`];
    expect(parse(lines).parse_warnings).toEqual([
      '"## Setup" at line 6 is in a code block, so it is not read as a section or field',
    ]);
  });
});

describe('a stray or missing fence at any line', () => {
  const head = ['---', 'name: prod', 'owners: [ann@example.com]', '---'];
  const variants = ['## Variants', '### variant_0', 'name: a', '### variant_1', 'name: b'];
  const yamlArm = ['### variant_2', '```yaml', '## arm', 'name: c', 'config: {"n":1}', '```'];
  const audience = ['## Audience', 'Only new users:', '```json', '{"filter":[]}', '```'];
  const custom = ['## Setup', 'analysis_type: fixed_horizon', '## JIRA', '### URL', 'https://x'];
  const plain = ['## Description', '### Why', 'It helps.', '```', 'code', '```', 'More.'];
  const quote = ['~~~', ...sample, '## Audience', '```json', '{"no":1}', '```', ...stop, '~~~'];
  const partial = ['~~~markdown', ...sample, '```json', '~~~'];
  const relative = ['## Timeline', '### create', 'time: start_date - 8d', '### start']
    .concat(['time: start_date', 'Go'])
    .concat('## Final Report', 'Done');
  const entries = [...stop, 'reason: testing', '', '## Final Report', 'Done'];
  const templates: Array<[string, boolean, string[]]> = [
    ['create', false, [...plain, ...variants, ...yamlArm, ...audience, ...custom]],
    ['create with a quote first', false, [...plain, ...quote, ...variants, ...audience, ...custom]],
    ['create with a quote last', false, [...audience, ...variants, ...custom, ...plain, ...quote]],
    ['create with a partial quote', false, [...variants, ...custom, ...plain, ...partial]],
    ['create with a timeline', false, [...variants, ...audience, ...custom, ...relative]],
    ['import', true, [...variants, ...yamlArm, ...audience, ...custom, ...history, ...entries]],
    ['import with a quote', true, [...variants, ...audience, ...history, ...quote, ...entries]],
    [
      'import with quotes and code',
      true,
      [...plain, ...quote, ...variants, ...history, '````', 'x', '```js', '````', ...partial]
        .concat(entries)
        .concat(quote),
    ],
  ];

  it.each(templates)('is an error, a warning or changes nothing (%s)', (_, forImport, body) => {
    const lines = [...head, ...body];
    const read = (content: string[]) => {
      const warnings: string[] = [];
      const { parse_warnings, ...template } = parse(content, { forImport, warnings });
      return {
        warnings: [...warnings, ...(parse_warnings ?? [])],
        // The stray fence itself is part of the text it is in.
        template: {
          ...template,
          custom_fields: Object.keys(template.custom_fields!),
          timeline: template.timeline?.map(({ note: _note, ...entry }) => entry),
        },
      };
    };
    const expected = read(lines);
    expect(expected.template.name).toBe('prod');
    let kept = 0;
    const compare = (content: string[], label: string) => {
      let actual;
      try {
        actual = read(content);
      } catch {
        return;
      }
      if (JSON.stringify(actual.template) !== JSON.stringify(expected.template)) {
        const warnings = actual.warnings.filter((text) => !expected.warnings.includes(text));
        expect(warnings.join('\n'), label).toMatch(/is in a code block, so|The code fence at line/);
        // Something quoted may show up, but nothing real is lost or replaced.
        const { custom_fields, timeline, ...settings } = expected.template;
        expect(actual.template, label).toMatchObject(settings);
        expect(actual.template.custom_fields, label).toEqual(expect.arrayContaining(custom_fields));
        if (timeline) expect(actual.template.timeline, label).toEqual(timeline);
      }
      kept++;
    };
    for (let at = 0; at <= lines.length; at++) {
      for (const stray of ['```', '````', '~~~', '~~~~', '```markdown', '~~~markdown'])
        compare([...lines.slice(0, at), stray, ...lines.slice(at)], `${stray} before ${at + 1}`);
      if (at < lines.length && /^(```|~~~)/.test(lines[at]!))
        compare([...lines.slice(0, at), ...lines.slice(at + 1)], `without line ${at + 1}`);
    }
    expect(kept).toBeGreaterThan(0);
  });
});

describe('text after an ignored timeline', () => {
  const frontmatter = ['---', 'name: prod', '---'];
  const timeline = ['## Timeline', '### create', 'time: 2020-01-01T09:00:00Z'];

  it('never sets template fields, and is named in a warning', () => {
    const note = ['## Note', 'name: sample', 'owners:', '  - 7'];
    const template = parse([...frontmatter, ...timeline, ...note]);
    expect(template.name).toBe('prod');
    expect(template).not.toHaveProperty('owners');
    expect(template.parse_warnings).toContainEqual(
      expect.stringMatching(/"## Note" after ## Timeline is ignored \(name, owners\)/)
    );
  });

  it('does not replace an earlier section of the same title', () => {
    const info = (name: string) => ['## Basic Info', `name: ${name}`];
    expect(parse([...info('prod'), ...timeline, ...info('sample')]).name).toBe('prod');
    const notes = ['## Note', '### Owner', 'Ann'];
    const entry = ['## Note', '### stop', 'time: end_date'];
    expect(parse([...notes, ...timeline, ...entry]).custom_fields).toEqual({ Owner: 'Ann' });
  });

  it('still gives variants, audience and custom fields', () => {
    const audience = ['## Audience', `${FENCE}json`, '{}', FENCE];
    const report = ['## Final Report', '### Results', 'Up 3%.'];
    const template = parse([...timeline, ...report, ...sample, ...audience]);
    expect(template.variants!.map((variant) => variant.name)).toEqual(['Sample']);
    expect(template.audience).toBe('{}');
    expect(template.custom_fields).toEqual({ Results: 'Up 3%.' });
    expect(template.parse_warnings).toHaveLength(1);
  });

  it('warns about a field that looks like an entry', () => {
    const template = parse([...timeline, '## Note', '### Stop', 'time: end_date', '### A', 'b']);
    expect(template.custom_fields).toEqual({ A: 'b' });
    expect(template.parse_warnings).toContainEqual(
      expect.stringMatching(/"### Stop" in "## Note" after ## Timeline/)
    );
  });

  it('is an error when a fence leaves Variants after it in doubt', () => {
    for (const [fence, error] of [
      [`${FENCE}markdown`, /"## Variants" at line 5 is inside the ``` code block/],
      [TILDE, /unclear whether "## Variants" at line 5 is quoted/],
    ] as const)
      expect(() => parse([...timeline, fence, ...sample])).toThrow(error);
  });
});

describe('import with --timestamps', () => {
  const warnings: string[] = [];
  const parseReplaced = (lines: string[]) => {
    warnings.length = 0;
    return parse(lines, { forImport: true, ignoreTimeline: true, warnings });
  };

  it.each(['reason: Next quarter', 'time: Next quarter', 'note: x'])(
    'keeps a custom Timeline field with the value "%s" and the sections after it',
    (value) => {
      const later = ['## Description', '### Notes', 'keep', ...sample];
      const template = parseReplaced(['## Timeline', '### Start', value, ...later]);
      expect(template.custom_fields).toEqual({ Start: value, Notes: 'keep' });
      expect(template.variants!.map((variant) => variant.name)).toEqual(['Sample']);
    }
  );

  it.each([
    ['a field before the first entry', ['### Start', 'Next quarter', ...stop]],
    ['a field with metadata next to entries', [...stop, '### Start', 'reason: Next quarter']],
    ['an entry with only a date', ['### start', 'time: 2020-01-01']],
  ])('is an error for %s', (_, body) => {
    expect(() => parseReplaced(['## Timeline', ...body])).toThrow(/custom field/);
  });

  it('warns that a real timeline is replaced, even with relative times', () => {
    const template = parseReplaced(['## Timeline', '### create', 'time: start_date - 8d', 'Hi']);
    expect(template.custom_fields).toEqual({});
    expect(warnings).toEqual(['## Timeline is replaced by --timestamps and is ignored']);
  });

  it('still rejects Variants after a real timeline', () => {
    expect(() => parseReplaced([...history, ...sample])).toThrow(/must be the last section/);
  });
});

describe('an action heading in an ignored timeline', () => {
  const timeline = ['## Timeline', '### create', 'time: start_date - 3d'];

  it.each([
    ['a stray fence', [FENCE, 'time: start_date', 'note']],
    ['a blank line and a note', ['', 'Stopped early.']],
    ['nothing', []],
  ])('is never a custom field when followed by %s', (_, body) => {
    const template = parse([...timeline, '### stop', ...body]);
    expect(template.custom_fields).toEqual({});
    expect(template.parse_warnings).toContain(
      '"### stop" in the ignored ## Timeline is read as a timeline entry, not a custom field'
    );
  });

  it('leaves action-named fields in other sections alone', () => {
    const fields = ['## Process', '### Start', 'Next quarter', '### stop', 'reason: none'];
    const template = parse([...fields, ...timeline]);
    expect(template.custom_fields).toEqual({ Start: 'Next quarter', stop: 'reason: none' });
    expect(parse(['## Timeline', '### Start', 'Next quarter']).custom_fields).toEqual({
      Start: 'Next quarter',
    });
  });
});
