import type { ImportTimestamps } from './import-timestamps.js';
import type { ScreenshotData } from '../template/screenshot.js';

export const IMPORT_REMOVED_FIELDS = [
  'iteration',
  'state',
  'note',
  'template_permission',
  'template_description',
  'template_iteration',
  'parent_experiment_id',
  'parent_experiment_iteration',
  'seed',
  'traffic_seed',
  'datasource_id',
] as const;

/** Holdouts are live-create only; the import endpoint rejects them. */
export function assertImportableType(type: unknown): void {
  if (type === 'holdout') {
    throw new Error('Holdouts cannot be imported; create them with abs experiments create');
  }
}

export interface ImportOptions {
  iteration: number;
  timestamps: ImportTimestamps;
  source?: string | undefined;
  seed?: string | undefined;
  trafficSeed?: string | undefined;
  datasourceId?: number | undefined;
  state?: string | undefined;
}

export interface PendingScreenshot {
  variant: number;
  label?: string;
  file: ScreenshotData;
}

export function toImportBody(
  createBody: Record<string, unknown>,
  opts: ImportOptions
): {
  body: Record<string, unknown>;
  pendingScreenshots: PendingScreenshot[];
} {
  const body = { ...createBody };
  assertImportableType(body.type);
  if (body.type !== 'test' && body.type !== 'feature') {
    throw new Error('Import type must be test or feature');
  }
  if (body.randomization_type === 'switchback' && opts.timestamps.full_on) {
    throw new Error('Switchback experiments cannot go full_on');
  }
  if (!Number.isInteger(opts.iteration) || opts.iteration < 1 || opts.iteration > 32767) {
    throw new Error('iteration must be an integer from 1 to 32767');
  }
  // YAML reads unquoted values as numbers, and a 19-digit seed loses precision
  // as a JS number, so only strings are accepted.
  for (const [key, value] of [
    ['source', opts.source],
    ['seed', opts.seed],
    ['traffic_seed', opts.trafficSeed],
  ] as const) {
    if (value !== undefined && typeof value !== 'string') {
      throw new Error(
        `${key} must be a string; quote it in the template (e.g. ${key}: "${value}")`
      );
    }
  }
  if (opts.source !== undefined && opts.source.length > 128) {
    throw new Error('source must be at most 128 characters');
  }
  for (const [key, value] of [
    ['seed', opts.seed],
    ['traffic_seed', opts.trafficSeed],
  ] as const) {
    if (
      value !== undefined &&
      (!/^-?\d{1,19}$/.test(value) || BigInt(value) < -(2n ** 63n) || BigInt(value) >= 2n ** 63n)
    ) {
      throw new Error(`${key} must be a signed 64-bit integer written as a decimal string`);
    }
  }
  if (
    opts.datasourceId !== undefined &&
    (!Number.isSafeInteger(opts.datasourceId) || opts.datasourceId < 1)
  ) {
    throw new Error('datasource_id must be a positive integer');
  }
  const states = ['created', 'ready', 'development', 'running', 'stopped'];
  if (opts.state !== undefined && !states.includes(opts.state)) {
    throw new Error(`state must be one of: ${states.join(', ')}`);
  }

  for (const key of IMPORT_REMOVED_FIELDS) delete body[key];
  // Every holdout_* field, including holdout_participation, is create-only.
  for (const key of Object.keys(body)) if (key.startsWith('holdout_')) delete body[key];
  const pendingScreenshots: PendingScreenshot[] = [];
  const screenshots = (body.variant_screenshots ?? []) as Array<{
    variant: number;
    label?: string;
    file_upload?: ScreenshotData;
    screenshot_file_upload_id?: number;
  }>;
  body.variant_screenshots = screenshots.flatMap(({ file_upload, ...shot }) => {
    if (shot.screenshot_file_upload_id !== undefined) return [shot];
    if (file_upload) pendingScreenshots.push({ ...shot, file: file_upload });
    return [];
  });
  return {
    body: {
      ...body,
      iteration: opts.iteration,
      ...(opts.source !== undefined && { source: opts.source }),
      ...(opts.seed !== undefined && { seed: opts.seed }),
      ...(opts.trafficSeed !== undefined && { traffic_seed: opts.trafficSeed }),
      ...(opts.datasourceId !== undefined && { datasource_id: opts.datasourceId }),
      ...(opts.state !== undefined && { state: opts.state }),
      timestamps: opts.timestamps,
    },
    pendingScreenshots,
  };
}
