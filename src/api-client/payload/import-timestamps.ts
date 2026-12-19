import { readFileSync } from 'fs';
import type { TimelineAction, TimelineEntry } from '../template/timeline.js';

export interface ImportStamp {
  user_id: number;
  at: string;
  note?: string;
}

export interface ImportComment extends ImportStamp {
  note: string;
  reply_to?: number;
}

export interface ImportTimestamps {
  create: ImportStamp;
  ready?: ImportStamp;
  development?: ImportStamp;
  start?: ImportStamp;
  full_on?: ImportStamp & { full_on_variant: number };
  stop?: ImportStamp & { reason: string | number };
  archive?: ImportStamp;
  unarchive?: ImportStamp;
  comment?: ImportComment[];
}

type LifecycleAction = Exclude<TimelineAction, 'comment'>;

export const MAX_IMPORT_COMMENTS = 100;
export const DEFAULT_STOP_REASON = 'operational_decision';
// Kept below the endpoint's "not in the future" check to absorb clock skew
// between this machine and the API.
const FUTURE_MARGIN_MS = 2 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export interface BuildImportTimestampsOptions {
  resolveUser: (ref: string) => number;
  defaultUserId: number;
  now: Date;
}

/** Distinct `user:` refs, so the caller can resolve them in one batch. */
export function timelineUserRefs(entries: TimelineEntry[]): string[] {
  return [...new Set(entries.map((e) => e.user).filter((u): u is string => Boolean(u)))];
}

/**
 * Maps a template timeline onto the import endpoint's `timestamps` map.
 * Follows create_experiment's importing.py: comments are sorted by time and
 * clamped between create and now, and since the endpoint only accepts replies
 * to top-level comments, a reply to a reply attaches to its top-level parent.
 */
export function buildImportTimestamps(
  entries: TimelineEntry[],
  opts: BuildImportTimestampsOptions
): { timestamps: ImportTimestamps; warnings: string[] } {
  if (entries.length === 0) throw new Error('Timeline has no entries');
  const warnings: string[] = [];
  const latestMs = opts.now.getTime() - FUTURE_MARGIN_MS;
  const userOf = (entry: TimelineEntry) =>
    entry.user ? opts.resolveUser(entry.user) : opts.defaultUserId;
  const stamp = (entry: TimelineEntry, ms: number): ImportStamp => ({
    user_id: userOf(entry),
    at: new Date(ms).toISOString(),
    ...(entry.note ? { note: entry.note } : {}),
  });

  const lifecycle: Partial<Record<LifecycleAction, ImportStamp>> = {};
  for (const entry of entries) {
    if (entry.action === 'comment') continue;
    if (lifecycle[entry.action]) {
      throw new Error(`Timeline has more than one ${entry.action} entry`);
    }
    const ms = Date.parse(entry.time);
    if (ms > latestMs) {
      throw new Error(
        `Timeline ${entry.action} at ${entry.time} is in the future; the import only accepts past history`
      );
    }
    const base = stamp(entry, ms);
    if (entry.action === 'full_on') {
      if (entry.full_on_variant === undefined) {
        throw new Error(`Timeline full_on needs full_on_variant`);
      }
      lifecycle.full_on = { ...base, full_on_variant: entry.full_on_variant };
    } else if (entry.action === 'stop') {
      let reason: string | number = entry.reason ?? DEFAULT_STOP_REASON;
      if (!entry.reason) warnings.push(`Timeline stop has no reason; using ${DEFAULT_STOP_REASON}`);
      else if (/^\d+$/.test(entry.reason)) reason = Number(entry.reason);
      lifecycle.stop = { ...base, reason };
    } else {
      lifecycle[entry.action] = base;
    }
  }

  if (!lifecycle.create) {
    const earliest = Math.min(...entries.map((e) => Date.parse(e.time)), latestMs);
    const at = new Date(earliest - ONE_HOUR_MS).toISOString();
    lifecycle.create = { user_id: opts.defaultUserId, at };
    warnings.push(`Timeline has no create entry; using ${at}, one hour before the earliest entry`);
  }
  const createdMs = Date.parse(lifecycle.create.at);

  const commentEntries: TimelineEntry[] = [];
  for (const entry of entries) {
    if (entry.action !== 'comment') continue;
    if (entry.note?.trim()) commentEntries.push(entry);
    else warnings.push(`Skipping timeline comment at ${entry.time} with no text`);
  }
  if (commentEntries.length > MAX_IMPORT_COMMENTS) {
    throw new Error(
      `The timeline has ${commentEntries.length} comments; the import accepts at most ${MAX_IMPORT_COMMENTS}`
    );
  }
  // Array.prototype.sort is stable, so same-time comments keep template order.
  commentEntries.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));

  const comments: ImportComment[] = [];
  const indexById = new Map<string, number>();
  const rootById = new Map<string, string>();
  for (const entry of commentEntries) {
    const written = Date.parse(entry.time);
    let ms = Math.min(Math.max(written, createdMs), latestMs);
    if (ms !== written) {
      warnings.push(
        `Timeline comment at ${entry.time} moved to ${new Date(ms).toISOString()} to stay between create and now`
      );
    }
    const comment: ImportComment = { ...stamp(entry, ms), note: entry.note! };

    let rootId: string | undefined;
    if (entry.reply_to) {
      const candidate = rootById.get(entry.reply_to) ?? entry.reply_to;
      const parentIndex = indexById.get(candidate);
      if (parentIndex === undefined) {
        warnings.push(
          `Timeline comment at ${entry.time} replies to unknown id "${entry.reply_to}"; importing it as a top-level comment`
        );
      } else {
        rootId = candidate;
        comment.reply_to = parentIndex;
        ms = Math.max(ms, Date.parse(comments[parentIndex]!.at));
        comment.at = new Date(ms).toISOString();
      }
    }
    if (entry.id) {
      if (rootId === undefined) indexById.set(entry.id, comments.length);
      else rootById.set(entry.id, rootId);
    }
    comments.push(comment);
  }

  const timestamps: ImportTimestamps = { ...lifecycle, create: lifecycle.create };
  if (comments.length > 0) timestamps.comment = comments;
  return { timestamps, warnings };
}

/** Reads a raw `timestamps` object from JSON text or `@file`. */
export function parseTimestampsOverride(value: string): ImportTimestamps {
  const text = value.startsWith('@') ? readFileSync(value.slice(1), 'utf8') : value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `--timestamps is not valid JSON: ${error instanceof Error ? error.message : error}`
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--timestamps must be a JSON object keyed by lifecycle action');
  }
  if (!('create' in parsed)) throw new Error('--timestamps needs a create entry');
  return parsed as ImportTimestamps;
}
