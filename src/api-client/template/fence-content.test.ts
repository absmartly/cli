import { afterEach, describe, it, expect, vi } from 'vitest';
import { parseExperimentMarkdown, type ParseTemplateOptions } from './parser.js';
import { experimentToMarkdown } from './serializer.js';
import type { Experiment } from '../types.js';

const parse = (lines: string[], options: ParseTemplateOptions = {}) => {
  const warnings: string[] = [];
  const template = parseExperimentMarkdown(lines.join('\n'), { ...options, warnings });
  return { template, warnings: [...warnings, ...(template.parse_warnings ?? [])] };
};

const compiler = ['```', 'error[E1]: bad', '  let y = z;', '  ~~~~~~', '```'];
const rst = ['```rst', 'Title', '~~~~~', 'text', '```'];
const variants = ['## Variants', '### variant_0', 'name: C', '### variant_1', 'name: T'];
const audience = ['## Audience', '```json', '{"real":1}', '```'];
const sample = ['## Variants', '### variant_0', 'name: Sample'];

describe('fence-like lines in a closed block of the other character', () => {
  it.each([
    ['one', [compiler]],
    ['two', [compiler, rst]],
    ['three', [compiler, rst, compiler]],
    ['one closed by a longer fence', [[...compiler.slice(0, -1), '`````'], rst]],
    [
      'a ``` line in ~~~ blocks',
      [
        ['~~~', '```', '~~~'],
        ['~~~md', '```js', '~~~'],
      ],
    ],
  ])('are content: %s', (_, blocks) => {
    const lines = ['## Description'];
    blocks.forEach((block, index) => lines.push(`### F${index}`, ...block, 'end'));
    const before = parse([...lines, ...variants, ...audience]);
    const after = parse([...variants, ...audience, ...lines]);
    for (const { template, warnings } of [before, after]) {
      expect(warnings).toEqual([]);
      expect(template.variants!.map(({ name }) => name)).toEqual(['C', 'T']);
      expect(template.audience).toBe('{"real":1}');
      expect(template.custom_fields).toEqual(
        Object.fromEntries(blocks.map((block, i) => [`F${i}`, [...block, 'end'].join('\n')]))
      );
    }
  });
});

it('compiler output around a list block is not rejected', () => {
  const list = ['1. ```bash', '   npm i', '   ```'];
  const fields = ['### A', ...compiler, '## Description', '### B', ...compiler, ...list];
  const { template } = parse(['## JIRA', ...fields, ...variants]);
  expect(Object.keys(template.custom_fields!)).toEqual(['A', 'B']);
  expect(template.variants).toHaveLength(2);
});

describe('a fence on a list marker line', () => {
  it.each([
    ['1. ```js', '   ```'],
    ['- ```', '  ```'],
    ['10) ~~~sh', '    ~~~'],
    ['  * ```js', '    ```'],
    ['- 1. ```js', '     ```'],
    ['1. ```js', '```'],
  ])('opens a block: %j', (open, close) => {
    const field = ['Steps:', open, '   npm i', '   ## not a section', close, '2. Check.'];
    const { template, warnings } = parse(['## Description', '### A', ...field, ...variants]);
    expect(warnings).toEqual([]);
    expect(template.custom_fields).toEqual({ A: field.join('\n') });
    expect(template.variants).toHaveLength(2);
  });

  it('does not close a block', () => {
    const quote = ['~~~', ...sample, '- ~~~', '  ~~~', '~~~'];
    expect(() => parse(['## Description', ...quote, ...variants])).toThrow(/line \d+/);
  });
});

describe('a missing fence', () => {
  const quote = ['~~~', ...sample, '~~~'];
  const head = [...variants, ...audience, '## Description', '### Notes', 'See:'];

  it('that exposes a second Variants or Audience is an error naming both lines', () => {
    expect(() => parse([...head, ...quote.slice(1)])).toThrow(
      /"## Variants" at line 13 repeats the section at line 1/
    );
    expect(() => parse([...head, '## Audience', '```json', '{}', '```', '~~~'])).toThrow(
      /"## Audience" at line 13 repeats the section at line 6/
    );
    expect(() => parse([...sample, ...variants])).toThrow(/line 4 repeats the section at line 1/);
  });

  it('that turns a quoted timeline entry into a real one is an error', () => {
    const entry = (action: string, day: number) => [
      `### ${action}`,
      `time: 2020-01-0${day}T09:00:00Z`,
    ];
    const lines = ['## Timeline', ...entry('create', 1), 'Draft:', ...entry('stop', 4), '~~~'];
    expect(() => parse([...lines, ...entry('start', 5)], { forImport: true })).toThrow(
      /unclear whether "### s\w+" at line \d is quoted/
    );
    expect(() => parse(lines, { forImport: true })).toThrow(/"### stop" at line 5 is quoted/);
  });

  it('is a warning when it only leaves a fence unpaired', () => {
    const { template, warnings } = parse(['## Description', '### Notes', 'x', ...sample, '~~~']);
    expect(template.variants).toHaveLength(1);
    expect(warnings).toEqual([expect.stringMatching(/The code fence at line 7 is never closed/)]);
  });

  it.each([
    ['the text after a heading', ['## Goals', 'More orders.', '```']],
    ['a field', ['### Notes', 'Other', '```']],
    ['a setting', ['## Basic Info', 'name: Sample', '```']],
    ['an earlier section', ['## Goals', '### Other', 'x', '## Description', '### Z', 'y', '~~~']],
    ['the audience', ['## Audience', '{"a":1}', '```']],
    ['a custom section', ['```', 'x', '## Goals', '### Other', 'y']],
  ])('is an error when it loses %s', (_, lines) => {
    const front = ['---', 'name: prod', '---', '## Description', '### Notes', 'See:'];
    expect(() => parse([...front, ...lines])).toThrow(/line \d+/);
  });
});

describe('fence errors name the problem', () => {
  const message = (lines: string[]) => {
    try {
      parse(lines);
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('no error');
  };

  it('for a longer ``` fence with a partial example', () => {
    const text = message(['## Description', '````', '## Audience', '```json', '````']);
    expect(text).toBe(
      '"## Audience" at line 3 is inside the ``` code block opened at line 2. Put the example in a ~~~ block'
    );
  });

  it('for a fence that is never closed', () => {
    expect(message(['## Notes', '~~~', ...sample])).toBe(
      'The code fence at line 2 is never closed, so it is unclear whether "## Variants" at line 3 is quoted. ' +
        'Close it, or remove it if it is stray'
    );
  });

  it('for a fence that opens inside a block of the same kind', () => {
    expect(message(['~~~', 'x', '~~~md', ...sample, '~~~'])).toMatch(
      /^The code fence at line 3 cannot open a block inside the one opened at line 1, so .*"## Variants" at line 4/
    );
  });
});

describe('exported field text', () => {
  afterEach(() => vi.restoreAllMocks());

  const roundTrip = async (values: string[], section = 'Description') => {
    const warnings: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((text: string) => void warnings.push(text));
    const markdown = await experimentToMarkdown({
      id: 1,
      name: 'exp',
      variants: [{ variant: 0, name: 'a' }],
      custom_section_field_values: values.map((value, index) => ({
        value,
        custom_section_field: { title: `F${index}`, custom_section: { title: section } },
      })),
    } as unknown as Experiment);
    vi.restoreAllMocks();
    const template = parseExperimentMarkdown(markdown);
    return { template, warnings };
  };

  const FENCED = [
    'Steps:\n\n1. ```bash\n   npm i\n   ```\n2. Check the page.',
    compiler.join('\n'),
    rst.join('\n'),
    '```diff\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-## Setup\n+## Other\n```',
    '````md\n```js\nx\n```\n````',
    '````\n```\nname: x\n````',
    '| a | b |\n|---|---|\n| `~~~` | ``` |',
    '- a\n  - ```sh\n    ls\n    ```\n- b',
    'Line\r\n```js\r\nx\r\n```\r\nend',
    '> ```\n> quoted\n> ```',
    '```\nx\n`````',
    '~~~\nx\n~~~~',
    'See ``` inline ``` text\n~~~md\n## Variants\n~~~',
  ];

  it.each(FENCED)('is kept as it is, without a warning: %j', async (text) => {
    const { template, warnings } = await roundTrip([text, 'between', text]);
    expect(warnings).toEqual([]);
    expect(template.custom_fields).toEqual({ F0: text, F1: 'between', F2: text });
  });

  it('is kept as it is with all of them in one file', async () => {
    const { template, warnings } = await roundTrip(FENCED);
    expect(warnings).toEqual([]);
    expect(Object.values(template.custom_fields!)).toEqual(FENCED);
  });

  it.each([
    ['an unclosed block', 'x\n```\ny', 'x\n```\ny\n```'],
    ['a quote in ```', '```\n## Variants\n```', '~~~\n## Variants\n~~~'],
    ['a section heading', 'Plan\n## Goals\nmore', 'Plan\n##\tGoals\nmore'],
    ['a template heading', 'Plan\n## Variants\nmore', 'Plan\n##\tVariants\nmore'],
    ['a field heading', 'a\n### Details\nb', 'a\n\\#\\#\\# Details\nb'],
  ])('is rewritten with a warning that names the field: %s', async (_, text, expected) => {
    const { template, warnings } = await roundTrip(['first', text, 'last']);
    expect(template.custom_fields).toEqual({ F0: 'first', F1: expected, F2: 'last' });
    expect(template.variants).toHaveLength(1);
    expect(warnings).toEqual([expect.stringMatching(/Custom field "F1"/)]);
  });

  it('never fails and never touches another field', async () => {
    const atoms = [
      '```',
      '````js',
      '~~~',
      '~~~~md',
      '1. ```sh',
      '   ```',
      '## Variants',
      '## Goals',
    ]
      .concat(['### variant_0', '### stop', '#### z', 'name: x', 'text', '', '\\', '---', '- ~~~'])
      .concat(['## Timeline', '  ~~~~~', '\r', '```json', 'a ### b', '  ## Audience']);
    let seed = 11;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >>> 8) % n;
    };
    for (let run = 0; run < 600; run++) {
      const text = () =>
        ['v', ...Array.from({ length: random(8) }, () => atoms[random(atoms.length)]), 'w'].join(
          '\n'
        );
      const values = [text(), 'plain', text()];
      const { template, warnings } = await roundTrip(values);
      expect(Object.keys(template.custom_fields!)).toEqual(['F0', 'F1', 'F2']);
      expect(template.name).toBe('exp');
      expect(template.variants!.map(({ name }) => name)).toEqual(['a']);
      values.forEach((value, index) => {
        if (template.custom_fields![`F${index}`] !== value)
          expect(warnings.join('\n'), JSON.stringify(values)).toContain(`"F${index}"`);
      });
    }
  });
});
