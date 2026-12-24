import type { ExperimentTemplate } from './parser.js';
import { dropBlankFields } from './blank-fields.js';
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

/**
 * For lists that include archived records: an archived record sharing its name
 * with an active one becomes an ID-only placeholder, so the name resolves to
 * the active record and the archived one is still found by ID.
 */
function preferActiveNames<T extends { id: number; name: string; archived?: boolean }>(
  items: T[]
): T[] {
  const key = (item: T) => item.name?.toLowerCase();
  const active = new Set(items.filter((item) => !item.archived).map(key));
  return items.map((item) =>
    item.archived && active.has(key(item)) ? ({ id: item.id, archived: true } as T) : item
  );
}

export async function buildPayloadFromTemplate(
  client: APIClient,
  input: ExperimentTemplate,
  defaultType = 'test',
  options: BuildPayloadOptions = {}
): Promise<BuildPayloadResult> {
  const template = dropBlankFields(input);
  const metricNames = [
    template.primary_metric,
    ...(template.secondary_metrics ?? []),
    ...(template.guardrail_metrics ?? []),
    ...(template.exploratory_metrics ?? []),
  ]
    .filter(Boolean)
    // YAML reads an unquoted ID as a number.
    .map(String);

  const ownerRefs = (template.owners ?? []).map(String);

  const participation = templateHoldoutParticipation(template);
  if (participation.length > MAX_TEMPLATE_SEARCHES) {
    throw new Error(`Template lists more than ${MAX_TEMPLATE_SEARCHES} holdouts`);
  }

  // Closed history may reference records archived since. Custom fields are not
  // widened: the import endpoint only accepts active ones.
  const withArchived = options.forImport ? { archived: true } : undefined;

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
    client.listApplications(withArchived),
    client.listUnitTypes(withArchived),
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
    template.teams?.length ? client.listTeams(withArchived) : Promise.resolve([]),
    template.tags?.length ? client.listExperimentTags() : Promise.resolve([]),
    template.randomization_type === 'switchback' && template.switchback_cluster != null
      ? resolveBySearch([String(template.switchback_cluster)], (search) =>
          client.listSwitchbackClusters({ search, ...withArchived })
        )
      : Promise.resolve([]),
    resolveHoldoutIds(participation, (search) => client.searchHoldouts(search)),
  ]);

  const resolvable = <T extends { id: number; name: string; archived?: boolean }>(items: T[]) =>
    options.forImport ? preferActiveNames(items) : items;

  return buildExperimentPayload(
    template,
    {
      applications: resolvable(applications),
      unitTypes: resolvable(unitTypes),
      metrics: resolvable(metrics),
      goals: [],
      customSectionFields,
      users,
      teams: resolvable(teams),
      experimentTags,
      switchbackClusters: resolvable(switchbackClusters),
      holdoutIds,
    },
    defaultType,
    options
  );
}
