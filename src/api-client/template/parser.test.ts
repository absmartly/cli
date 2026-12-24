import { describe, it, expect } from 'vitest';
import { MAX_TEMPLATE_LENGTH, parseExperimentMarkdown } from './parser.js';
import { generateTemplate } from './generator.js';
import { timelineSectionWarnings } from './timeline.js';
import { allStrings } from '../../test/helpers/differential.js';
import { bySize, expectLinear } from '../../test/helpers/timing.js';

describe('parseExperimentMarkdown', () => {
  const variantsAndAudience = [
    '## Variants',
    '### variant_0',
    'name: control',
    '### variant_1',
    'name: treatment',
    '## Audience',
    '```json',
    '{"operator":"and","filters":[]}',
    '```',
  ].join('\n');

  it('rejects a stray fence in a description that may quote the sections after it', () => {
    expect(() => parseExperimentMarkdown(`## Description\n\`\`\`\n${variantsAndAudience}`)).toThrow(
      '"## Variants" is in an unclear code block: the code fence at line 2 pairs with line 11, ' +
        'but the one at line 9 does not pair up, so one of them is stray'
    );
  });

  it('rejects sections after the timeline even when a comment has a stray fence', () => {
    expect(() =>
      parseExperimentMarkdown(
        `## Timeline\n### comment\ntime: 2020-01-01T09:00:00Z\n\`\`\`\n${variantsAndAudience}`,
        { forImport: true }
      )
    ).toThrow(/"## Variants" after ## Timeline .* stray fence.*, or move the section above/);
  });

  it('should parse frontmatter fields', () => {
    const md = `---
name: my_exp
type: feature
state: running
---
`;
    const result = parseExperimentMarkdown(md);
    expect(result.name).toBe('my_exp');
    expect(result.type).toBe('feature');
    expect(result.state).toBe('running');
  });

  it('should parse key-value pairs from sections', () => {
    const md = `---
name: exp1
---

## Basic Info

display_name: My Experiment
percentage_of_traffic: 80
`;
    const result = parseExperimentMarkdown(md);
    expect(result.display_name).toBe('My Experiment');
    expect(result.percentage_of_traffic).toBe(80);
  });

  describe('percentage_of_traffic', () => {
    const context = {
      applications: [{ name: 'app' }],
      unitTypes: [{ name: 'user_id' }],
      metrics: [],
    };

    it.each(['test', 'feature'])('is a number in a generated %s template', (type) => {
      const md = generateTemplate(context, { name: 'x', type });
      const result = parseExperimentMarkdown(md);
      expect(result.type).toBe(type);
      expect(result.percentage_of_traffic).toBe(100);
    });

    it('keeps a number from frontmatter', () => {
      expect(
        parseExperimentMarkdown('---\npercentage_of_traffic: 25\n---\n').percentage_of_traffic
      ).toBe(25);
    });

    it.each(['lots', '50.5', '-1', '101', '1e2', '0x10'])('rejects %j', (value) => {
      const md = `## Traffic\n\npercentage_of_traffic: ${value}\n`;
      expect(() => parseExperimentMarkdown(md)).toThrow(
        /percentage_of_traffic must be a whole number/
      );
    });

    it('rejects a non-numeric frontmatter value', () => {
      expect(() => parseExperimentMarkdown('---\npercentage_of_traffic: all\n---\n')).toThrow(
        /percentage_of_traffic must be a whole number/
      );
    });
  });

  it('should parse variants', () => {
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
config: {"a":1}

### variant_1

name: treatment
config: {"a":2}
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants).toHaveLength(2);
    expect(result.variants![0].name).toBe('control');
    expect(result.variants![0].config).toBe('{"a":1}');
    expect(result.variants![1].name).toBe('treatment');
    expect(result.variants![1].variant).toBe(1);
  });

  it('should parse custom fields section', () => {
    const md = `---
name: exp1
---

## Custom Fields

### Launch Date

2026-04-01

### Reviewer

john@example.com
`;
    const result = parseExperimentMarkdown(md);
    expect(result.custom_fields).toEqual({
      'Launch Date': '2026-04-01',
      Reviewer: 'john@example.com',
    });
  });

  it('should throw on invalid YAML frontmatter', () => {
    const md = `---
: : invalid yaml
---
`;
    expect(() => parseExperimentMarkdown(md)).toThrow(/Invalid YAML frontmatter/);
  });

  it('should parse screenshot: key-value syntax', () => {
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
screenshot: /tmp/control.png

### variant_1

name: treatment
screenshot: https://example.com/treatment.png
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants![0].screenshot).toBe('/tmp/control.png');
    expect(result.variants![0].screenshot_label).toBeUndefined();
    expect(result.variants![1].screenshot).toBe('https://example.com/treatment.png');
    expect(result.variants![1].screenshot_label).toBeUndefined();
  });

  it('should parse markdown image syntax with label', () => {
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
![Control screenshot](./screenshots/control.png)

### variant_1

name: treatment
![Treatment screenshot](./screenshots/treatment.png)
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants![0].screenshot).toBe('./screenshots/control.png');
    expect(result.variants![0].screenshot_label).toBe('Control screenshot');
    expect(result.variants![1].screenshot).toBe('./screenshots/treatment.png');
    expect(result.variants![1].screenshot_label).toBe('Treatment screenshot');
  });

  it('should parse markdown image syntax without label', () => {
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
![](./screenshots/control.png)
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants![0].screenshot).toBe('./screenshots/control.png');
    expect(result.variants![0].screenshot_label).toBeUndefined();
  });

  it('should parse markdown image syntax with data URI', () => {
    const dataUri =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
![My screenshot](${dataUri})
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants![0].screenshot).toBe(dataUri);
    expect(result.variants![0].screenshot_label).toBe('My screenshot');
  });

  it('should parse markdown image syntax with URL', () => {
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
![Hero image](https://cdn.example.com/hero.png)
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants![0].screenshot).toBe('https://cdn.example.com/hero.png');
    expect(result.variants![0].screenshot_label).toBe('Hero image');
  });

  it('should prefer last screenshot when both syntaxes present', () => {
    const md = `---
name: exp1
---

## Variants

### variant_0

name: control
screenshot: /old/path.png
![New label](./new/path.png)
`;
    const result = parseExperimentMarkdown(md);
    expect(result.variants![0].screenshot).toBe('./new/path.png');
    expect(result.variants![0].screenshot_label).toBe('New label');
  });

  it('should default to test type and 50/50 percentages', () => {
    const md = `---
name: exp1
---
`;
    const result = parseExperimentMarkdown(md);
    expect(result.type).toBe('test');
    expect(result.percentages).toBe('50/50');
  });

  it('merges custom fields across sections, later sections winning', () => {
    const result = parseExperimentMarkdown(
      '## A\n### One\n1\n### Two\n2\n## B\n### Two\n22\n### Three\n3\n'
    );
    expect(result.custom_fields).toEqual({ One: '1', Two: '22', Three: '3' });
  });

  it('parses keys with underscores, digits and mixed case', () => {
    const md = `## Basic Info

display_name: My Experiment
Group_Sequential_Analysis_Count: 3
key_2_b:   spaced value
_leading: a
trailing_: b
9lives: c
x:
not a key: d
dash-key: e
`;
    const result = parseExperimentMarkdown(md) as Record<string, unknown>;
    expect(result).toMatchObject({
      display_name: 'My Experiment',
      group_sequential_analysis_count: '3',
      key_2_b: 'spaced value',
      _leading: 'a',
      trailing_: 'b',
      '9lives': 'c',
    });
    expect(result).not.toHaveProperty('x');
    expect(result).not.toHaveProperty('dash-key');
  });

  it('matches the same key/value lines as the old underscore-group regex', () => {
    const oldPattern = /^(\w+(?:_\w+)*):[^\S\n]*(.*)$/gm;
    const newPattern = /^(\w+):[^\S\n]*(.*)$/gm;
    const groups = (pattern: RegExp, s: string) =>
      JSON.stringify([...s.matchAll(pattern)].map((m) => [m.index, ...m]));
    const mismatches: string[] = [];
    let checked = 0;
    for (const s of allStrings(['a', '_', '1', ':', ' ', '\n', '-'], 7)) {
      if (groups(newPattern, s) !== groups(oldPattern, s)) mismatches.push(s);
      checked++;
    }
    expect(mismatches).toEqual([]);
    expect(checked).toBeGreaterThan(900_000);
  });

  it('does not let section keys overwrite the template prototype', () => {
    const result = parseExperimentMarkdown('## Basic Info\n\n__proto__: polluted\n');
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  describe('stays linear on pathological input', () => {
    // Each case times n and 4n (4n is the size these inputs had when they
    // were found), so a return to the old super-linear scans fails on the
    // ratio however fast the runner is.
    const parse = (md: (n: number) => string) => (n: number) => parseExperimentMarkdown(md(n));

    it('key/value line with many underscores and no colon', () => {
      // The old key regex backtracked exponentially: 40 pairs already took
      // hours, so a generous absolute bound still proves the fix.
      const start = performance.now();
      parseExperimentMarkdown('## Foo\n' + 'a_'.repeat(40) + '!');
      expect(performance.now() - start).toBeLessThan(1_000);
      expectLinear(
        parse((n) => '## Foo\n' + 'a_'.repeat(n) + '!'),
        12_500
      );
    });

    it('audience section with many invalid json fence openings', () => {
      expectLinear(
        parse((n) => '## Audience\n' + '```jsonx'.repeat(n)),
        10_000
      );
      expectLinear(
        parse((n) => '## Audience\n' + '```json \t'.repeat(n)),
        10_000
      );
    });

    it('timeline headings with a long run of spaces', () => {
      expectLinear((n) => {
        const note = `## a${' '.repeat(n)}b`;
        timelineSectionWarnings([{ action: 'comment', time: '', note }], ['Metrics']);
      }, 25_000);
    });

    it('many ## comments in fenced variant settings', () => {
      expectLinear(
        parse((n) => '## Variants\n### variant_0\n```yaml\n' + '## x\n'.repeat(n) + '```\n'),
        10_000
      );
      expectLinear(
        parse((n) =>
          '## Variants\n```\n## Metrics\n### variant_0\n```\n### variant_1\nname: b\n'.repeat(n)
        ),
        2_500
      );
    });

    it('a long fence info string over many fenced lines', () => {
      expectLinear(
        parse((n) => '## Notes\n```' + 'x'.repeat(n) + '\n' + 'y\n'.repeat(n) + '```\n'),
        10_000
      );
    });

    it('many quoted sections after a real one', () => {
      const quoted = '```md\n## Variants\n### variant_9\n## Audience\n```\n';
      for (const title of ['Variants', 'Audience']) {
        expectLinear(
          parse((n) => `## ${title}\n${`${quoted}### variant_1\nname: b\n`.repeat(n)}`),
          2_500
        );
      }
    });

    it('a stray fence before many sections', () => {
      const attempt = (md: (n: number) => string) => (n: number) => {
        try {
          parseExperimentMarkdown(md(n));
        } catch {
          // The second input is rejected; it is the work before that which counts.
        }
      };
      expectLinear(
        attempt((n) => '## Notes\n```\n' + '## S\n### F\nv\nk: v\n'.repeat(n)),
        5_000
      );
      expectLinear(
        attempt((n) => '## Notes\n```md\n' + '## Variants\n### variant_0\nname: a\n'.repeat(n)),
        5_000
      );
    });

    it('many sections after an ignored timeline', () => {
      expectLinear(
        parse((n) => '## Timeline\n### create\ntime: start_date\n' + '## S\nk: v\n'.repeat(n)),
        5_000
      );
    });

    it('many unclosed code fences', () => {
      expectLinear(
        parse((n) => '## Foo\n' + '````x\n'.repeat(n)),
        25_000
      );
    });

    it('long fences around many Audience blocks', () => {
      expectLinear(
        parse((n) => '````x\n## Audience\n```json\n{}\n```\n````\n'.repeat(n)),
        10_000
      );
      expectLinear(
        parse((n) => '`'.repeat(n) + '\n' + '## Audience\n```json\n```\n'.repeat(n / 10)),
        25_000
      );
    });

    it('audience json fence with no closing fence', () => {
      expectLinear(
        parse((n) => '## Audience\n```json' + '\n'.repeat(n) + 'x'),
        25_000
      );
    });

    it('custom field headings with no newline', () => {
      expectLinear(
        parse((n) => '## Foo\n### \t' + ' \t'.repeat(n)),
        25_000
      );
      expectLinear(
        parse((n) => '## Foo\n' + '### x'.repeat(n)),
        5_000
      );
    });

    it('variant and list lines with a long run of whitespace before a line terminator', () => {
      expectLinear(
        parse((n) => `## Variants\n### variant_0\na:${' '.repeat(n)}x\ry\n`),
        25_000
      );
      expectLinear(
        parse((n) => `## Foo\nk:\n-${' '.repeat(n)}x\ry\n`),
        25_000
      );
    });

    it('many sections that each hold custom fields', () => {
      const md = bySize((n) =>
        Array.from({ length: n }, (_, i) => `## S${i}\n### F${i}\nv${i}\n`).join('')
      );
      expectLinear(parse(md), 2_000);
      const result = parseExperimentMarkdown(md(8_000));
      expect(Object.keys(result.custom_fields!)).toHaveLength(8_000);
      expect(result.custom_fields!.F7999).toBe('v7999');
    });

    it('rejects content over the size limit before parsing', () => {
      // The length check runs first, so this is about the error, not timing.
      expect(() => parseExperimentMarkdown('x'.repeat(MAX_TEMPLATE_LENGTH + 1))).toThrow(
        /the limit is/
      );
      expect(() => parseExperimentMarkdown('## A\n' + 'x'.repeat(5_000_000))).not.toThrow();
    });

    it('many empty keys each followed by a list scan', () => {
      expectLinear(
        parse((n) => '## Foo\n' + 'k:\n'.repeat(n)),
        7_500
      );
    });
  });
});

describe('fenced examples in sections', () => {
  const example = '```markdown\n## Description\n### Hypothesis\nname: example\n```\n';

  it('keeps the fields of a Basic Info section', () => {
    const result = parseExperimentMarkdown(`## Basic Info\nname: exp\n\n${example}`);
    expect(result.name).toBe('exp');
  });

  it('keeps an example with only field headings in a custom field value', () => {
    const quoted = '```markdown\n### Hypothesis\nname: example\n```';
    const result = parseExperimentMarkdown(`## Description\n### Notes\nSee:\n${quoted}\n`);
    expect(result.custom_fields).toEqual({ Notes: `See:\n${quoted}` });
  });

  it('keeps variant settings in a fence with a ## comment', () => {
    const result = parseExperimentMarkdown(
      '## Variants\n### variant_0\n```yaml\n## control arm\nname: real\nconfig: {"a":1}\n```\n### variant_1\nname: b\n'
    );
    expect(result.variants).toEqual([
      { variant: 0, name: 'real', config: '{"a":1}' },
      { variant: 1, name: 'b' },
    ]);
  });

  it('keeps the variants after a quoted example of several sections', () => {
    const quoted = '```markdown\n## Variants\n### variant_9\n## Audience\n{}\n```\n';
    const result = parseExperimentMarkdown(
      `## Variants\n### variant_0\nname: a\n${quoted}### variant_1\n\`\`\`yaml\n## arm\nname: b\n\`\`\`\n`
    );
    expect(result.variants!.map((v) => v.name)).toEqual(['a', 'b']);
  });

  it('finds the audience after a quoted example in its section', () => {
    const quoted = '```markdown\n## Variants\n### variant_0\n## Audience\n{}\n```\n';
    const result = parseExperimentMarkdown(`## Audience\n${quoted}\`\`\`json\n{"x":1}\n\`\`\`\n`);
    expect(result.audience).toBe('{"x":1}');
  });

  it('does not let a quoted Variants or Audience replace the real one', () => {
    const quoted = '```markdown\n## Variants\n### variant_0\nname: example\n## Audience\n{}\n```\n';
    const real =
      '## Variants\n### variant_0\nname: a\n## Audience\n~~~\n```json\n{"x":1}\n```\n~~~\n';
    for (const md of [`${real}## Description\n${quoted}`, `## Description\n${quoted}${real}`]) {
      const result = parseExperimentMarkdown(md);
      expect(result.variants!.map((v) => v.name)).toEqual(['a']);
      expect(result.audience).toBe('{"x":1}');
    }
  });

  it('does not read a fenced variant as a real one', () => {
    const result = parseExperimentMarkdown(
      '## Variants\n### variant_0\nname: a\n### variant_1\nname: b\n' +
        '```markdown\n## Example\n### variant_2\nname: example\n```\n'
    );
    expect(result.variants!.map((v) => v.name)).toEqual(['a', 'b']);
  });

  it.each(['\n', ''])('reads other fences next to a quoted example (gap %j)', (gap) => {
    const fences = `\`\`\`yaml\nname: real\n\`\`\`\n${gap}${example}`;
    const result = parseExperimentMarkdown(
      `## Basic Info\n${fences}## Variants\n### variant_0\n${fences}### variant_1\nname: b\n`
    );
    expect(result.name).toBe('real');
    expect(result.variants!.map((v) => v.name)).toEqual(['real', 'b']);
  });

  it('still reads fields written inside a fence without headings', () => {
    const result = parseExperimentMarkdown(
      '## Basic Info\n```yaml\nname: exp\n```\n## Variants\n### variant_0\n```\nname: a\n```\n'
    );
    expect(result.name).toBe('exp');
    expect(result.variants!.map((v) => v.name)).toEqual(['a']);
  });
});

describe('a stray code fence', () => {
  const FENCE = '```';
  const variants = [
    '## Variants',
    '### variant_0',
    'name: a',
    '### variant_1',
    `${FENCE}yaml`,
    'name: b',
    'config: {"n":1}',
    FENCE,
    '### variant_2',
    'name: c',
  ];
  const audience = ['## Audience', 'Only new users:', `${FENCE}json`, '{"filter":[]}', FENCE];
  const timeline = [
    '## Timeline',
    '### create',
    'time: 2020-01-01T09:00:00Z',
    '',
    'Draft:',
    FENCE,
    '### stop',
    'time: 2020-01-04T09:00:00Z',
    FENCE,
    '### comment',
    'time: 2020-01-02T09:00:00Z',
    'Looks fine',
    '~~~',
    '### stop',
    'time: 2020-01-04T09:00:00Z',
    '~~~',
    '### stop',
    'time: 2020-01-03T09:00:00Z',
    'reason: testing',
    '',
    '## Final Report',
    'Done',
  ];
  const parse = (lines: string[], forImport = false) =>
    parseExperimentMarkdown(lines.join('\n'), { forImport });
  const result = (lines: string[], forImport = false) => {
    const { variants: arms, audience: filter, timeline: entries } = parse(lines, forImport);
    return { arms, filter, actions: entries?.map((entry) => [entry.action, entry.time]) };
  };

  it.each([
    ['prose before the json fence', audience],
    ['a spaced json fence', ['## Audience', `${FENCE} json`, '{"filter":[]}', FENCE]],
    ['a plain fence', ['## Audience', FENCE, '{"filter":[]}', FENCE]],
  ])('in a description is an error before an audience with %s', (_, section) => {
    const lines = (stray: string[]) => ['## Description', ...stray, ...variants, ...section];
    expect(parse(lines([])).variants!.map((v) => v.name)).toEqual(['a', 'b', 'c']);
    expect(() => parse(lines([FENCE]))).toThrow(/"## Variants" is in an unclear code block/);
  });

  it('in a timeline comment is an error when it could hide Variants', () => {
    const comment = timeline.slice(0, 3);
    expect(() => parse([...comment, FENCE, ...variants], true)).toThrow(
      '"## Variants" after ## Timeline is in an unclear code block: the code fence at line 4 pairs with line 12, ' +
        'but the one at line 9 does not pair up, so one of them is stray. Close or remove the stray fence, or quote the example with a ~~~ fence, or move the section above ## Timeline'
    );
  });

  it('later in the file makes an earlier quoted Variants an error', () => {
    const quoted = [FENCE, '## Variants', FENCE];
    expect(() => parse([...timeline, ...quoted], true)).not.toThrow();
    expect(() => parse([...timeline, ...quoted, 'x', FENCE], true)).toThrow(/unclear code block/);
    for (const outer of ['~~~', '````'])
      expect(() => parse([...timeline, outer, ...audience, outer], true)).not.toThrow();
  });

  it.each([FENCE, '~~~'])('%s before a quoted entry never makes it a real one', (fence) => {
    const quoted = [fence, '### stop', 'time: 2020-01-04T09:00:00Z', fence];
    const lines = [...timeline.slice(0, 3), 'note', fence, ...quoted];
    expect(() => parse(lines, true)).toThrow(/"### stop" after ## Timeline is in an unclear/);
  });

  it('in the Audience block is an error rather than part of the audience', () => {
    const json = '{"filter":[]}';
    for (const lines of [
      ['## Audience', `${FENCE}json`, `${FENCE}json`, json, FENCE],
      ['## Audience', `${FENCE}json`, 'prose', json, FENCE, FENCE, 'x'],
    ])
      expect(() => parse(lines)).toThrow(/The ## Audience .*stray/);
    // As on main, a clear block that is not JSON is sent as-is, with a warning.
    expect(parse(['## Audience', `${FENCE}json`, '{oops', FENCE]).audience).toBe('{oops');
  });

  const templates: Array<[string, boolean, string[]]> = [
    [
      'create',
      false,
      ['---', 'name: exp', '---', '## Description', '### Hypothesis', 'It helps.', FENCE, 'code']
        .concat([FENCE, 'More.'])
        .concat(variants, audience, ['## JIRA', '### URL', 'https://x']),
    ],
    [
      'create, audience first',
      false,
      ['---', 'name: exp', '---', ...audience, ...variants, '## Description', '### Why', 'x'],
    ],
    ['import', true, ['---', 'name: exp', '---', ...variants, ...audience, ...timeline]],
  ];
  it.each(templates)(
    'at any line of a %s template never loses a section',
    (_, forImport, lines) => {
      const expected = result(lines, forImport);
      expect(expected.arms!.map((v) => v.name)).toEqual(['a', 'b', 'c']);
      expect(expected.filter).toBe('{"filter":[]}');
      // Between the lines of these blocks, a fence closes the block itself.
      const ownFences = new Set<number>();
      for (const info of ['yaml', 'json']) {
        const from = lines.indexOf(FENCE + info);
        for (let at = from + 1; at <= lines.indexOf(FENCE, from); at++) ownFences.add(at);
      }
      const thrown: number[] = [];
      for (let at = 0; at <= lines.length; at++) {
        if (ownFences.has(at)) continue;
        for (const stray of [FENCE, '~~~']) {
          let actual;
          try {
            actual = result([...lines.slice(0, at), stray, ...lines.slice(at)], forImport);
          } catch (error) {
            if (at > 2) expect((error as Error).message).toMatch(/fence|code block/);
            thrown.push(at);
            continue;
          }
          expect(actual, `${stray} before line ${at}`).toEqual(expected);
        }
      }
      // After the last section that matters, a stray fence is no error. In an
      // import, an unclosed fence at the end may instead mean that an earlier
      // fence was the stray one, which would make the quoted ### stop real.
      if (!forImport) {
        const last = lines.indexOf('## Variants');
        const next = lines.findIndex((line, at) => at > last && /^## (?!Audience)/.test(line));
        expect(thrown.filter((at) => at > next)).toEqual([]);
      }
    }
  );
});

describe('a timeline outside experiments import', () => {
  const head = '## Variants\n### variant_0\nname: a\n### variant_1\nname: b\n';
  const ignored = '## Timeline is only used by experiments import and is ignored';

  it.each([
    [
      'relative times',
      '### create\ntime: start_date - 8d\n\n### start\ntime: start_date + 7d + 3h\n',
    ],
    ['a bad time', '### create\ntime: 2020-01-01T9:00\n### start\ntime: end_date\n'],
    ['a missing time', '### create\ntime: start_date\n### stop\nreason: testing\n'],
    ['an unknown key', '### comment\nexisting: alert\n### start\ntime: start_date\n'],
    ['a stray fence', '### create\ntime: start_date\n```\n### start\ntime: end_date\n```\n```js\n'],
  ])('is ignored with a warning when it has %s', (_, body) => {
    const template = parseExperimentMarkdown(`${head}## Timeline\n${body}`);
    expect(template.variants!.map((v) => v.name)).toEqual(['a', 'b']);
    expect(template.custom_fields).toEqual({});
    expect(template).not.toHaveProperty('timeline');
    expect(template.parse_warnings).toContain(ignored);
  });

  it('keeps the sections after it', () => {
    const template = parseExperimentMarkdown(
      `## Timeline\n### create\ntime: start_date\n${head}## Audience\n\`\`\`json\n{}\n\`\`\`\n## JIRA\n### URL\nx\n`
    );
    expect(template.variants!.map((v) => v.name)).toEqual(['a', 'b']);
    expect(template.audience).toBe('{}');
    expect(template.custom_fields).toEqual({ URL: 'x' });
  });

  it('is a custom section when no time is recognisable', () => {
    for (const time of ['Next quarter', '2020-01-01', 'to be decided']) {
      const template = parseExperimentMarkdown(`## Timeline\n### Start\ntime: ${time}\n`);
      expect(template.custom_fields).toEqual({ Start: `time: ${time}` });
      expect(template).not.toHaveProperty('parse_warnings');
    }
  });

  it('keeps a custom section named Timeline next to it', () => {
    const template = parseExperimentMarkdown(
      '## Timeline\n### Start\nNext quarter\n## Timeline\n### create\ntime: start_date\n'
    );
    expect(template.custom_fields).toEqual({ Start: 'Next quarter' });
  });
});
