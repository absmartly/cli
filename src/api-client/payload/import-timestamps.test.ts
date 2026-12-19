import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildImportTimestamps,
  timelineUserRefs,
  parseTimestampsOverride,
  MAX_IMPORT_COMMENTS,
} from './import-timestamps.js';
import type { TimelineEntry } from '../template/timeline.js';

const users: Record<string, number> = { 'erin@example.com': 3, 'Ricardo Silva': 4, '7': 7 };
const opts = {
  resolveUser: (ref: string) => {
    const id = users[ref];
    if (id === undefined) throw new Error(`unknown ${ref}`);
    return id;
  },
  defaultUserId: 1,
  now: new Date('2024-06-01T00:00:00Z'),
};

describe('buildImportTimestamps', () => {
  it('maps every lifecycle action and comment', () => {
    const entries: TimelineEntry[] = [
      { action: 'create', time: '2024-03-01T09:00:00Z', user: 'erin@example.com', note: 'Draft' },
      { action: 'ready', time: '2024-03-02T09:00:00+01:00', user: 'erin@example.com' },
      { action: 'development', time: '2024-03-02T17:00:00Z', user: 'Ricardo Silva' },
      { action: 'start', time: '2024-03-08T09:00:00Z', user: '7', note: 'Launched' },
      { action: 'full_on', time: '2024-03-22T09:00:00Z', full_on_variant: 1 },
      { action: 'stop', time: '2024-03-29T09:00:00Z', reason: 'hypothesis_rejected' },
      { action: 'archive', time: '2024-04-01T09:00:00Z' },
      { action: 'unarchive', time: '2024-04-02T09:00:00Z' },
      { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'c1', note: 'Progress' },
      { action: 'comment', time: '2024-03-04T10:00:00Z', reply_to: 'c1', note: 'Thanks' },
    ];
    const { timestamps, warnings } = buildImportTimestamps(entries, opts);
    expect(warnings).toEqual([]);
    expect(timestamps).toEqual({
      create: { user_id: 3, at: '2024-03-01T09:00:00.000Z', note: 'Draft' },
      ready: { user_id: 3, at: '2024-03-02T08:00:00.000Z' },
      development: { user_id: 4, at: '2024-03-02T17:00:00.000Z' },
      start: { user_id: 7, at: '2024-03-08T09:00:00.000Z', note: 'Launched' },
      full_on: { user_id: 1, at: '2024-03-22T09:00:00.000Z', full_on_variant: 1 },
      stop: { user_id: 1, at: '2024-03-29T09:00:00.000Z', reason: 'hypothesis_rejected' },
      archive: { user_id: 1, at: '2024-04-01T09:00:00.000Z' },
      unarchive: { user_id: 1, at: '2024-04-02T09:00:00.000Z' },
      comment: [
        { user_id: 1, at: '2024-03-04T09:00:00.000Z', note: 'Progress' },
        { user_id: 1, at: '2024-03-04T10:00:00.000Z', note: 'Thanks', reply_to: 0 },
      ],
    });
  });

  it('sends a numeric stop reason as a number', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'stop', time: '2024-03-29T09:00:00Z', reason: '4' },
      ],
      opts
    );
    expect(timestamps.stop!.reason).toBe(4);
  });

  it('defaults a missing stop reason to operational_decision and warns', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'stop', time: '2024-03-29T09:00:00Z' },
      ],
      opts
    );
    expect(timestamps.stop!.reason).toBe('operational_decision');
    expect(warnings).toEqual(['Timeline stop has no reason; using operational_decision']);
  });

  it('rejects full_on without full_on_variant', () => {
    expect(() =>
      buildImportTimestamps(
        [
          { action: 'create', time: '2024-03-01T09:00:00Z' },
          { action: 'full_on', time: '2024-03-22T09:00:00Z' },
        ],
        opts
      )
    ).toThrow(/full_on needs full_on_variant/);
  });

  it('flattens a reply to a reply onto the top-level comment', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-02T09:00:00Z', id: 'a', note: 'A' },
        { action: 'comment', time: '2024-03-03T09:00:00Z', id: 'b', reply_to: 'a', note: 'B' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'c', reply_to: 'b', note: 'C' },
      ],
      opts
    );
    expect(timestamps.comment!.map((c) => c.reply_to)).toEqual([undefined, 0, 0]);
  });

  it('sorts comments by time and recomputes reply indexes', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-05T09:00:00Z', reply_to: 'root', note: 'reply' },
        { action: 'comment', time: '2024-03-03T09:00:00Z', note: 'first' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'root', note: 'root' },
      ],
      opts
    );
    expect(timestamps.comment!.map((c) => [c.note, c.reply_to])).toEqual([
      ['first', undefined],
      ['root', undefined],
      ['reply', 1],
    ]);
  });

  it('raises a reply that predates its parent to the parent time', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'p', note: 'parent' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', reply_to: 'p', note: 'reply' },
      ],
      opts
    );
    expect(timestamps.comment![1]).toMatchObject({ reply_to: 0, at: '2024-03-04T09:00:00.000Z' });
  });

  it('drops an unknown reply_to to top level with a warning', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-02T09:00:00Z', reply_to: 'missing', note: 'x' },
      ],
      opts
    );
    expect(timestamps.comment![0]).not.toHaveProperty('reply_to');
    expect(warnings).toEqual([
      'Timeline comment at 2024-03-02T09:00:00Z replies to unknown id "missing"; importing it as a top-level comment',
    ]);
  });

  it('clamps comments before create', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-02-01T09:00:00Z', note: 'early' },
      ],
      opts
    );
    expect(timestamps.comment![0]!.at).toBe('2024-03-01T09:00:00.000Z');
    expect(warnings).toEqual([
      'Timeline comment at 2024-02-01T09:00:00Z moved to 2024-03-01T09:00:00.000Z to stay between create and 2 minutes before now',
    ]);
  });

  it('clamps future comments to two minutes before now (clock skew margin)', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2030-01-01T00:00:00Z', note: 'later' },
      ],
      opts
    );
    expect(timestamps.comment![0]!.at).toBe('2024-05-31T23:58:00.000Z');
  });

  it('synthesises create in the past when the only entry is a future comment', () => {
    const { timestamps } = buildImportTimestamps(
      [{ action: 'comment', time: '2030-01-01T00:00:00Z', note: 'later' }],
      opts
    );
    expect(timestamps.create.at).toBe('2024-05-31T22:58:00.000Z');
    expect(timestamps.comment![0]!.at).toBe('2024-05-31T23:58:00.000Z');
  });

  it('synthesises create before a past start even with a future comment', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'start', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2030-01-01T00:00:00Z', note: 'later' },
      ],
      opts
    );
    expect(timestamps.create.at).toBe('2024-03-01T08:00:00.000Z');
    expect(timestamps.start?.at).toBe('2024-03-01T09:00:00.000Z');
    expect(timestamps.comment?.[0]?.at).toBe('2024-05-31T23:58:00.000Z');
  });

  it('places a reply written before its parent right after the parent, with a warning', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-02T09:00:00Z', reply_to: 'a', note: 'early reply' },
        { action: 'comment', time: '2024-03-03T09:00:00Z', note: 'other' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'a', note: 'parent' },
      ],
      opts
    );
    expect(timestamps.comment!.map((c) => [c.note, c.reply_to, c.at])).toEqual([
      ['other', undefined, '2024-03-03T09:00:00.000Z'],
      ['parent', undefined, '2024-03-04T09:00:00.000Z'],
      ['early reply', 1, '2024-03-04T09:00:00.000Z'],
    ]);
    expect(warnings).toEqual([
      'Timeline comment at 2024-03-02T09:00:00Z replies to "a" but precedes it; importing it right after its parent',
    ]);
  });

  it('places a chain of early replies after their parents', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-02T09:00:00Z', id: 'c', reply_to: 'b', note: 'C' },
        { action: 'comment', time: '2024-03-03T09:00:00Z', id: 'b', reply_to: 'a', note: 'B' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'a', note: 'A' },
      ],
      opts
    );
    expect(timestamps.comment!.map((c) => [c.note, c.reply_to])).toEqual([
      ['A', undefined],
      ['B', 0],
      ['C', 0],
    ]);
  });

  it('keeps a released reply chain in time order', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-02T09:00:00Z', id: 'd', reply_to: 'b', note: 'D' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', id: 'a', note: 'A' },
        { action: 'comment', time: '2024-03-05T09:00:00Z', id: 'b', reply_to: 'a', note: 'B' },
      ],
      opts
    );
    const comments = timestamps.comment!;
    expect(comments.map((c) => [c.note, c.reply_to, c.at])).toEqual([
      ['A', undefined, '2024-03-04T09:00:00.000Z'],
      ['B', 0, '2024-03-05T09:00:00.000Z'],
      ['D', 0, '2024-03-05T09:00:00.000Z'],
    ]);
    const times = comments.map((c) => Date.parse(c.at));
    expect(times).toEqual([...times].sort((x, y) => x - y));
  });

  it('moves lifecycle times from the last 2 minutes back to the margin, keeping their order', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-05-31T23:00:00Z' },
        { action: 'start', time: '2024-05-31T23:58:30Z' },
        { action: 'stop', time: '2024-05-31T23:59:30Z', reason: 'testing' },
        { action: 'comment', time: '2024-05-31T23:59:45Z', note: 'late' },
      ],
      opts
    );
    expect(timestamps.create.at).toBe('2024-05-31T23:00:00.000Z');
    expect(timestamps.start!.at).toBe('2024-05-31T23:58:00.000Z');
    expect(timestamps.stop!.at).toBe('2024-05-31T23:58:00.000Z');
    expect(Date.parse(timestamps.stop!.at)).toBeGreaterThanOrEqual(
      Date.parse(timestamps.start!.at)
    );
    expect(timestamps.comment![0]!.at).toBe('2024-05-31T23:58:00.000Z');
    expect(warnings).toEqual([
      'Timeline start at 2024-05-31T23:58:30Z moved to 2024-05-31T23:58:00.000Z, 2 minutes before now, to absorb clock skew',
      'Timeline stop at 2024-05-31T23:59:30Z moved to 2024-05-31T23:58:00.000Z, 2 minutes before now, to absorb clock skew',
      'Timeline comment at 2024-05-31T23:59:45Z moved to 2024-05-31T23:58:00.000Z to stay between create and 2 minutes before now',
    ]);
  });

  it('accepts a lifecycle time at exactly now', () => {
    const { timestamps } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-05-01T00:00:00Z' },
        { action: 'stop', time: '2024-06-01T00:00:00Z', reason: 'testing' },
      ],
      opts
    );
    expect(timestamps.stop!.at).toBe('2024-05-31T23:58:00.000Z');
  });

  it('rejects a lifecycle time later than now', () => {
    expect(() =>
      buildImportTimestamps(
        [
          { action: 'create', time: '2024-03-01T09:00:00Z' },
          { action: 'start', time: '2024-06-01T00:00:01Z' },
        ],
        opts
      )
    ).toThrow(/Timeline start at 2024-06-01T00:00:01Z is in the future/);
  });

  it('skips blank comments with a warning', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'create', time: '2024-03-01T09:00:00Z' },
        { action: 'comment', time: '2024-03-02T09:00:00Z' },
      ],
      opts
    );
    expect(timestamps).not.toHaveProperty('comment');
    expect(warnings).toEqual(['Skipping timeline comment at 2024-03-02T09:00:00Z with no text']);
  });

  it('rejects a future lifecycle time', () => {
    expect(() =>
      buildImportTimestamps(
        [
          { action: 'create', time: '2024-03-01T09:00:00Z' },
          { action: 'start', time: '2024-07-01T09:00:00Z' },
        ],
        opts
      )
    ).toThrow(
      /Timeline start at 2024-07-01T09:00:00Z is in the future; the import only accepts past history/
    );
  });

  it('rejects duplicate start entries', () => {
    expect(() =>
      buildImportTimestamps(
        [
          { action: 'create', time: '2024-03-01T09:00:00Z' },
          { action: 'start', time: '2024-03-02T09:00:00Z' },
          { action: 'start', time: '2024-03-03T09:00:00Z' },
        ],
        opts
      )
    ).toThrow(/Timeline has more than one start entry/);
  });

  it(`rejects more than ${MAX_IMPORT_COMMENTS} comments`, () => {
    const comments: TimelineEntry[] = Array.from({ length: MAX_IMPORT_COMMENTS + 1 }, () => ({
      action: 'comment',
      time: '2024-03-02T09:00:00Z',
      note: 'x',
    }));
    expect(() =>
      buildImportTimestamps([{ action: 'create', time: '2024-03-01T09:00:00Z' }, ...comments], opts)
    ).toThrow(/101 comments; the import accepts at most 100/);
  });

  it('synthesizes create one hour before the earliest entry when missing', () => {
    const { timestamps, warnings } = buildImportTimestamps(
      [
        { action: 'start', time: '2024-03-08T09:00:00Z' },
        { action: 'comment', time: '2024-03-04T09:00:00Z', note: 'early' },
      ],
      opts
    );
    expect(timestamps.create).toEqual({ user_id: 1, at: '2024-03-04T08:00:00.000Z' });
    expect(warnings).toEqual([
      'Timeline has no create entry; using 2024-03-04T08:00:00.000Z, one hour before the earliest entry',
    ]);
  });

  it('rejects an empty timeline', () => {
    expect(() => buildImportTimestamps([], opts)).toThrow(/Timeline has no entries/);
  });
});

describe('timelineUserRefs', () => {
  it('returns distinct user refs', () => {
    expect(
      timelineUserRefs([
        { action: 'create', time: 't', user: 'a' },
        { action: 'start', time: 't', user: 'a' },
        { action: 'stop', time: 't' },
        { action: 'comment', time: 't', user: 'b' },
      ])
    ).toEqual(['a', 'b']);
  });
});

describe('parseTimestampsOverride', () => {
  const valid = { create: { user_id: 1, at: '2024-03-01T09:00:00Z' } };

  it('reads inline JSON', () => {
    expect(parseTimestampsOverride(JSON.stringify(valid))).toEqual(valid);
  });

  it('reads @file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ts-'));
    const file = join(dir, 'ts.json');
    writeFileSync(file, JSON.stringify(valid));
    expect(parseTimestampsOverride(`@${file}`)).toEqual(valid);
  });

  it('rejects non-object JSON and a missing create', () => {
    expect(() => parseTimestampsOverride('[]')).toThrow(/must be a JSON object/);
    expect(() => parseTimestampsOverride('{"start":{}}')).toThrow(/needs a create entry/);
    expect(() => parseTimestampsOverride('{nope')).toThrow(/not valid JSON/);
  });
});
