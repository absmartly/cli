import { GROUP_SEQUENTIAL_FIELDS } from './analysis.js';

export const HOLDOUT_TYPES = ['full', 'all_full_on'] as const;
export const HOLDOUT_INCLUSIONS = ['opt_out', 'opt_in'] as const;
export const HOLDOUT_DURATION_MONTHS = [3, 6, 12] as const;
export const HOLDOUT_PARTICIPATION_MODES = ['in', 'out'] as const;

// Arms per holdout type, in variant order. The backend fixes the arity and
// the meaning of each index; the names are only the CLI's defaults.
const HOLDOUT_ARMS: Record<string, string[]> = {
  full: ['held_out', 'normal'],
  all_full_on: ['held_out', 'full_on_only', 'normal'],
};

/** Default arm names for a holdout type, or undefined for an unknown type. */
export function holdoutArmNames(holdoutType: string | undefined): string[] | undefined {
  const names = HOLDOUT_ARMS[holdoutType ?? ''];
  return names && [...names];
}

const HELD_OUT_MIN = 1;
const HELD_OUT_MAX = 10;

// Holdouts have no experiment analysis; the web form sends none of these.
const ANALYSIS_FIELDS = [
  'analysis_type',
  'secondary_metric_analysis_type',
  'required_alpha',
  'required_power',
  'baseline_participants_per_day',
  'minimum_detectable_effect',
  'baseline_primary_metric_mean',
  'baseline_primary_metric_stdev',
  'fully_sequential_max_duration_interval',
  ...GROUP_SEQUENTIAL_FIELDS,
];

export interface HoldoutInput {
  holdoutType?: string | undefined;
  /** Held-out share of each held-out arm; derives the split like the web form. */
  holdoutPercentage?: number | undefined;
  /** Explicit split, used when holdoutPercentage is not given. */
  percentages?: string | undefined;
  durationMonths?: number | null | undefined;
  restartAutomatically?: boolean | undefined;
  inclusion?: string | undefined;
}

export interface HoldoutParticipationEntry {
  holdout: string;
  mode: 'in' | 'out';
}

/** True when any holdout-only input was given. */
export function hasHoldoutInput(input: HoldoutInput): boolean {
  return Object.entries(input).some(
    ([key, v]) => key !== 'percentages' && v !== undefined && v !== ''
  );
}

function derivePercentages(arms: number, heldOut: number): number[] {
  const heldOutArms = arms - 1;
  return [...Array<number>(heldOutArms).fill(heldOut), 100 - heldOutArms * heldOut];
}

function parseSplit(value: string): number[] {
  return value.split(/[/,]/).map((p) => Number(p.trim()));
}

function validateSplit(split: number[], holdoutType: string, arms: number): void {
  if (split.length !== arms || split.some((p) => !Number.isInteger(p))) {
    throw new Error(
      `A ${holdoutType} holdout needs ${arms} whole-number percentages (got "${split.join('/')}"); ` +
        'set holdout_percentage to derive them'
    );
  }
  const heldOutArms = split.slice(0, arms - 1);
  for (const [index, pct] of heldOutArms.entries()) {
    if (pct < HELD_OUT_MIN || pct > HELD_OUT_MAX) {
      const label = index === 0 ? 'Held-out' : 'Full-on-only';
      throw new Error(
        `${label} percentage must be an integer between ${HELD_OUT_MIN} and ${HELD_OUT_MAX} ` +
          `(got ${pct}); set holdout_percentage to derive the split`
      );
    }
  }
  const heldOutTotal = heldOutArms.reduce((a, b) => a + b, 0);
  if (heldOutTotal > HELD_OUT_MAX) {
    throw new Error(`Held-out groups can use at most ${HELD_OUT_MAX}% of traffic in total`);
  }
  if (split.reduce((a, b) => a + b, 0) !== 100) {
    throw new Error(`Holdout percentages must add up to 100 (got "${split.join('/')}")`);
  }
}

/**
 * Turns a create payload into a holdout one. Mirrors the backend's holdout
 * validation so mistakes fail before any request.
 */
export function applyHoldoutFields(
  payload: Record<string, unknown>,
  input: HoldoutInput,
  hasExplicitVariants: boolean
): void {
  const holdoutType = input.holdoutType ?? '';
  const armNames = HOLDOUT_ARMS[holdoutType];
  if (!armNames) {
    throw new Error(`holdout_type must be one of: ${HOLDOUT_TYPES.join(', ')}`);
  }
  const arms = armNames.length;

  if (payload.state === 'development') {
    throw new Error('A holdout cannot be created in the development state');
  }
  const screenshots = payload.variant_screenshots as unknown[] | undefined;
  if (screenshots && screenshots.length > 0) {
    throw new Error('A holdout cannot have variant screenshots');
  }

  const durationMonths = input.durationMonths ?? null;
  if (
    durationMonths !== null &&
    !(HOLDOUT_DURATION_MONTHS as readonly number[]).includes(durationMonths)
  ) {
    throw new Error('holdout_duration_months must be 3, 6 or 12, or none to run until stopped');
  }
  const restart = input.restartAutomatically ?? false;
  if (restart && durationMonths === null) {
    throw new Error('A holdout that runs until stopped cannot restart automatically');
  }
  const inclusion = input.inclusion ?? 'opt_out';
  if (!(HOLDOUT_INCLUSIONS as readonly string[]).includes(inclusion)) {
    throw new Error('holdout_inclusion must be opt_out or opt_in');
  }

  if (hasExplicitVariants) {
    const variants = payload.variants as unknown[];
    if (variants.length !== arms) {
      throw new Error(
        `A ${holdoutType} holdout has exactly ${arms} variants (${armNames.join(', ')}), got ${variants.length}`
      );
    }
  } else {
    // Only the default names are replaced; configs given for the arms by
    // index (e.g. --variant-config without --variants) are kept.
    const existing = (payload.variants ?? []) as Array<{ config?: string }>;
    payload.variants = armNames.map((name, variant) => ({
      name,
      variant,
      config: existing[variant]?.config ?? '{}',
    }));
  }
  payload.nr_variants = arms;

  const split =
    input.holdoutPercentage !== undefined
      ? derivePercentages(arms, input.holdoutPercentage)
      : parseSplit(input.percentages ?? String(payload.percentages ?? ''));
  validateSplit(split, holdoutType, arms);
  payload.percentages = split.join('/');

  for (const field of ANALYSIS_FIELDS) delete payload[field];

  payload.holdout_type = holdoutType;
  payload.holdout_duration_months = durationMonths;
  payload.holdout_restart_automatically = restart;
  payload.holdout_inclusion = inclusion;
}

/** Parses `<holdout name or id>:<in|out>` entries. */
export function parseHoldoutParticipation(values: string[]): HoldoutParticipationEntry[] {
  return values.map((raw) => {
    const value = String(raw).trim();
    const sep = value.lastIndexOf(':');
    const holdout = sep > 0 ? value.slice(0, sep).trim() : '';
    const mode = sep > 0 ? value.slice(sep + 1).trim() : '';
    if (!holdout || !(HOLDOUT_PARTICIPATION_MODES as readonly string[]).includes(mode)) {
      throw new Error(
        `holdout_participation entry "${value}" must be <holdout name or id>:in or :out`
      );
    }
    return { holdout, mode: mode as 'in' | 'out' };
  });
}

/** Writes holdout_participation from entries whose refs are already resolved in `ids`. */
export function applyHoldoutParticipation(
  payload: Record<string, unknown>,
  entries: HoldoutParticipationEntry[],
  ids: Map<string, number>
): void {
  if (entries.length === 0) return;
  if (payload.type !== 'test' || payload.randomization_type === 'switchback') {
    throw new Error(
      'holdout_participation is only supported on unit-randomized experiments (type test)'
    );
  }
  const seen = new Set<number>();
  payload.holdout_participation = entries.map(({ holdout, mode }) => {
    const id = ids.get(holdout);
    if (id === undefined) throw new Error(`Holdout "${holdout}" was not resolved`);
    if (seen.has(id)) throw new Error(`Holdout ${id} is listed more than once`);
    seen.add(id);
    return { holdout_experiment_id: id, mode };
  });
}

/**
 * Resolves holdout participation refs to experiment IDs. Names only match
 * holdouts (a same-named test is never picked) and exact names are required;
 * numeric refs are used as given. Searches run concurrently.
 */
export async function resolveHoldoutIds(
  entries: HoldoutParticipationEntry[],
  searchHoldouts: (name: string) => Promise<Array<{ id: number; name: string }>>
): Promise<Map<string, number>> {
  const refs = [...new Set(entries.map((entry) => entry.holdout))];
  const resolved = await Promise.all(
    refs.map(async (ref): Promise<[string, number]> => {
      if (/^[1-9]\d*$/.test(ref) && Number.isSafeInteger(Number(ref))) return [ref, Number(ref)];
      const matches = (await searchHoldouts(ref)).filter((h) => h.name === ref);
      if (matches.length === 0) throw new Error(`Holdout "${ref}" not found`);
      // Every iteration shares the name; the participation names the latest.
      return [ref, Math.max(...matches.map((h) => h.id))];
    })
  );
  return new Map(resolved);
}
