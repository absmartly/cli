import type { APIClient } from '../../api-client/api-client.js';
import { DryRunError } from '../../api-client/http-client.js';
import {
  buildPayloadFromTemplate,
  MAX_TEMPLATE_SEARCHES,
} from '../../api-client/template/build-from-template.js';
import { indexUsers, matchUserRef } from '../../api-client/payload/builder.js';
import {
  buildImportTimestamps,
  timelineUserRefs,
  type ImportTimestamps,
} from '../../api-client/payload/import-timestamps.js';
import { assertImportableType, toImportBody } from '../../api-client/payload/import-body.js';
import { timelineSectionWarnings } from '../../api-client/template/timeline.js';
import { KNOWN_BODY_SECTIONS, type ExperimentTemplate } from '../../api-client/template/parser.js';
import { resolveBySearch } from '../../api-client/payload/search-resolver.js';
import { resolveByName } from '../../api-client/payload/resolver.js';

export interface ImportExperimentParams {
  template: ExperimentTemplate;
  defaultType?: string | undefined;
  iteration?: number | undefined;
  source?: string | undefined;
  seed?: string | undefined;
  trafficSeed?: string | undefined;
  datasource?: string | undefined;
  state?: string | undefined;
  timestampsOverride?: ImportTimestamps | undefined;
  now?: Date | undefined;
}

export async function buildImportRequest(client: APIClient, params: ImportExperimentParams) {
  const { template } = params;
  const type = template.type ?? params.defaultType ?? 'test';
  // Checked before any lookup request; toImportBody checks the built body too.
  assertImportableType(type);
  if (!template.name?.trim()) throw new Error('The import template needs an experiment name');
  const warnings: string[] = [];
  let timestamps = params.timestampsOverride;
  if (!timestamps) {
    const entries = template.timeline;
    if (!entries?.length)
      throw new Error('experiments import needs a ## Timeline section or --timestamps');
    const refs = timelineUserRefs(entries);
    const [users, currentUser] = await Promise.all([
      resolveBySearch(refs, (search) => client.listUsers({ search, includeArchived: true }), {
        maxSearches: MAX_TEMPLATE_SEARCHES,
      }),
      entries.some((entry) => !entry.user) || !entries.some((entry) => entry.action === 'create')
        ? client.getCurrentUser()
        : undefined,
    ]);
    const userLookup = indexUsers(users);
    const built = buildImportTimestamps(entries, {
      now: params.now ?? new Date(),
      defaultUserId: currentUser?.id ?? 0,
      resolveUser(ref) {
        if (/^[1-9]\d*$/.test(ref) && Number.isSafeInteger(Number(ref))) return Number(ref);
        const matches = matchUserRef(userLookup, ref);
        if (matches.length !== 1)
          throw new Error(
            `Timeline user "${ref}" ${matches.length ? 'matches multiple users; use an email or ID' : 'was not found'}`
          );
        return matches[0]!.id;
      },
    });
    timestamps = built.timestamps;
    warnings.push(...built.warnings);
  }
  const datasource = String(params.datasource ?? template.datasource ?? '').trim();
  const datasourceId = !datasource
    ? undefined
    : /^\d+$/.test(datasource)
      ? Number(datasource)
      : resolveByName(
          (await client.listDatasources({ search: datasource })) as Array<{
            id: number;
            name: string;
          }>,
          datasource,
          'Datasource'
        ).id;
  // Holdout participation is not part of the import contract; don't resolve it.
  const { holdout_participation: participation, ...configuration } = template;
  if (participation !== undefined && participation.length > 0) {
    warnings.push('holdout_participation is not supported by experiments import and is ignored');
  }
  const {
    payload,
    warnings: createWarnings,
    customSectionTitles,
  } = await buildPayloadFromTemplate(client, configuration, type, { forImport: true });
  return {
    ...toImportBody(payload, {
      timestamps,
      iteration: Number(params.iteration ?? template.iteration ?? 1),
      source: params.source ?? template.source,
      seed: params.seed ?? template.seed,
      trafficSeed: params.trafficSeed ?? template.traffic_seed,
      datasourceId,
      state: params.state,
    }),
    warnings: [
      ...warnings,
      ...createWarnings,
      ...timelineSectionWarnings(template.timeline ?? [], [
        ...KNOWN_BODY_SECTIONS,
        ...(customSectionTitles ?? []),
      ]),
      // Only when the ending section sets no template field: its text is then
      // in neither the last entry nor the template.
      ...(template.timeline_end_section && !params.timestampsOverride
        ? [
            `The timeline ends at "## ${template.timeline_end_section}", which sets no template field; ` +
              'its text is not part of the last timeline entry and is ignored',
          ]
        : []),
    ],
  };
}

/**
 * Uploads the pending screenshots and sends the import. With `dryRun` it makes
 * no request and throws DryRunError, as a dry-run client does for any write;
 * `request.body` is the preview.
 */
export async function importExperiment(
  client: APIClient,
  { body, pendingScreenshots }: Awaited<ReturnType<typeof buildImportRequest>>,
  dryRun = false
) {
  if (dryRun) throw new DryRunError('POST', '/experiments/import');
  const references = [...(body.variant_screenshots as unknown[])];
  for (const { file, ...screenshot } of pendingScreenshots) {
    const uploaded = await client.uploadFile('variant_screenshots', file);
    if (!Number.isSafeInteger(uploaded.id) || uploaded.id < 1) {
      throw new Error('Screenshot upload response is missing a valid file ID');
    }
    references.push({ ...screenshot, screenshot_file_upload_id: uploaded.id });
  }
  const raw = await client.importExperiment({ ...body, variant_screenshots: references });
  const { id, name, state, iteration } = raw.experiment;
  return { data: { id, name, state, iteration: iteration ?? body.iteration, raw } };
}
