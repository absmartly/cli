import { readFileSync } from 'fs';
import type { TimelineEntry } from '../template/timeline.js';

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

export const MAX_IMPORT_COMMENTS = 100;
export const DEFAULT_STOP_REASON = 'operational_decision';
const ONE_HOUR_MS = 60 * 60 * 1000;
// Imported times stay this far before now so a CLI clock slightly ahead of the
// server's does not produce a "future" timestamp (create_experiment uses the
// same margin). Comments are clamped to it; lifecycle times later than now are
// rejected and those within the margin are moved back to it.
export const CLOCK_SKEW_MARGIN_MS = 2 * 60 * 1000;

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
  const nowMs = opts.now.getTime();
  const latestMs = nowMs - CLOCK_SKEW_MARGIN_MS;
  const userOf = (entry: TimelineEntry) =>
    entry.user ? opts.resolveUser(entry.user) : opts.defaultUserId;
  const stamp = (entry: TimelineEntry, ms: number): ImportStamp => ({
    user_id: userOf(entry),
    at: new Date(ms).toISOString(),
    ...(entry.note ? { note: entry.note } : {}),
  });

  const lifecycle: Partial<Omit<ImportTimestamps, 'comment'>> = {};
  for (const entry of entries) {
    if (entry.action === 'comment') continue;
    if (lifecycle[entry.action]) {
      throw new Error(`Timeline has more than one ${entry.action} entry`);
    }
    const written = Date.parse(entry.time);
    if (written > nowMs) {
      throw new Error(
        `Timeline ${entry.action} at ${entry.time} is in the future; the import only accepts past history`
      );
    }
    // The server needs lifecycle times non-decreasing in lifecycle order (equal
    // is fine). Only the latest times move, all to the same instant, so a
    // valid order stays valid.
    const ms = Math.min(written, latestMs);
    if (ms !== written) {
      warnings.push(
        `Timeline ${entry.action} at ${entry.time} moved to ${new Date(ms).toISOString()}, 2 minutes before now, to absorb clock skew`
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
    // Future comments are clamped later, so a future earliest entry is
    // clamped here too; otherwise create (and those comments) stay future.
    const earliest = entries.reduce(
      (min, entry) => Math.min(min, Date.parse(entry.time)),
      latestMs
    );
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
  // Ids are known up front so a reply written before its parent can be told
  // apart from a reply to an id that does not exist.
  const allIds = new Set(commentEntries.map((e) => e.id).filter(Boolean));
  // A reply that sorts before its parent waits until the parent is placed,
  // then goes right after it at the parent's time.
  const waiting = new Map<string, TimelineEntry[]>();
  const ordered: TimelineEntry[] = [];
  const place = (entry: TimelineEntry) => {
    ordered.push(entry);
    const replies = entry.id ? waiting.get(entry.id) : undefined;
    if (replies) {
      waiting.delete(entry.id!);
      for (const reply of replies) place(reply);
    }
  };
  const placedIds = new Set<string>();
  for (const entry of commentEntries) {
    const parent = entry.reply_to;
    if (parent && allIds.has(parent) && !placedIds.has(parent) && parent !== entry.id) {
      warnings.push(
        `Timeline comment at ${entry.time} replies to "${parent}" but precedes it; importing it right after its parent`
      );
      const list = waiting.get(parent) ?? [];
      list.push(entry);
      waiting.set(parent, list);
      continue;
    }
    const before = ordered.length;
    place(entry);
    for (const placed of ordered.slice(before)) if (placed.id) placedIds.add(placed.id);
  }
  // Replies in a cycle (a replies to b, b to a) never get a parent; import them
  // in time order as top-level comments.
  for (const replies of waiting.values()) ordered.push(...replies);

  const comments: ImportComment[] = [];
  const indexById = new Map<string, number>();
  const rootById = new Map<string, string>();
  for (const entry of ordered) {
    const written = Date.parse(entry.time);
    let ms = Math.max(createdMs, Math.min(written, latestMs));
    if (ms !== written) {
      warnings.push(
        `Timeline comment at ${entry.time} moved to ${new Date(ms).toISOString()} to stay between create and 2 minutes before now`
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
      }
    }
    // A released reply follows the comment that released it, so the array
    // stays in non-decreasing time order (sorted entries are already).
    const previous = comments.at(-1);
    if (previous) ms = Math.max(ms, Date.parse(previous.at));
    comment.at = new Date(ms).toISOString();
    if (entry.id) {
      if (indexById.has(entry.id) || rootById.has(entry.id))
        throw new Error(`Duplicate timeline comment id "${entry.id}"`);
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
