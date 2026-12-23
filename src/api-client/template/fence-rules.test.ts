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

describe('fences in an import timeline', () => {
  const actions = (lines: string[]) =>
    parse(lines, { forImport: true }).timeline!.map((entry) => entry.action);

  it.each([`${FENCE}markdown`, FENCE, '~~~'])(
    'rejects an entry after an unclosed %s instead of adding it to the history',
    (fence) => {
      expect(() => actions([...history, fence, ...stop])).toThrow(
        /"### stop" after ## Timeline is in an unclear code block/
      );
    }
  );

  it.each([['## Audience', '{}'], sample, stop])(
    'accepts a closing fence longer than its opener around %s',
    (...quoted) => {
      const block = [`${FENCE}markdown`, ...(quoted as string[]), `${FENCE}${'`'}`];
      expect(actions([...history, ...block])).toEqual(['create', 'start', 'comment']);
      expect(actions([...history, ...block, ...stop])).toEqual([
        'create',
        'start',
        'comment',
        'stop',
      ]);
    }
  );

  it('does not fail on a stray fence with nothing important after it', () => {
    for (const fence of [`${FENCE}markdown`, FENCE, '~~~'])
      expect(actions([...history, fence, 'text'])).toEqual(['create', 'start', 'comment']);
  });

  it('rejects an unclosed example fence before the timeline', () => {
    expect(() => actions(['## Description', `${FENCE}markdown`, ...history])).toThrow(
      /"## Timeline" is in an unclear code block/
    );
  });
});

describe('headings inside a closed code fence', () => {
  it.each([
    [`${FENCE}markdown`, FENCE],
    [FENCE, FENCE],
    [`${FENCE}md`, `${FENCE}${'`'}`],
    ['~~~', '~~~'],
  ])('are never configuration (%s ... %s)', (open, close) => {
    const audience = ['## Audience', '{"example":true}'];
    const custom = ['## Notes', '### Owner', 'nobody'];
    const template = parse([
      '---',
      'name: prod',
      'audience: \'{"filter":[]}\'',
      '---',
      '## Description',
      open,
      ...sample,
      ...audience,
      ...custom,
      close,
    ]);
    expect(template.variants).toEqual([]);
    expect(template.audience).toBe('{"filter":[]}');
    expect(template.custom_fields).toEqual({});
    expect(template.name).toBe('prod');
  });

  it('are named in a warning when the file has no real section', () => {
    const quoted = [FENCE, ...sample, FENCE];
    const warning =
      '"## Variants" is only in a code block, so it is read as an example and not used';
    expect(parse(['## Description', ...quoted]).parse_warnings).toEqual([warning]);
    expect(parse([...sample, '## Description', ...quoted])).not.toHaveProperty('parse_warnings');
  });

  it('do not end the custom field that quotes them', () => {
    const quoted = [`${FENCE}markdown`, '## Setup', 'name: Sample', FENCE].join('\n');
    const template = parse(['## Description', '### Notes', 'See:', quoted, 'Done.']);
    expect(template.custom_fields).toEqual({ Notes: `See:\n${quoted}\nDone.` });
    expect(template).not.toHaveProperty('name');
  });

  it('do not set fields when a markdown example has a custom title', () => {
    const example = [`${FENCE}markdown`, '## Setup', 'name: Sample', FENCE];
    expect(parse(['---', 'name: prod', '---', '## Description', ...example]).name).toBe('prod');
  });

  it('do not supply the audience of the section that quotes them', () => {
    const json = [`${FENCE}json`, '{"example":true}', FENCE];
    const quoted = ['~~~markdown', '## Audience', ...json, '~~~'];
    const real = [`${FENCE}json`, '{"x":1}', FENCE];
    expect(parse(['## Audience', ...quoted, ...real]).audience).toBe('{"x":1}');
  });
});

describe('a fence that leaves a section in doubt', () => {
  it.each([
    ['an unclosed example', [`${FENCE}markdown`, ...sample]],
    ['a stray fence after an example', [`${FENCE}markdown`, ...sample, FENCE, 'text', FENCE]],
    ['a stray fence after a plain example', [FENCE, ...sample, FENCE, 'text', FENCE]],
    ['a stray fence before a plain example', [FENCE, 'text', FENCE, ...sample, FENCE]],
    [
      'a nested example with fences of one length',
      [`${FENCE}markdown`, `${FENCE}js`, 'x', FENCE, ...sample, FENCE],
    ],
    ['a stray fence in an example', [`${FENCE}markdown`, 'text', FENCE, ...sample, FENCE]],
  ])('is an error for %s', (_, lines) => {
    expect(() => parse(['## Description', ...lines])).toThrow(/unclear code block/);
  });

  it('is an error when a variant may be an example', () => {
    const example = [`${FENCE}markdown`, '### variant_1', 'name: Example', FENCE];
    expect(names([...sample, ...example])).toEqual(['Sample']);
    expect(() => names([...sample, ...example, 'text', FENCE])).toThrow(/unclear code block/);
  });

  it('warns when it may quote template settings', () => {
    const template = parse(['---', 'name: prod', '---', '## Notes', FENCE, 'name: sample']);
    expect(template.name).toBe('sample');
    expect(template).not.toHaveProperty('parse_warnings');
    const example = parse(['## Notes', `${FENCE}markdown`, '## Setup', 'name: sample']);
    expect(example.parse_warnings).toEqual([expect.stringMatching(/unclear whether name is part/)]);
  });

  it('is no error when nothing important is in doubt', () => {
    const code = [`${FENCE}js`, 'x', FENCE];
    for (const stray of [FENCE, '~~~', `${FENCE}markdown`])
      expect(names([...sample, '## Notes', ...code, stray, 'text'])).toEqual(['Sample']);
  });
});

describe('a stray fence at any line', () => {
  const longer = `${FENCE}${'`'}`;
  const example = [`${FENCE}markdown`, '## Variants', '### variant_9', '## Audience', longer];
  const variants = ['## Variants', '### variant_0', 'name: a', '### variant_1', 'name: b'];
  const audience = ['## Audience', `${FENCE}json`, '{"filter":[]}', FENCE];
  const templates: Array<[string, boolean, string[]]> = [
    ['longer closer first', false, ['## Description', ...example, ...variants, ...audience]],
    ['longer closer last', false, [...variants, ...audience, '## Description', ...example]],
    [
      'plain blocks',
      false,
      ['## Description', FENCE, 'x', longer, ...variants, FENCE, 'y', longer, ...audience],
    ],
    [
      'import',
      true,
      [...variants, ...audience, ...history, ...example, ...stop, 'Done', '~~~', ...stop, '~~~'],
    ],
    [
      'import with plain fences',
      true,
      [...variants, ...audience, ...history, FENCE, ...stop, longer, ...stop, FENCE, 'z', longer],
    ],
  ];

  it.each(templates)('is an error or changes nothing (%s)', (_, forImport, lines) => {
    const result = (content: string[]) => {
      const { variants: arms, audience: filter, timeline } = parse(content, { forImport });
      return { arms, filter, actions: timeline?.map((entry) => [entry.action, entry.time]) };
    };
    const expected = result(lines);
    expect(expected.arms!.map((arm) => arm.name)).toEqual(['a', 'b']);
    const json = lines.indexOf(`${FENCE}json`);
    let kept = 0;
    for (let at = 0; at <= lines.length; at++) {
      if (at === json + 1 || at === json + 2) continue; // Closes the JSON block itself.
      for (const stray of [FENCE, longer, '~~~', `${FENCE}markdown`]) {
        let actual;
        try {
          actual = result([...lines.slice(0, at), stray, ...lines.slice(at)]);
        } catch (error) {
          expect((error as Error).message).toMatch(/fence|code block/);
          continue;
        }
        expect(actual, `${stray} before line ${at}`).toEqual(expected);
        kept++;
      }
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
    expect(() => parse([...timeline, `${FENCE}markdown`, ...sample])).toThrow(
      /"## Variants" is in an unclear code block/
    );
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

describe('the error for an unclear fence', () => {
  const front = ['---', 'name: e', '---'];
  const error = (lines: string[], forImport = false) => {
    try {
      parse(lines, { forImport });
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error('no error');
  };

  it('gives the file lines of the fences, and a fence the example does not use', () => {
    const quoted = ['~~~markdown', ...stop, '~~~'];
    const message = error(
      [...front, ...history, ...quoted, ...stop, '## Final Report', '~~~', 'Done'],
      true
    );
    expect(message).toContain(
      'the code fence at line 12 pairs with line 15, but the one at line 19'
    );
    expect(message).toContain('quote the example with a ``` fence');
    expect(message).not.toContain('~~~ fence');
  });

  it('gives the line of a fence never closed in a variant', () => {
    const variants = ['## Variants', '### variant_0', 'name: a', '### variant_1', FENCE, 'name: b'];
    const message = error([...front, ...variants, '### variant_2', 'name: c']);
    expect(message).toBe(
      '"### variant_2" is in an unclear code block: the code fence at line 8 is never closed. ' +
        'Close or remove the stray fence, or quote the example with a ~~~ fence'
    );
  });

  it('suggests a longer fence when the example already uses both', () => {
    const message = error(['## Notes', '~~~', 'x', '~~~', FENCE, ...sample]);
    expect(message).toContain('the code fence at line 5 is never closed');
    expect(error(['## Notes', `${FENCE}md`, ...sample, '~~~', 'x', '~~~'])).toContain(
      'a longer fence than the ones inside it'
    );
    expect(error(['## Notes', '~~~md', FENCE, ...sample, '~~~', 'x', '~~~'])).toContain(
      'a longer fence than the ones inside it'
    );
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
