import type { ExperimentTemplate } from './parser.js';
import type { APIClient } from '../api-client.js';
import {
  buildExperimentPayload,
  templateHoldoutParticipation,
  type BuildPayloadOptions,
  type BuildPayloadResult,
} from '../payload/builder.js';
import { resolveBySearch } from '../payload/search-resolver.js';
import { resolveHoldoutIds } from '../payload/holdout.js';

// Template content can be untrusted (the /mcp endpoint), and every distinct
// metric or owner name costs one search request.
export const MAX_TEMPLATE_SEARCHES = 100;

export async function buildPayloadFromTemplate(
  client: APIClient,
  template: ExperimentTemplate,
  defaultType = 'test',
  options: BuildPayloadOptions = {}
): Promise<BuildPayloadResult> {
  const metricNames = [
    template.primary_metric,
    ...(template.secondary_metrics ?? []),
    ...(template.guardrail_metrics ?? []),
    ...(template.exploratory_metrics ?? []),
  ].filter(Boolean) as string[];

  const ownerRefs = template.owners ?? [];

  const participation = templateHoldoutParticipation(template);
  if (participation.length > MAX_TEMPLATE_SEARCHES) {
    throw new Error(`Template lists more than ${MAX_TEMPLATE_SEARCHES} holdouts`);
  }

  const [
    applications,
    unitTypes,
    customSectionFields,
    metrics,
    users,
    teams,
    experimentTags,
    switchbackClusters,
    holdoutIds,
  ] = await Promise.all([
    client.listApplications(),
    client.listUnitTypes(),
    client.listCustomSectionFields(),
    metricNames.length > 0
      ? resolveBySearch(
          metricNames,
          (name) => client.listMetrics({ search: name, archived: true }),
          { maxSearches: MAX_TEMPLATE_SEARCHES }
        )
      : Promise.resolve([]),
    ownerRefs.length > 0
      ? resolveBySearch(
          ownerRefs,
          // Historical owners may have been deactivated since.
          (ref) =>
            client.listUsers({ search: ref, ...(options.forImport && { includeArchived: true }) }),
          {
            maxSearches: MAX_TEMPLATE_SEARCHES,
          }
        )
      : Promise.resolve([]),
    template.teams?.length ? client.listTeams() : Promise.resolve([]),
    template.tags?.length ? client.listExperimentTags() : Promise.resolve([]),
    template.randomization_type === 'switchback' && template.switchback_cluster != null
      ? resolveBySearch([String(template.switchback_cluster)], (search) =>
          // Closed history may reference a since-archived cluster.
          client.listSwitchbackClusters({ search, ...(options.forImport && { archived: true }) })
        )
      : Promise.resolve([]),
    resolveHoldoutIds(participation, (search) => client.searchHoldouts(search)),
  ]);

  return buildExperimentPayload(
    template,
    {
      applications,
      unitTypes,
      metrics,
      goals: [],
      customSectionFields,
      users,
      teams,
      experimentTags,
      switchbackClusters,
      holdoutIds,
    },
    defaultType,
    options
  );
}
